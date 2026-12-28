/**
 * The notification claims on a real Postgres, where replicas race: each claim goes to one
 * replica, expires after CLAIM_LEASE_MS, and a persisted turn is found by its notification ids.
 */

import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createPgNotificationStore, type PgNotificationStore } from "../../src/notify/pgStore.js";
import { CLAIM_LEASE_MS } from "../../src/notify/types.js";

const SCHEMA = new URL("../../../../lib/sql/agent_host/schema.sql", import.meta.url).pathname;

// Postgres refuses to run as root.
const asUser = (cmd: string, args: string[]) =>
  process.getuid?.() === 0 ? (["runuser", ["-u", "nobody", "--", cmd, ...args]] as const) : ([cmd, args] as const);
const run = (cmd: string, args: string[]) => {
  const [c, a] = asUser(cmd, args);
  execFileSync(c, [...a], { stdio: "pipe" });
};

let dir: string;
let pool: pg.Pool;
let stores: PgNotificationStore[];

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "pg"));
  chmodSync(dir, 0o777);
  copyFileSync(SCHEMA, join(dir, "schema.sql"));
  chmodSync(join(dir, "schema.sql"), 0o644);
  run("initdb", ["-D", join(dir, "data"), "-U", "postgres", "--auth=trust", "--no-sync"]);
  run("pg_ctl", ["-D", join(dir, "data"), "-w", "-l", join(dir, "log"), "-o", `-k ${dir} -c listen_addresses= -c fsync=off`, "start"]);
  run("psql", ["-h", dir, "-U", "postgres", "-q", "-v", "ON_ERROR_STOP=1", "-f", join(dir, "schema.sql")]);
  pool = new pg.Pool({ host: dir, user: "postgres", database: "postgres", max: 8 });
  // Two replicas, each on its own connections.
  stores = [0, 1].map(() => createPgNotificationStore({ db: drizzle(pool) }));
}, 60_000);

afterAll(async () => {
  await pool?.end();
  if (dir) {
    try {
      run("pg_ctl", ["-D", join(dir, "data"), "-m", "immediate", "stop"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

beforeEach(async () => {
  await pool.query("TRUNCATE conversation_notifications, conversation_events");
});

const add = (n = 1) =>
  Promise.all(
    Array.from({ length: n }, (_, i) =>
      stores[0].addNotification({
        conversationId: "c1",
        topic: "job.exited",
        source: "background job",
        resource: `job:j${i}`,
        title: "done",
        body: "",
        data: {},
        delivery: "wake",
        createdAt: 1_000,
      }),
    ),
  );

describe("notification claims on Postgres", () => {
  it("gives each notification to one of two replicas claiming together", async () => {
    await add(20);
    const [a, b] = await Promise.all(stores.map((s) => s.takeUndelivered("c1", 2_000)));
    const ids = [...a, ...b].map((n) => n.id);
    expect(ids).toHaveLength(20);
    expect(new Set(ids).size).toBe(20);
  });

  it("holds a claim until its lease runs out, unless it's renewed", async () => {
    const [n] = await add();
    expect(await stores[0].takeUndelivered("c1", 2_000)).toHaveLength(1);
    expect(await stores[1].takeUndelivered("c1", 2_000 + CLAIM_LEASE_MS - 1)).toHaveLength(0);
    expect(await stores[1].conversationsWithPending(["c1"], 2_000 + CLAIM_LEASE_MS - 1)).toEqual([]);
    await stores[0].renewClaims([n.id], 2_000 + 2 * CLAIM_LEASE_MS);
    expect(await stores[1].takeUndelivered("c1", 2_000 + CLAIM_LEASE_MS + 1)).toHaveLength(0);
    expect(await stores[1].takeUndelivered("c1", 2_000 + 2 * CLAIM_LEASE_MS + 1)).toHaveLength(1);
  });

  it("acks for good and releases back to the inbox", async () => {
    const [n1, n2] = await add(2);
    await stores[0].takeUndelivered("c1", 2_000);
    await stores[0].ackNotifications([n1.id], 3_000);
    await stores[0].releaseNotifications([n1.id, n2.id]);
    const again = await stores[1].takeUndelivered("c1", 3_000);
    expect(again.map((n) => n.id)).toEqual([n2.id]);
    expect(await stores[1].countUnread("c1")).toBe(1);
  });

  it("finds a persisted turn by the notification ids it carried", async () => {
    const [n1, n2] = await add(2);
    await pool.query(
      `INSERT INTO conversation_events (conversation_id, seq, event, checksum, prev_checksum)
       VALUES ('c1', 1, $1, 'x', ''), ('c2', 1, $2, 'y', '')`,
      [
        JSON.stringify({ type: "SYSTEM_MESSAGE", messageId: "s1", source: "notification", text: "", notificationIds: [n1.id] }),
        JSON.stringify({ type: "SYSTEM_MESSAGE", messageId: "s2", source: "notification", text: "", notificationIds: [n2.id] }),
      ],
    );
    expect(await stores[0].turnsCarrying("c1", [n1.id, n2.id], 0)).toEqual([n1.id]);
    expect(await stores[0].turnsCarrying("c1", [n1.id], Date.now() + 60_000)).toEqual([]);
  });
});
