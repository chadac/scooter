/** A gaining pod takes the workspace over before its runs (Handover.tla ws_gate). */
import { describe, it, expect, vi } from "vitest";

import { createSessionManager, type ConversationStore } from "../../src/session/manager.js";
import { OwnershipTracker, type OwnershipGuard } from "../../src/session/ownershipGuard.js";
import type { AguiEvent } from "../../src/bridge.js";
import type { SessionId } from "../../src/types.js";

const provisioner = () =>
  ({
    create: vi.fn(async (short: string) => ({ name: `ws-${short}`, namespace: "ns" })),
    resume: vi.fn(async (ref: unknown) => ref),
    suspend: vi.fn(async () => {}),
    destroy: vi.fn(async () => {}),
  }) as never;

const store = (seed: AguiEvent[] = []) =>
  ({
    appendEvent: async () => {},
    async *readEvents() {
      yield* seed;
    },
    gooseStatePath: (id: SessionId) => `/state/${id}/goose`,
  }) as unknown as ConversationStore;

const fakeBridge = () => ({
  start: vi.fn(async () => {}),
  stop: vi.fn(async () => {}),
  cancel: vi.fn(async () => {}),
  prompt: vi.fn(async () => "run" as never),
  queueState: () => ({ running: true, currentRunMs: 1, queued: 0, maxQueuedPriority: 0 }),
  drainQueue: () => [],
  onPersist: () => () => {},
  onEvent: () => () => {},
  onTitle: () => () => {},
});

/** The row's generation, which confirmOwns re-reads. */
const rowGuard = () => {
  const row = { gen: 1 };
  let cached = 1;
  const guard: OwnershipGuard = {
    canWrite: () => true,
    owns: () => true,
    confirmOwns: async () => {
      cached = row.gen;
      return true;
    },
    observedGeneration: () => cached,
  };
  return { guard, row };
};

async function harness(takeover: (id: SessionId, workspace: unknown, gen: number) => Promise<string[]>) {
  const g = rowGuard();
  let gate: (() => Promise<void>) | undefined;
  const workspaceTakeover = vi.fn(takeover);
  const sessions = createSessionManager({
    provisioner: provisioner(),
    store: store(),
    ownershipGuard: g.guard,
    workspaceTakeover,
    bridgeFactory: ({ workspaceGate }) => {
      gate = workspaceGate;
      return fakeBridge() as never;
    },
  });
  const conv = await sessions.start("t1" as never);
  return { sessions, id: conv.id as SessionId, gate: () => gate!(), workspaceTakeover, ...g };
}

describe("workspace takeover", () => {
  it("takes over at the row's generation before a run, once per generation @proves", async () => {
    const h = await harness(async () => []);
    expect(h.sessions.workspaceGeneration(h.id), "no gate before the first run").toBeUndefined();

    await h.gate();
    expect(h.workspaceTakeover).toHaveBeenCalledWith(h.id, { name: expect.any(String), namespace: "ns" }, 1);
    expect(h.sessions.workspaceGeneration(h.id)).toBe(1);

    await h.gate();
    expect(h.workspaceTakeover).toHaveBeenCalledTimes(1);

    h.row.gen = 3;
    await h.gate();
    expect(h.workspaceTakeover).toHaveBeenLastCalledWith(h.id, expect.anything(), 3);
    expect(h.sessions.workspaceGeneration(h.id)).toBe(3);
  });

  it("a failed takeover still lets the run start, and retries on the next", async () => {
    let fail = true;
    const h = await harness(async () => {
      if (fail) throw new Error("exec refused");
      return [];
    });
    await expect(h.gate()).resolves.toBeUndefined();
    expect(h.sessions.workspaceGeneration(h.id)).toBeUndefined();

    fail = false;
    await h.gate();
    expect(h.workspaceTakeover).toHaveBeenCalledTimes(2);
    expect(h.sessions.workspaceGeneration(h.id)).toBe(1);
  });
});

describe("resuming another pod's run after a takeover", () => {
  const FOREIGN_RUN: AguiEvent[] = [
    { type: "RUN_STARTED", threadId: "t1", runId: "r1", host: "old-pod", gen: 5 },
    { type: "TOOL_CALL_START", toolCallId: "c1", toolCallName: "run: npm test" },
  ] as never;

  it("resumes without the grace, naming the commands it stopped @proves", async () => {
    const guard = new OwnershipTracker("new-pod");
    guard.observe("t1", { hostPod: "new-pod", generation: 6 });
    const bridge = fakeBridge();
    const workspaceTakeover = vi.fn(async () => ["npm test"]);
    const sessions = createSessionManager({
      provisioner: provisioner(),
      store: store(FOREIGN_RUN),
      selfPod: "new-pod",
      ownershipGuard: guard,
      handoffGraceMs: 60_000,
      workspaceTakeover,
      bridgeFactory: () => bridge as never,
    } as never);
    const conv = await sessions.start("t1" as never);

    // No fake timers: a grace would hang this past the test timeout.
    await sessions.reconcileDanglingRun(conv.id as SessionId, 6);
    await vi.waitFor(() => expect(bridge.prompt).toHaveBeenCalledTimes(1));

    expect(workspaceTakeover).toHaveBeenCalledWith(conv.id, expect.anything(), 6);
    const nudge = JSON.stringify(bridge.prompt.mock.calls[0]);
    expect(nudge).toContain("`npm test`");
  });
});
