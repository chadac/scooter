/**
 * The races in scooter-verify's delivery/Bus.tla: a notification is acked only once a durable
 * turn carries it, a wait's notifications only once its turn completes, and a replica's claims
 * expire so another replica can deliver them without repeating a turn that persisted.
 */

import { describe, expect, it } from "vitest";

import { createNotificationBus, type BusDeps } from "../../src/notify/bus.js";
import { createMemoryNotificationStore } from "../../src/notify/memoryStore.js";
import { CLAIM_LEASE_MS, type NotificationStore } from "../../src/notify/types.js";

const note = (store: NotificationStore, createdAt = 1_000) =>
  store.addNotification({
    conversationId: "c1",
    topic: "job.exited",
    source: "background job",
    resource: "job:j1",
    title: "Job j1 finished",
    body: "exit 0",
    data: {},
    delivery: "wake",
    createdAt,
  });

const settle = () => new Promise((r) => setImmediate(r));

const clock = (start = 1_000) => {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
};

/** A replica: its turns, and how its deliverTurn answers. */
function replica(store: NotificationStore, now: () => number, answer: BusDeps["deliverTurn"]) {
  const turns: number[][] = [];
  const bus = createNotificationBus({
    store,
    now,
    ownedConversations: () => ["c1"],
    deliverTurn: (id, text, source, ids) => {
      turns.push(ids);
      return answer(id, text, source, ids);
    },
  });
  return { bus, turns };
}

const delivered = async (store: NotificationStore) =>
  (await store.listNotifications("c1", 0, { unreadOnly: false, limit: 10 })).filter((n) => n.deliveredAt !== undefined);

describe("notification delivery races (Bus.tla)", () => {
  it("Bug7a: a turn that never persists returns its notification to the inbox", async () => {
    const store = createMemoryNotificationStore();
    const t = clock();
    let fail = true;
    const r = replica(store, t.now, async () => !fail);
    await note(store);
    await r.bus.pump();
    await settle();
    expect(await delivered(store)).toHaveLength(0);
    fail = false;
    await r.bus.pump();
    await settle();
    expect(r.turns).toHaveLength(2);
    expect(await delivered(store)).toHaveLength(1);
  });

  it("Bug7a: a replica that dies mid-delivery leaves a claim another replica takes after the lease", async () => {
    const store = createMemoryNotificationStore();
    const t = clock();
    const dead = replica(store, t.now, () => new Promise(() => {}));
    const live = replica(store, t.now, async () => true);
    await note(store);
    await dead.bus.pump();
    await live.bus.pump();
    expect(live.turns).toHaveLength(0);
    t.advance(CLAIM_LEASE_MS + 1);
    await live.bus.pump();
    await settle();
    expect(live.turns).toHaveLength(1);
    expect(await delivered(store)).toHaveLength(1);
  });

  it("renews a claim while its turn is queued, so a slow turn isn't delivered twice", async () => {
    const store = createMemoryNotificationStore();
    const t = clock();
    const slow = replica(store, t.now, () => new Promise(() => {}));
    const other = replica(store, t.now, async () => true);
    await note(store);
    await slow.bus.pump();
    for (let i = 0; i < 3; i++) {
      t.advance(CLAIM_LEASE_MS / 2);
      await slow.bus.pump();
      await other.bus.pump();
    }
    expect(other.turns).toHaveLength(0);
  });

  it("BugRedeliverTwice: a turn that persisted before a crash is acked, not repeated", async () => {
    const mem = createMemoryNotificationStore();
    const persisted = new Set<number>();
    const store: NotificationStore = { ...mem, turnsCarrying: async (_c, ids) => ids.filter((id) => persisted.has(id)) };
    const t = clock();
    // Persists the turn, then dies before the ack.
    const crashed = replica(store, t.now, (_c, _t, _s, ids) => {
      for (const id of ids) persisted.add(id);
      return new Promise(() => {});
    });
    const next = replica(store, t.now, async () => true);
    await note(store);
    await crashed.bus.pump();
    t.advance(CLAIM_LEASE_MS + 1);
    await next.bus.pump();
    await settle();
    expect(next.turns).toHaveLength(0);
    expect(await delivered(store)).toHaveLength(1);
  });

  describe("Bug7c: a wait's notifications", () => {
    const waitFor = async () => {
      const store = createMemoryNotificationStore();
      const t = clock();
      const r = replica(store, t.now, async () => true);
      await note(store);
      const result = await r.bus.wait("c1", { topic: "job.*" }, 60_000);
      expect(result.kind).toBe("matched");
      return { store, ...r };
    };

    it("come back as a turn when the turn that waited is interrupted", async () => {
      const { store, bus, turns } = await waitFor();
      expect(await delivered(store)).toHaveLength(0);
      await bus.turnEnded("c1", false);
      await bus.pump();
      await settle();
      expect(turns).toHaveLength(1);
      expect(await delivered(store)).toHaveLength(1);
    });

    it("are acked when the turn that waited completes", async () => {
      const { store, bus, turns } = await waitFor();
      await bus.turnEnded("c1", true);
      await bus.pump();
      expect(turns).toHaveLength(0);
      expect(await delivered(store)).toHaveLength(1);
    });

    it("shown by subscribe come back too when the turn is interrupted", async () => {
      const store = createMemoryNotificationStore();
      const t = clock();
      const r = replica(store, t.now, async () => true);
      await note(store);
      expect(await r.bus.takeForTurn("c1", {})).toHaveLength(1);
      await r.bus.turnEnded("c1", false);
      await r.bus.pump();
      await settle();
      expect(r.turns).toHaveLength(1);
    });
  });
});
