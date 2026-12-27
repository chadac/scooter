/**
 * A root and its subagents sharing one workspace: the races the TLA+ model in
 * chadac-me/scooter-verify#4 reproduces, one describe per race.
 */

import { describe, it, expect, vi } from "vitest";

import {
  createSessionManager,
  SubagentFinishingError,
  type ConversationStore,
  type WorkspaceProvisioner,
  type SessionManagerDeps,
} from "../../src/session/manager.js";
import { createSubagentManager } from "../../src/session/subagentManager.js";
import { createSubagentReporter, type CompletionSessions } from "../../src/session/subagentCompletion.js";
import { createMemoryNotificationStore } from "../../src/notify/memoryStore.js";
import type { BusEvent } from "../../src/notify/types.js";
import type { AguiEvent, SessionBridge } from "../../src/bridge.js";
import type { SandboxRef, SessionId } from "../../src/types.js";

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

const settle = () => new Promise((r) => setTimeout(r, 20));

/** "settled" once `p` has resolved, else "pending". */
async function state(p: Promise<unknown>): Promise<"settled" | "pending"> {
  return Promise.race([p.then(() => "settled" as const), settle().then(() => "pending" as const)]);
}

const fakeProvisioner = () =>
  ({
    create: vi.fn(async (id: string) => ({ name: `conv-${id}`, namespace: "ns" })),
    suspend: vi.fn(async () => {}),
    resume: vi.fn(async (ref: SandboxRef) => ref),
    destroy: vi.fn(async () => {}),
    pendingRestart: vi.fn(async () => undefined),
    restart: vi.fn(async () => ({ fromImage: "os:old", toImage: "os:new", imageCurrent: true, sizeApplied: false, ready: true })),
  }) satisfies WorkspaceProvisioner;

const memoryStore = (): ConversationStore => {
  const logs = new Map<SessionId, AguiEvent[]>();
  return {
    appendEvent: async (id, e) => {
      (logs.get(id) ?? logs.set(id, []).get(id)!).push(e);
    },
    async *readEvents(id) {
      yield* logs.get(id) ?? [];
    },
    gooseStatePath: (id) => `/state/${id}/goose`,
  };
};

/** Fake bridges with test-set run state; each keeps the run gate the manager gave it. */
function fakeBridges() {
  type Fake = { running: boolean; queued: number; stop: ReturnType<typeof vi.fn>; runGate?: () => Promise<void> };
  const bridges = new Map<string, Fake>();
  const factory: SessionManagerDeps["bridgeFactory"] = ({ conversationId, runGate }) => {
    const b: Fake = { running: false, queued: 0, stop: vi.fn(async () => {}), runGate };
    bridges.set(conversationId, b);
    return {
      onEvent: () => () => {},
      onPersist: () => () => {},
      prompt: async () => {
        b.queued++;
        return "run-1";
      },
      cancel: async () => {},
      stop: b.stop,
      start: async () => {},
      drainQueue: () => [],
      queueState: () => ({ running: b.running, currentRunMs: 0, queued: b.queued, maxQueuedPriority: 0 }),
      answerPermission: () => {},
    } as unknown as SessionBridge;
  };
  return { factory, bridges };
}

function setup(extra: Partial<SessionManagerDeps> = {}) {
  const provisioner = fakeProvisioner();
  const b = fakeBridges();
  const sessions = createSessionManager({ provisioner, store: memoryStore(), bridgeFactory: b.factory, ...extra });
  return { provisioner, sessions, ...b };
}

/** A root with one idle subagent. */
async function rootAndChild(extra: Partial<SessionManagerDeps> = {}) {
  const s = setup(extra);
  const root = await s.sessions.start("root", undefined, "alice");
  const child = await s.sessions.spawnChild(root.id, "child", { prompt: "work" });
  s.bridges.get(child.id)!.queued = 0; // its first run is done
  return { ...s, root, child };
}

describe("restartWorkspace holds the workspace until the cycle (2b)", () => {
  it("a subagent's next run waits for the restart, while the caller's own run goes on", async () => {
    const { provisioner, sessions, bridges, root, child } = await rootAndChild();
    const cycle = deferred();
    provisioner.restart.mockImplementationOnce(async () => {
      await cycle.promise; // reading the CR before the forced cycle
      return { fromImage: "os:old", toImage: "os:new", imageCurrent: true, sizeApplied: false, ready: true };
    });
    bridges.get(root.id)!.running = true;
    const restarting = sessions.restartWorkspace!(root.id);

    expect(await state(bridges.get(child.id)!.runGate!())).toBe("pending");
    expect(await state(bridges.get(root.id)!.runGate!())).toBe("settled");
    await expect(sessions.stopWorkspace!(child.id)).rejects.toMatchObject({ code: 409 });

    const childRun = bridges.get(child.id)!.runGate!();
    cycle.resolve();
    await restarting;
    expect(await state(childRun)).toBe("settled");
  });
});

describe("stopWorkspace holds the workspace until the stop (stop)", () => {
  it("a subagent's next run starts only after the pod is stopped", async () => {
    const { provisioner, sessions, bridges, root, child } = await rootAndChild();
    const order: string[] = [];
    const reading = deferred();
    provisioner.pendingRestart.mockImplementationOnce(async () => {
      await reading.promise;
      return undefined;
    });
    provisioner.suspend.mockImplementation(async () => void order.push("stop"));
    bridges.get(root.id)!.running = true;
    const stopping = sessions.stopWorkspace!(root.id);

    const childRun = bridges.get(child.id)!.runGate!().then(() => order.push("child run"));
    await settle();
    expect(order).toEqual([]);
    await expect(sessions.restartWorkspace!(child.id)).rejects.toMatchObject({ code: 409 });

    reading.resolve();
    expect(await stopping).toMatchObject({ deferred: true });
    await childRun;
    expect(order).toEqual(["stop", "child run"]);
  });
});

