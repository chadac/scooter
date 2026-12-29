/**
 * Losing a conversation must stop this pod's run, not just fence its writes: the old owner
 * cancels (killing workspace execs) and drops its bridge, and the new owner resumes a run
 * another pod started only after a hand-off grace.
 */

import { describe, it, expect, vi } from "vitest";

import { createSessionManager, HostedElsewhereError } from "../../src/session/manager.js";
import type { ConversationStore, SessionId } from "../../src/session/manager.js";
import { OwnershipTracker } from "../../src/session/ownershipGuard.js";
import type { AguiEvent } from "../../src/bridge.js";

const fakeProvisioner = () =>
  ({
    create: vi.fn(async (short: string) => ({ name: `conv-${short}`, namespace: "ns" })),
    ensure: vi.fn(async (short: string) => ({ name: `conv-${short}`, namespace: "ns" })),
    resume: vi.fn(async (ref: unknown) => ref),
    suspend: vi.fn(async () => {}),
    destroy: vi.fn(async () => {}),
  }) as never;

const memStore = (seed: AguiEvent[] = []) => {
  const logs = new Map<string, AguiEvent[]>([["t1", [...seed]]]);
  return {
    store: {
      appendEvent: async (cid: string, e: AguiEvent) => {
        (logs.get(cid) ?? logs.set(cid, []).get(cid)!).push(e);
      },
      async *readEvents(cid: string) {
        yield* logs.get(cid) ?? [];
      },
      gooseStatePath: (cid: string) => `/state/${cid}/goose`,
    } as never as ConversationStore,
    dump: () => logs.get("t1") ?? [],
  };
};

const fakeBridge = () => ({
  sessionId: "t1",
  start: vi.fn(async () => {}),
  prompt: vi.fn(async () => "run" as never),
  cancel: vi.fn(async () => {}),
  stop: vi.fn(async () => {}),
  queueState: () => ({ running: true, currentRunMs: 1, queued: 0, maxQueuedPriority: 0 }),
  drainQueue: () => [],
  onPersist: () => () => {},
  onEvent: () => () => {},
  onTitle: () => () => {},
});

describe("relinquish — the old owner stops its run", () => {
  const setup = async () => {
    const guard = new OwnershipTracker("old-pod");
    guard.observe("t1", { hostPod: "old-pod", generation: 5 });
    const bridge = fakeBridge();
    const { store } = memStore();
    const provisioner = fakeProvisioner() as unknown as { suspend: ReturnType<typeof vi.fn> };
    const sessions = createSessionManager({
      provisioner,
      store,
      selfPod: "old-pod",
      ownershipGuard: guard,
      bridgeFactory: () => bridge as never,
    } as never);
    const conv = await sessions.start("t1" as never);
    return { guard, bridge, sessions, provisioner, id: conv.id as SessionId };
  };

  it("cancels (killing execs) and stops the bridge once the row names another pod @proves", async () => {
    const { guard, bridge, sessions, id } = await setup();
    expect(sessions.get(id)?.bridge).toBeDefined();
    guard.observe("t1", { hostPod: "new-pod", generation: 6 });

    await sessions.relinquish(id);

    expect(bridge.cancel).toHaveBeenCalledTimes(1);
    expect(bridge.stop).toHaveBeenCalledTimes(1);
    expect(sessions.get(id)?.bridge, "no new prompt may reach the dead bridge").toBeUndefined();
    expect(sessions.get(id)?.status).toBe("suspended");
  });

  it("leaves the workspace running for the new owner", async () => {
    const { guard, sessions, provisioner, id } = await setup();
    guard.observe("t1", { hostPod: "new-pod", generation: 6 });
    await sessions.relinquish(id);
    expect(provisioner.suspend).not.toHaveBeenCalled();
  });

  it("is a no-op when ownership came back before it ran", async () => {
    const { guard, bridge, sessions, id } = await setup();
    guard.observe("t1", { hostPod: "new-pod", generation: 6 });
    guard.observe("t1", { hostPod: "old-pod", generation: 7 });

    await sessions.relinquish(id);

    expect(bridge.cancel).not.toHaveBeenCalled();
    expect(sessions.get(id)?.bridge).toBeDefined();
  });
});

