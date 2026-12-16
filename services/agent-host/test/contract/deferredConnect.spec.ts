/**
 * The deferred-connect in-flight dedupe: the workspace exec client connects lazily on
 * first use, and a burst of concurrent first calls must share one in-flight connect
 * promise rather than each polling for pod readiness.
 */

import { describe, it, expect, vi } from "vitest";

import {
  bumpWorkspaceEpoch,
  createDeferredConnector,
  createEpochConnector,
  workspaceEpoch,
} from "../../src/exec/deferredConnect.js";

describe("deferred connect — in-flight dedupe", () => {
  it("a burst of concurrent first uses connects exactly ONCE", async () => {
    let resolveConnect: (v: { tag: string }) => void;
    const connect = vi.fn(
      () => new Promise<{ tag: string }>((r) => (resolveConnect = r)),
    );
    const ensure = createDeferredConnector(connect);

    // Five concurrent first calls before the connect resolves.
    const calls = Promise.all([ensure(), ensure(), ensure(), ensure(), ensure()]);
    expect(connect).toHaveBeenCalledTimes(1);

    resolveConnect!({ tag: "client" });
    const results = await calls;
    expect(results.every((r) => r.tag === "client")).toBe(true);
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it("reuses the resolved client on later calls (no reconnect)", async () => {
    const connect = vi.fn(async () => ({ tag: "client" }));
    const ensure = createDeferredConnector(connect);
    await ensure();
    await ensure();
    await ensure();
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it("a failed connect is NOT cached — the next call retries", async () => {
    let n = 0;
    const connect = vi.fn(async () => {
      n += 1;
      if (n === 1) throw new Error("pod not ready");
      return { tag: "client" };
    });
    const ensure = createDeferredConnector(connect);

    await expect(ensure()).rejects.toThrow("pod not ready");
    // The failure clears the in-flight promise so a retry reconnects.
    const ok = await ensure();
    expect(ok.tag).toBe("client");
    expect(connect).toHaveBeenCalledTimes(2);
  });
});

describe("epoch connector — reconnect after a stop or restart", () => {
  it("reuses the cached client until the workspace's epoch is bumped, then reconnects once", async () => {
    const ref = { namespace: "ns", name: "conv-epoch" };
    let n = 0;
    const connect = vi.fn(async () => ({ tag: `client-${++n}` }));
    const ensure = createEpochConnector(connect, () => workspaceEpoch(ref));

    expect((await ensure()).tag).toBe("client-1");
    expect((await ensure()).tag).toBe("client-1");
    bumpWorkspaceEpoch(ref); // stop_workspace / restart_workspace under a live bridge
    expect((await ensure()).tag).toBe("client-2");
    expect((await ensure()).tag).toBe("client-2");
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it("a bump on one workspace leaves another's cached client alone", async () => {
    const a = { namespace: "ns", name: "conv-a" };
    const b = { namespace: "ns", name: "conv-b" };
    const connect = vi.fn(async () => ({}));
    const ensure = createEpochConnector(connect, () => workspaceEpoch(b));
    await ensure();
    bumpWorkspaceEpoch(a);
    await ensure();
    expect(connect).toHaveBeenCalledOnce();
  });
});
