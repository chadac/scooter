import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHttpSchedulerClient } from "../../src/agent/schedulerClient.js";

function capture() {
  const seen: Array<{ url: string; headers: Record<string, string> }> = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), headers: (init?.headers ?? {}) as Record<string, string> });
    return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { seen, fetchImpl };
}

describe("scheduler HTTP client: the caller's proof", () => {
  it("sends the projected SA token as Bearer, re-read on each call", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sched-token-"));
    const tokenPath = join(dir, "token");
    writeFileSync(tokenPath, "tok-1\n");
    const { seen, fetchImpl } = capture();
    const client = createHttpSchedulerClient({ baseUrl: "http://sched", tokenPath, fetchImpl });
    await client.list("alice");
    writeFileSync(tokenPath, "tok-2\n");
    await client.list("alice");
    expect(seen.map((s) => s.headers.authorization)).toEqual(["Bearer tok-1", "Bearer tok-2"]);
    expect(seen[0].headers["x-auth-user"]).toBe("alice");
  });

  it("prefers the relay key when both are configured", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sched-token-"));
    const tokenPath = join(dir, "token");
    writeFileSync(tokenPath, "tok\n");
    const { seen, fetchImpl } = capture();
    await createHttpSchedulerClient({ baseUrl: "http://sched", relayKey: "k", tokenPath, fetchImpl }).list(null);
    expect(seen[0].headers.authorization).toBe("Bearer k");
    expect(seen[0].headers["x-auth-user"]).toBe("");
  });

  it("sends no Bearer when the token file is absent (local dev)", async () => {
    const { seen, fetchImpl } = capture();
    await createHttpSchedulerClient({ baseUrl: "http://sched", tokenPath: "/nonexistent/token", fetchImpl }).list(null);
    expect(seen[0].headers.authorization).toBeUndefined();
  });
});