describe("reconcileDanglingRun — hand-off grace before resuming another pod's run", () => {
  const FOREIGN_RUN: AguiEvent[] = [
    { type: "RUN_STARTED", threadId: "t1", runId: "r1", host: "old-pod", gen: 5 },
    { type: "TOOL_CALL_START", toolCallId: "c1", toolCallName: "run: nix develop -c just db-generate" },
  ] as never;

  const setup = (graceMs: number) => {
    const guard = new OwnershipTracker("new-pod");
    guard.observe("t1", { hostPod: "new-pod", generation: 6 });
    const bridge = fakeBridge();
    const { store } = memStore(FOREIGN_RUN);
    const sessions = createSessionManager({
      provisioner: fakeProvisioner(),
      store,
      selfPod: "new-pod",
      ownershipGuard: guard,
      handoffGraceMs: graceMs,
      bridgeFactory: () => bridge as never,
    } as never);
    return { guard, bridge, sessions };
  };

  it("waits out the grace, then resumes exactly once @proves", async () => {
    vi.useFakeTimers();
    try {
      const { bridge, sessions } = setup(5_000);
      const conv = await sessions.start("t1" as never);
      const done = sessions.reconcileDanglingRun(conv.id as SessionId, 6);
      await vi.advanceTimersByTimeAsync(4_000);
      expect(bridge.prompt, "the old pod may still be executing it").not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      await done;
      await vi.runAllTimersAsync();
      expect(bridge.prompt).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not resume when this pod lost the conversation during the grace", async () => {
    vi.useFakeTimers();
    try {
      const { guard, bridge, sessions } = setup(5_000);
      const conv = await sessions.start("t1" as never);
      const done = sessions.reconcileDanglingRun(conv.id as SessionId, 6);
      guard.observe("t1", { hostPod: "third-pod", generation: 7 });
      await vi.advanceTimersByTimeAsync(5_000);
      await done;
      expect(bridge.prompt).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a fenced write stops the run, not just the write", () => {
  const FOREIGN_RUN: AguiEvent[] = [
    { type: "RUN_STARTED", threadId: "t1", runId: "r1", host: "dead-pod", gen: 1 },
  ] as never;

  /** This pod runs t1, but the row names `host`. */
  const setup = (host: string, seed: AguiEvent[] = []) => {
    const guard = new OwnershipTracker("this-pod");
    guard.observe("t1", { hostPod: host, generation: 2 });
    let persist: ((e: AguiEvent) => void) | undefined;
    const bridge = {
      ...fakeBridge(),
      onPersist: (cb: (e: AguiEvent) => void) => {
        persist = cb;
        return () => {};
      },
    };
    const { store } = memStore(seed);
    const sessions = createSessionManager({
      provisioner: fakeProvisioner(),
      store,
      selfPod: "this-pod",
      ownershipGuard: guard,
      bridgeFactory: () => bridge as never,
    } as never);
    return { guard, bridge, store, sessions, emit: (e: AguiEvent) => persist?.(e) };
  };
  const text = { type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "hi" } as never as AguiEvent;

  it("a refusal also kills a bridge a suspend already detached, which may still be running @proves", async () => {
    const { bridge, sessions } = setup("this-pod");
    const conv = await sessions.start("t1" as never);
    await sessions.suspend(conv.id as SessionId);
    expect(sessions.get(conv.id as SessionId)?.bridge).toBeUndefined();

    await sessions.stopFencedRun(conv.id as SessionId);

    expect(bridge.cancel, "the detached run must be cancelled too").toHaveBeenCalledTimes(1);
  });

  it("a failed durable append kills the run @proves", async () => {
    const { bridge, store, sessions, emit } = setup("this-pod");
    (store as { appendEvent: unknown }).appendEvent = async () => {
      throw new Error("connection terminated");
    };
    await sessions.start("t1" as never);
    emit(text);
    await vi.waitFor(() => expect(bridge.cancel).toHaveBeenCalledTimes(1));
    expect(bridge.stop).toHaveBeenCalledTimes(1);
  });

  it("a second reassignment away from this pod stops the run again @proves", async () => {
    const { guard, bridge, sessions, emit } = setup("other-pod");
    const conv = await sessions.start("t1" as never);
    emit(text);
    await vi.waitFor(() => expect(bridge.cancel).toHaveBeenCalledTimes(1));

    guard.observe("t1", { hostPod: "this-pod", generation: 3 });
    await sessions.revive(conv.id as SessionId);
    guard.observe("t1", { hostPod: "other-pod", generation: 4 });
    emit(text);

    await vi.waitFor(() => expect(bridge.cancel).toHaveBeenCalledTimes(2));
  });

  it("the first event the cache fences cancels the run, even on a pod that never owned it @proves", async () => {
    const { bridge, sessions, emit } = setup("other-pod");
    const conv = await sessions.start("t1" as never);
    emit(text);
    await vi.waitFor(() => expect(bridge.cancel).toHaveBeenCalledTimes(1));
    expect(bridge.stop).toHaveBeenCalledTimes(1);
    expect(sessions.get(conv.id as SessionId)?.bridge).toBeUndefined();
    emit(text);
    await new Promise((r) => setTimeout(r, 0));
    expect(bridge.cancel, "one stop, not one per dropped event").toHaveBeenCalledTimes(1);
  });

  it("a store-refused append stops the run even while the cache says this pod owns it", async () => {
    const { bridge, sessions } = setup("this-pod");
    const conv = await sessions.start("t1" as never);
    await sessions.stopFencedRun(conv.id as SessionId);
    expect(bridge.cancel).toHaveBeenCalledTimes(1);
    expect(sessions.get(conv.id as SessionId)?.bridge).toBeUndefined();
  });

  it("the restart sweep does not resume a conversation another pod owns", async () => {
    const other = setup("other-pod", FOREIGN_RUN);
    await other.sessions.start("t1" as never);
    await other.sessions.resumeInterrupted();
    expect(other.bridge.prompt).not.toHaveBeenCalled();

    const mine = setup("this-pod", FOREIGN_RUN);
    await mine.sessions.start("t1" as never);
    await mine.sessions.resumeInterrupted();
    expect(mine.bridge.prompt, "its own dangling run still resumes").toHaveBeenCalledTimes(1);
  });
});

describe("hand-off with stale orphans below the live run", () => {
  it("closes the orphans and still resumes the live run after the grace @proves", async () => {
    vi.useFakeTimers();
    try {
      const run = (runId: string, host: string): AguiEvent[] =>
        [{ type: "RUN_STARTED", threadId: "t1", runId, host, gen: 5 }] as never;
      const guard = new OwnershipTracker("new-pod");
      guard.observe("t1", { hostPod: "new-pod", generation: 6 });
      const bridge = fakeBridge();
      const { store, dump } = memStore([...run("old1", "dead-pod"), ...run("old2", "dead-pod"), ...run("live", "old-pod")]);
      const sessions = createSessionManager({
        provisioner: fakeProvisioner(),
        store,
        selfPod: "new-pod",
        ownershipGuard: guard,
        handoffGraceMs: 5_000,
        bridgeFactory: () => bridge as never,
      } as never);
      const conv = await sessions.start("t1" as never);
      const done = sessions.reconcileDanglingRun(conv.id as SessionId, 6);
      await vi.advanceTimersByTimeAsync(5_000);
      await done;
      await vi.runAllTimersAsync();
      const closedIds = dump().filter((e) => e.type === "RUN_FINISHED").map((e) => (e as { runId: string }).runId);
      expect(closedIds.sort()).toEqual(["old1", "old2"]);
      expect(bridge.prompt, "the live run must be resumed, not taken for settled").toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a prompt misrouted to a pod that does not host the conversation", () => {
  const setup = async (confirmOwns: boolean) => {
    const guard = new OwnershipTracker("stray-pod") as OwnershipTracker & { confirmOwns: () => Promise<boolean> };
    guard.confirmOwns = vi.fn(async () => confirmOwns);
    const factory = vi.fn(() => fakeBridge() as never);
    const { store } = memStore();
    const sessions = createSessionManager({
      provisioner: fakeProvisioner(),
      store,
      selfPod: "stray-pod",
      ownershipGuard: guard,
      bridgeFactory: factory,
    } as never);
    const conv = await sessions.start("t1" as never);
    const id = conv.id as SessionId;
    // The conversation moved to another pod.
    guard.observe("t1", { hostPod: "owner-pod", generation: 16 });
    await sessions.relinquish(id);
    factory.mockClear();
    return { sessions, factory, id };
  };

  it("refuses rather than revive a run the fence would kill with the message queued @proves", async () => {
    const { sessions, factory, id } = await setup(false);
    expect(await sessions.hostedElsewhere(id)).toBe(true);
    await expect(sessions.prompt(id, "Your permissions request was approved.")).rejects.toBeInstanceOf(HostedElsewhereError);
    expect(factory, "no local bridge may start for another pod's conversation").not.toHaveBeenCalled();
    expect(sessions.get(id)?.bridge).toBeUndefined();
  });

  it("runs it when a fresh row read shows the cache was stale", async () => {
    const { sessions, factory, id } = await setup(true);
    expect(await sessions.hostedElsewhere(id)).toBe(false);
    await sessions.prompt(id, "hello");
    expect(factory).toHaveBeenCalled();
  });
});

describe("a hand-off carries the old owner's queued messages to the new owner", () => {
  it("the new owner replays a message the old owner queued but never ran @proves", async () => {
    const metas = new Map<string, unknown>();
    const { store: base } = memStore();
    const store = {
      ...base,
      saveMeta: async (m: { id: string }) => void metas.set(m.id, structuredClone(m)),
      readMeta: async (id: string) => metas.get(id),
    } as never as ConversationStore;

    // A run that never ends keeps the message queued.
    const oldGuard = new OwnershipTracker("old-pod");
    oldGuard.observe("t1", { hostPod: "old-pod", generation: 5 });
    const oldBridge = { ...fakeBridge(), prompt: vi.fn(() => new Promise(() => {})) };
    const oldPod = createSessionManager({
      provisioner: fakeProvisioner(),
      store,
      selfPod: "old-pod",
      ownershipGuard: oldGuard,
      bridgeFactory: () => oldBridge as never,
    } as never);
    const id = (await oldPod.start("t1" as never)).id as SessionId;
    void oldPod.prompt(id, "sent while the run was stuck").catch(() => {});
    await vi.waitFor(() => expect(oldBridge.prompt).toHaveBeenCalled());
    oldGuard.observe("t1", { hostPod: "new-pod", generation: 6 });
    await oldPod.relinquish(id);

    const newGuard = new OwnershipTracker("new-pod");
    newGuard.observe("t1", { hostPod: "new-pod", generation: 6 });
    const newBridge = fakeBridge();
    const newPod = createSessionManager({
      provisioner: fakeProvisioner(),
      store,
      selfPod: "new-pod",
      ownershipGuard: newGuard,
      bridgeFactory: () => newBridge as never,
    } as never);
    await newPod.ensureReadable(id);

    await vi.waitFor(() =>
      expect(newBridge.prompt, "the saved message must run without the user resending it").toHaveBeenCalledWith(
        expect.objectContaining({ text: "sent while the run was stuck" }),
        undefined,
      ),
    );
  });
});

describe("a pod regains a conversation it never saw move away", () => {
  const setup = async () => {
    const metas = new Map<string, { id: string; pendingQueue?: Array<{ id?: string; text: string }> }>();
    const { store: base } = memStore();
    const store = {
      ...base,
      saveMeta: async (m: { id: string }) => void metas.set(m.id, structuredClone(m) as never),
      readMeta: async (id: string) => structuredClone(metas.get(id)),
    } as never as ConversationStore;
    const guard = new OwnershipTracker("pod-a");
    guard.observe("t1", { hostPod: "pod-a", generation: 5 });
    const taken: unknown[] = [];
    // A run that never ends keeps prompts queued.
    const bridge = { ...fakeBridge(), prompt: vi.fn(() => new Promise(() => {})), takeQueue: () => taken.splice(0) };
    const pod = createSessionManager({
      provisioner: fakeProvisioner(),
      store,
      selfPod: "pod-a",
      ownershipGuard: guard,
      bridgeFactory: () => bridge as never,
    } as never);
    const id = (await pod.start("t1" as never)).id as SessionId;
    return { pod, id, metas, bridge, taken };
  };

  it("runs a message another pod accepted in between @proves", async () => {
    const { pod, id, metas, bridge } = await setup();
    await vi.waitFor(() => expect(metas.get(id)).toBeDefined());
    metas.set(id, { ...metas.get(id)!, pendingQueue: [{ id: "user-from-b", text: "sent while pod b hosted it" }] });

    await pod.resyncQueue(id);

    expect(bridge.prompt).toHaveBeenCalledWith(
      expect.objectContaining({ id: "user-from-b", text: "sent while pod b hosted it" }),
      undefined,
    );
  });

  it("drops a queued message another pod already ran", async () => {
    const { pod, id, metas, bridge, taken } = await setup();
    void pod.prompt(id, "ran on pod b").catch(() => {});
    await vi.waitFor(() => expect(metas.get(id)?.pendingQueue?.length).toBe(1));
    const queued = metas.get(id)!.pendingQueue![0]!;
    const held = { input: { id: queued.id, text: queued.text }, priority: 0, interrupt: "never", resolve: vi.fn(), reject: vi.fn() };
    taken.push(held);
    metas.set(id, { ...metas.get(id)!, pendingQueue: [] });
    bridge.prompt.mockClear();

    await pod.resyncQueue(id);

    expect(held.reject).toHaveBeenCalledWith(expect.objectContaining({ name: "QueuedPromptRanElsewhereError" }));
    expect(bridge.prompt, "it must not run twice").not.toHaveBeenCalled();
  });
});
