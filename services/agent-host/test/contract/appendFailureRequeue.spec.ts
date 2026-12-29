/**
 * A failed durable append stops this pod's run (#1581). The prompts that run held must not be
 * dropped: the owner closes the open run, so the row's run_started_at clears, and re-queues them
 * once; a pod that lost the conversation leaves the open run for the new owner to resume.
 */

import { describe, it, expect, vi } from "vitest";

import { createSessionManager } from "../../src/session/manager.js";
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

const RUN_STARTED = { type: "RUN_STARTED", threadId: "t1", runId: "r1", host: "this-pod" } as never as AguiEvent;
const USER_START = { type: "TEXT_MESSAGE_START", messageId: "u1", role: "user" } as never as AguiEvent;
const PROMPT = { text: "please fix the build", priority: 0 };

/** The next `failNext` appends fail (every one while `failing`), as when seq collides with a second writer. */
const flakyStore = () => {
  const log: AguiEvent[] = [];
  const state = { failing: false, failNext: 0, metaGate: Promise.resolve() };
  const store = {
    appendEvent: async (_cid: string, e: AguiEvent) => {
      if (state.failing || state.failNext-- > 0) throw new Error("seq 983 already holds a different event (a second writer)");
      log.push(e);
    },
    async *readEvents() {
      yield* log;
    },
    gooseStatePath: (cid: string) => `/state/${cid}/goose`,
    saveMeta: async () => {
      await state.metaGate;
    },
  } as never as ConversationStore;
  return { store, log, state };
};

/** A bridge whose pump holds `held` (the in-flight prompt) and what it is prompted with, until drained. */
const fakeBridge = (held: Array<typeof PROMPT>) => {
  let persist: ((e: AguiEvent) => void) | undefined;
  let queue = [...held];
  return {
    sessionId: "t1",
    start: vi.fn(async () => {}),
    prompt: vi.fn(async (input: typeof PROMPT) => {
      queue.push({ priority: 0, ...input });
      return "run" as never;
    }),
    cancel: vi.fn(async (): Promise<void> => {}),
    stop: vi.fn(async () => {
      queue = [];
    }),
    queueState: () => ({ running: true, currentRunMs: 1, queued: queue.length, maxQueuedPriority: 0 }),
    drainQueue: () => queue.splice(0, queue.length),
    onPersist: (cb: (e: AguiEvent) => void) => {
      persist = cb;
      return () => {};
    },
    onEvent: () => () => {},
    onTitle: () => () => {},
    emit: (e: AguiEvent) => persist?.(e),
  };
};

const setup = (firstHeld: Array<typeof PROMPT> = [PROMPT]) => {
  const guard = new OwnershipTracker("this-pod");
  guard.observe("t1", { hostPod: "this-pod", generation: 2 });
  const { store, log, state } = flakyStore();
  const bridges: Array<ReturnType<typeof fakeBridge>> = [];
  const sessions = createSessionManager({
    provisioner: fakeProvisioner(),
    store,
    selfPod: "this-pod",
    ownershipGuard: guard,
    bridgeFactory: () => {
      // Only the first bridge holds the prompt; a re-queue must hand it to the next one.
      const b = fakeBridge(bridges.length === 0 ? firstHeld : []);
      bridges.push(b);
      return b as never;
    },
  } as never);
  return { guard, sessions, log, state, bridges };
};

const closedRuns = (log: AguiEvent[]) =>
  log.filter((e) => e.type === "RUN_FINISHED").map((e) => (e as { runId?: string }).runId);