describe("sweepIdle and a subagent revived mid-sweep (idle sweep)", () => {
  it("does not suspend the root when a subagent revives during the sweep's awaits", async () => {
    const probe = deferred<boolean>();
    const { provisioner, sessions, root, child } = await rootAndChild({ hasRunningBackgroundJob: () => probe.promise });
    await sessions.suspend(child.id);

    const sweeping = sessions.sweepIdle(0);
    await settle(); // the sweep is inside the job probe
    void sessions.prompt(child.id, "clarification");
    await settle();
    probe.resolve(false);

    expect(await sweeping).toEqual([]);
    expect(provisioner.suspend).not.toHaveBeenCalled();
    expect(sessions.get(root.id)?.status).toBe("running");
  });

  it("a subagent revived while its root suspends waits, then revives the root", async () => {
    const { provisioner, sessions, bridges, root, child } = await rootAndChild();
    await sessions.suspend(child.id);
    const stopping = deferred();
    bridges.get(root.id)!.stop.mockImplementationOnce(() => stopping.promise);
    const order: string[] = [];
    provisioner.suspend.mockImplementation(async () => void order.push("suspend"));
    provisioner.resume.mockImplementation(async (ref: SandboxRef) => (order.push("resume"), ref));

    const sweeping = sessions.sweepIdle(0);
    await settle(); // inside suspend(), awaiting bridge.stop()
    const prompting = sessions.prompt(child.id, "clarification");
    await settle();
    expect(order).toEqual([]);

    stopping.resolve();
    expect(await sweeping).toEqual([root.id]);
    await prompting;
    expect(order).toEqual(["suspend", "resume"]);
    expect(sessions.get(root.id)?.status).toBe("running");
    expect(sessions.get(child.id)?.status).toBe("running");
  });
});

describe("a subagent the reaper is ending takes no prompts (4a)", () => {
  it("an accepted prompt counts as busy before it reaches the bridge's queue", async () => {
    const { sessions, child } = await rootAndChild();
    await sessions.suspend(child.id); // so the prompt waits on a revive
    const prompting = sessions.prompt(child.id, "clarification");
    expect(sessions.get(child.id)?.acceptedPrompts).toBe(1);
    expect(sessions.beginFinishing(child.id)).toBe(false);
    await prompting;
    expect(sessions.get(child.id)?.acceptedPrompts).toBe(0);
    expect(sessions.beginFinishing(child.id), "queued in the bridge now").toBe(false);
  });

  it("once finishing, prompts are refused and send_to_subagent reports not-running", async () => {
    const { sessions, bridges, root, child } = await rootAndChild();
    expect(sessions.beginFinishing(child.id)).toBe(true);
    await expect(sessions.prompt(child.id, "late")).rejects.toBeInstanceOf(SubagentFinishingError);
    await expect(sessions.promptByThread(child.threadId, "late")).rejects.toBeInstanceOf(SubagentFinishingError);

    bridges.get(child.id)!.running = true; // still looks running to the parent
    const subagents = createSubagentManager(sessions, memoryStore());
    expect(await subagents.send(root.id, child.id, "late")).toEqual({ outcome: "not-running" });
  });

  it("the reporter leaves a child with an accepted prompt running", async () => {
    const { sessions, root, child } = await rootAndChild();
    const store = memoryStore();
    await store.appendEvent(child.id, { type: "RUN_FINISHED", threadId: child.id, runId: "r1" } as AguiEvent);
    const publish = vi.fn(async () => true);
    const reporter = createSubagentReporter({ sessions, store, bus: { publish } });
    await sessions.suspend(child.id);

    const prompting = sessions.prompt(child.id, "clarification");
    await reporter.report(child.id, root.id);
    await prompting;
    expect(publish).not.toHaveBeenCalled();
    expect(sessions.get(child.id)?.status).toBe("running");
    expect(reporter.reported(child.id), "the backstop retries it").toBe(false);
  });
});

describe("subagent.finished survives an agent-host restart once (4c)", () => {
  it("a second reporter (a restarted host) publishes a notice the bus drops", async () => {
    const notices = createMemoryNotificationStore();
    const published: BusEvent[] = [];
    const appended: boolean[] = [];
    const bus = {
      publish: async (ev: BusEvent) => {
        published.push(ev);
        const added = await notices.appendEvent(ev, Date.now());
        appended.push(added);
        return added;
      },
    };
    const child = { id: "child", parentId: "root", kind: "subagent" as const, status: "running", bridge: { queueState: () => ({ running: false }), cancel: () => {} } };
    // end() never lands: the host restarts between the publish and the end.
    const sessions: CompletionSessions = {
      get: (id) => (id === "child" ? child : id === "root" ? { id: "root" } : undefined),
      beginFinishing: () => true,
      end: async () => {},
    };
    const store = memoryStore();
    await store.appendEvent("child" as SessionId, { type: "RUN_FINISHED", threadId: "child", runId: "r1" } as AguiEvent);

    await createSubagentReporter({ sessions, store, bus }).report("child" as SessionId, "root" as SessionId);
    await createSubagentReporter({ sessions, store, bus }).report("child" as SessionId, "root" as SessionId);

    expect(published.map((e) => e.dedupeKey)).toEqual(["subagent.finished:child", "subagent.finished:child"]);
    expect(appended).toEqual([true, false]);
  });
});
