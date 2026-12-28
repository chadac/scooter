/** A run appends at its start generation (Handover.tla run_gen_fence). */
import { describe, it, expect, vi } from "vitest";

import { createSessionManager, type AppendOptions, type ConversationStore, type WorkspaceProvisioner } from "../../src/session/manager.js";
import type { OwnershipGuard } from "../../src/session/ownershipGuard.js";
import type { AguiEvent } from "../../src/bridge.js";
import type { SessionId } from "../../src/types.js";

const provisioner = (): WorkspaceProvisioner =>
  ({
    create: vi.fn(async (short: string) => ({ name: `ws-${short}`, namespace: "ns" })),
    resume: vi.fn(async () => {}),
    suspend: vi.fn(async () => {}),
    destroy: vi.fn(async () => {}),
  }) as never;

/** Records the generation each append presented, once its promise resolves. */
const recordingStore = () => {
  const appends: Array<{ type: string; generation: Promise<number | undefined> | undefined }> = [];
  const store = {
    appendEvent: async (_id: SessionId, e: AguiEvent, opts?: AppendOptions) => {
      appends.push({ type: e.type, generation: opts?.generation });
    },
    async *readEvents() {},
    gooseStatePath: (id: SessionId) => `/state/${id}/goose`,
  } as unknown as ConversationStore;
  const presented = () => Promise.all(appends.map(async (a) => [a.type, await a.generation] as const));
  return { store, presented };
};

/** A row whose cache lags until confirmOwns re-reads it. */
const rowGuard = () => {
  const row = { gen: 1 };
  let cached = 1;
  const confirmOwns = vi.fn(async () => {
    cached = row.gen;
    return true;
  });
  const guard: OwnershipGuard = {
    canWrite: () => true,
    owns: () => true,
    confirmOwns,
    observedGeneration: () => cached,
  };
  return { guard, row, confirmOwns, setCached: (g: number) => (cached = g) };
};

function harness(turn: (persist: (e: AguiEvent) => void, n: number) => void | Promise<void>) {
  let persist: ((e: AguiEvent) => void) | undefined;
  let n = 0;
  const bridgeFactory = () =>
    ({
      start: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      onEvent: () => () => {},
      onTitle: () => () => {},
      onPersist: (cb: (e: AguiEvent) => void) => {
        persist = cb;
        return () => {};
      },
      prompt: vi.fn(async () => {
        await turn(persist!, ++n);
        return `r${n}`;
      }),
    }) as never;
  const { store, presented } = recordingStore();
  const g = rowGuard();
  const sessions = createSessionManager({ provisioner: provisioner(), store, bridgeFactory, ownershipGuard: g.guard });
  return { sessions, presented, ...g };
}

const started = (n: number) => ({ type: "RUN_STARTED", threadId: "t1", runId: `r${n}` }) as AguiEvent;
const text = (n: number) => ({ type: "TEXT_MESSAGE_CONTENT", messageId: `m${n}`, delta: "x" }) as AguiEvent;

describe("run generation fence", () => {
  it("a run keeps presenting its START generation after a silent regain", async () => {
    const h = harness(async (persist, n) => {
      persist(started(n));
      // Lost and regained after the pin; the cache never shows it.
      await new Promise((r) => setTimeout(r, 0));
      h.row.gen = 3;
      h.setCached(3);
      persist(text(n));
    });
    const conv = await h.sessions.start("t1" as never);
    await h.sessions.prompt(conv.id as SessionId, "hi");

    expect(h.confirmOwns, "the run re-reads its row when it starts").toHaveBeenCalled();
    const run = (await h.presented()).filter(([type]) => type === "RUN_STARTED" || type === "TEXT_MESSAGE_CONTENT");
    expect(run).toEqual([
      ["RUN_STARTED", 1],
      ["TEXT_MESSAGE_CONTENT", 1],
    ]);
  });

  it("the start read is the ROW, not a cache that lags it", async () => {
    const h = harness((persist, n) => {
      persist(started(n));
      persist(text(n));
    });
    h.row.gen = 5; // the cache still says 1
    const conv = await h.sessions.start("t1" as never);
    await h.sessions.prompt(conv.id as SessionId, "hi");

    const gens = (await h.presented()).filter(([type]) => type !== "SYSTEM_MESSAGE").map(([, g]) => g);
    expect(new Set(gens.filter((g) => g !== undefined))).toEqual(new Set([5]));
  });

  it("each run re-pins: the next run presents the generation current when IT starts", async () => {
    const h = harness((persist, n) => {
      persist(started(n));
      persist(text(n));
    });
    const conv = await h.sessions.start("t1" as never);
    await h.sessions.prompt(conv.id as SessionId, "one");
    h.row.gen = 3;
    await h.sessions.prompt(conv.id as SessionId, "two");

    const texts = (await h.presented()).filter(([type]) => type === "TEXT_MESSAGE_CONTENT").map(([, g]) => g);
    expect(texts).toEqual([1, 3]);
  });
});