describe("a durable append that fails before the prompt is sent (#1581)", () => {
  it("re-queues the run's prompt on a fresh bridge instead of dropping it @proves", async () => {
    const { sessions, state, bridges } = setup();
    await sessions.start("t1" as never);
    bridges[0].emit(RUN_STARTED);
    state.failNext = 1;
    bridges[0].emit(USER_START);
    await vi.waitFor(() => expect(bridges[0].cancel).toHaveBeenCalledTimes(1));

    await vi.waitFor(() => expect(bridges[1]?.prompt).toHaveBeenCalledTimes(1));
    expect(bridges[1].prompt.mock.calls[0][0]).toMatchObject({ threadId: "t1", text: PROMPT.text });
  });

  it("closes the open run, so the conversation is not left Assigned with run_started_at set @proves", async () => {
    const { sessions, log, state, bridges } = setup();
    await sessions.start("t1" as never);
    bridges[0].emit(RUN_STARTED);
    state.failNext = 1;
    bridges[0].emit(USER_START);
    await vi.waitFor(() => expect(bridges[0].cancel).toHaveBeenCalledTimes(1));

    await vi.waitFor(() => expect(closedRuns(log)).toEqual(["r1"]));
  });

  it("re-queues once, not forever, while appends keep failing", async () => {
    const { sessions, state, bridges } = setup();
    await sessions.start("t1" as never);
    bridges[0].emit(RUN_STARTED);
    state.failing = true;
    bridges[0].emit(USER_START);
    await vi.waitFor(() => expect(bridges[1]?.prompt).toHaveBeenCalledTimes(1));

    // The retry's bridge fails too and still holds the prompt.
    bridges[1].drainQueue = () => [PROMPT];
    bridges[1].emit(USER_START);
    await vi.waitFor(() => expect(bridges[1].cancel).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 20));

    expect(bridges.length, "no third bridge: the retry budget is spent").toBe(2);
    expect(sessions.get("t1" as SessionId)?.bridge).toBeUndefined();
  });

  it("leaves the run open for the new owner when the conversation moved away @proves", async () => {
    const { guard, sessions, log, state, bridges } = setup();
    await sessions.start("t1" as never);
    bridges[0].emit(RUN_STARTED);
    guard.observe("t1", { hostPod: "other-pod", generation: 3 });
    state.failing = true;
    // Past the cache check, as when the cache trails the row; the store still refuses.
    (guard as { canWrite: (id: string) => boolean }).canWrite = () => true;
    bridges[0].emit(USER_START);
    await vi.waitFor(() => expect(bridges[0].cancel).toHaveBeenCalledTimes(1));
    state.failing = false;
    await new Promise((r) => setTimeout(r, 20));

    expect(bridges.length, "the new owner resumes it; this pod must not").toBe(1);
    expect(closedRuns(log), "its reconcile needs the run open").toEqual([]);
  });
});

describe("a failed append racing other work on the conversation (#1650, scooter-verify appendfail)", () => {
  const prompted = (bridges: Array<ReturnType<typeof fakeBridge>>, text: string) =>
    bridges.flatMap((b) => b.prompt.mock.calls).filter(([input]) => input.text === text).length;

  it("runs a saved in-flight prompt once: the revive replays it, so it is not re-sent too @proves", async () => {
    const { sessions, state, bridges } = setup([]);
    await sessions.start("t1" as never);
    await sessions.prompt("t1" as SessionId, "saved prompt");
    bridges[0].emit(RUN_STARTED);
    state.failNext = 1;
    bridges[0].emit(USER_START);
    await vi.waitFor(() => expect(bridges[1]?.prompt).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));

    expect(prompted(bridges.slice(1), "saved prompt")).toBe(1);
  });

  it("closes only the run that failed, not one a new prompt started meanwhile @proves", async () => {
    const { sessions, log, state, bridges } = setup();
    let release!: () => void;
    await sessions.start("t1" as never);
    bridges[0].cancel.mockImplementation(() => new Promise<void>((r) => (release = r)));
    bridges[0].emit(RUN_STARTED);
    state.failNext = 1;
    bridges[0].emit(USER_START);
    await vi.waitFor(() => expect(bridges[0].cancel).toHaveBeenCalledTimes(1));

    // While the stop awaits cancel(), a prompt revives the conversation and starts run r2.
    await sessions.prompt("t1" as SessionId, "next prompt");
    bridges[1].emit({ ...RUN_STARTED, runId: "r2" } as never);
    await vi.waitFor(() => expect(log.some((e) => (e as { runId?: string }).runId === "r2")).toBe(true));
    release();

    await vi.waitFor(() => expect(closedRuns(log)).toEqual(["r1"]));
    await new Promise((r) => setTimeout(r, 20));
    expect(closedRuns(log), "r2 is live").toEqual(["r1"]);
  });

  it("replays a prompt saved into the bridge the stop detached, even with nothing held @proves", async () => {
    const { sessions, state, bridges } = setup([]);
    await sessions.start("t1" as never);
    let release!: () => void;
    state.metaGate = new Promise<void>((r) => (release = r));
    // bridgeFor hands it bridges[0]; acceptPrompt saves it, then awaits the write.
    const late = sessions.prompt("t1" as SessionId, "late prompt");
    await new Promise((r) => setTimeout(r, 5));
    bridges[0].emit(RUN_STARTED);
    state.failNext = 1;
    bridges[0].emit(USER_START);
    await vi.waitFor(() => expect(bridges[0].cancel).toHaveBeenCalledTimes(1));
    release();
    await late;

    await vi.waitFor(() => expect(prompted(bridges.slice(1), "late prompt")).toBe(1));
  });
});
