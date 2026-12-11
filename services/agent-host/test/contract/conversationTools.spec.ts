/**
 * conversation_status reports who a conversation acts for; make_conversation_private asks the
 * owner with a card and never flips anything itself. The owner-only PATCH /visibility stays the
 * sole way back to shared.
 */

import { describe, it, expect } from "vitest";

import { createSessionManager, type SandboxProvisioner, type ConversationStore } from "../../src/session/manager.js";
import {
  formatDuration,
  handleConversationStatus,
  handleLockConversationPrivate,
  handleMakeConversationPrivate,
  handleRequestUntaint,
  type ConversationToolsWiring,
} from "../../src/agent/conversationTools.js";
import type { AguiEvent, SessionBridge } from "../../src/bridge.js";
import type { SessionId } from "../../src/types.js";
import type { ResolvedAuthor } from "../../src/session/authorStore.js";

const fakeProvisioner = (): SandboxProvisioner => ({
  create: async (id) => ({ name: `conv-${id}`, namespace: "ns" }),
  suspend: async () => {},
  resume: async (ref) => ref,
  destroy: async () => {},
});

const inMemoryStore = (): ConversationStore => {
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

const idleBridge = () =>
  ({
    onEvent: () => () => {},
    onPersist: () => () => {},
    prompt: async () => {},
    cancel: () => {},
    stop: async () => {},
    start: async () => {},
    queueState: () => ({ running: false, currentRunMs: 0, queued: 0, maxQueuedPriority: 0 }),
    answerPermission: () => {},
  }) as unknown as SessionBridge;

/** A session manager plus the wiring index.ts builds, with memory standing in for the store. */
function setup() {
  const sessions = createSessionManager({ provisioner: fakeProvisioner(), store: inMemoryStore(), bridgeFactory: idleBridge });
  const cards: Array<{ id: string; reason: string }> = [];
  const locks: Array<{ id: string; reason: string; shared: boolean }> = [];
  const wiring: ConversationToolsWiring = {
    get: (id) => sessions.get(id as SessionId),
    currentVisibility: async (id) => sessions.get(id as SessionId)?.visibility ?? "shared",
    requestPrivate: async (id, reason) => { cards.push({ id, reason }); },
    privateLocked: async (id) => sessions.get(id as SessionId)?.privateLocked === true,
    requestLock: async (id, reason, shared) => { locks.push({ id, reason, shared }); },
    resources: async () => ({ limits: { cpu: "2", memory: "4Gi" } }),
  };
  return { sessions, wiring, cards, locks };
}

const textOf = (r: { content: Array<{ text: string }> }) => r.content.map((c) => c.text).join("");

describe("make_conversation_private", () => {
  it("asks the owner with a card and leaves the conversation shared", async () => {
    const { sessions, wiring, cards } = setup();
    await sessions.start("t", undefined, "alice");
    const r = await handleMakeConversationPrivate(wiring, "t", { reason: "push over ssh" });
    expect(r.isError).toBeFalsy();
    expect(textOf(r)).toMatch(/Asked the owner/);
    expect(cards).toEqual([{ id: "t", reason: "push over ssh" }]);
    expect(sessions.get("t" as SessionId)?.visibility ?? "shared").toBe("shared");
  });

  it("reports an already-private conversation without a card", async () => {
    const { sessions, wiring, cards } = setup();
    await sessions.start("t", undefined, "alice", { visibility: "private" });
    const r = await handleMakeConversationPrivate(wiring, "t", { reason: "x" });
    expect(r.isError).toBeFalsy();
    expect(textOf(r)).toMatch(/already private/);
    expect(cards).toEqual([]);
  });

  it("refuses a conversation with no owner, and a missing reason", async () => {
    const { sessions, wiring, cards } = setup();
    await sessions.start("t");
    expect((await handleMakeConversationPrivate(wiring, "t", { reason: "x" })).isError).toBe(true);
    await sessions.start("u", undefined, "alice");
    expect(textOf(await handleMakeConversationPrivate(wiring, "u", { reason: "  " }))).toMatch(/Give a reason/);
    expect(cards).toEqual([]);
  });

  it("from a subagent, raises the card in the subagent's own run", async () => {
    const { sessions, wiring, cards } = setup();
    const root = await sessions.start("root", undefined, "alice");
    const child = await sessions.spawnChild(root.id, "child", { prompt: "x" });
    const r = await handleMakeConversationPrivate(wiring, child.id, { reason: "x" });
    expect(r.isError).toBeFalsy();
    expect(cards.map((c) => c.id)).toEqual([child.id]);
  });

  it("refuses an unknown conversation", async () => {
    const { wiring } = setup();
    const r = await handleMakeConversationPrivate(wiring, "nope", { reason: "x" });
    expect(r.isError).toBe(true);
  });
});

describe("lock_conversation_private", () => {
  it("asks the owner with a card, saying whether it is still shared, and locks nothing itself", async () => {
    const { sessions, wiring, locks } = setup();
    await sessions.start("t", undefined, "alice");
    await sessions.start("p", undefined, "alice", { visibility: "private" });
    expect(textOf(await handleLockConversationPrivate(wiring, "t", { reason: "show settings" }))).toMatch(/Asked the owner/);
    await handleLockConversationPrivate(wiring, "p", { reason: "show settings" });
    expect(locks).toEqual([
      { id: "t", reason: "show settings", shared: true },
      { id: "p", reason: "show settings", shared: false },
    ]);
    expect(sessions.get("t" as SessionId)?.privateLocked).toBeFalsy();
  });

  it("reports an already-locked conversation without a card, and conversation_status shows the lock", async () => {
    const { sessions, wiring, locks } = setup();
    await sessions.start("t", undefined, "alice");
    await sessions.setVisibility("t" as SessionId, "private", { lock: true });
    expect(textOf(await handleLockConversationPrivate(wiring, "t", { reason: "x" }))).toMatch(/already locked/);
    expect(locks).toEqual([]);
    expect(textOf(await handleConversationStatus(wiring, "t"))).toMatch(/visibility: private \(locked: it can never be shared\)/);
  });

  it("refuses a conversation with no owner, and a missing reason", async () => {
    const { sessions, wiring, locks } = setup();
    await sessions.start("t");
    expect((await handleLockConversationPrivate(wiring, "t", { reason: "x" })).isError).toBe(true);
    await sessions.start("u", undefined, "alice");
    expect(textOf(await handleLockConversationPrivate(wiring, "u", { reason: " " }))).toMatch(/Give a reason/);
    expect(locks).toEqual([]);
  });
});

describe("a locked conversation", () => {
  it("can never go shared again, and its subagents stay private", async () => {
    const { sessions } = setup();
    const root = await sessions.start("root", undefined, "alice");
    const child = await sessions.spawnChild(root.id, "child", { prompt: "x" });
    await sessions.setVisibility(root.id, "private", { lock: true });
    await expect(sessions.setVisibility(root.id, "shared")).rejects.toThrow(/locked private/);
    expect(sessions.get(root.id)?.visibility).toBe("private");
    expect(sessions.get(child.id)?.visibility).toBe("private");
  });

  it("refuses a lock that would leave it shared", async () => {
    const { sessions } = setup();
    await sessions.start("t", undefined, "alice");
    await expect(sessions.setVisibility("t" as SessionId, "shared", { lock: true })).rejects.toThrow(/only a private/);
    expect(sessions.get("t" as SessionId)?.privateLocked).toBeFalsy();
  });
});

describe("conversation_status", () => {
  it("reports a shared conversation and its sandbox", async () => {
    const { sessions, wiring } = setup();
    await sessions.start("t", undefined, "alice");
    const out = textOf(await handleConversationStatus(wiring, "t"));
    expect(out).toMatch(/owner: alice/);
    expect(out).toMatch(/visibility: shared/);
    expect(out).toMatch(/limits cpu=2, memory=4Gi/);
  });

  it("reflects the root going private, and a subagent reports its root's", async () => {
    const { sessions, wiring } = setup();
    const root = await sessions.start("root", undefined, "alice");
    const child = await sessions.spawnChild(root.id, "child", { prompt: "x" });
    await sessions.setVisibility(root.id, "private");
    const out = textOf(await handleConversationStatus(wiring, child.id));
    expect(out).toMatch(/subagent of: root/);
    expect(out).toMatch(/visibility: private/);
  });

  it("errors on an unknown conversation", async () => {
    const { wiring } = setup();
    expect((await handleConversationStatus(wiring, "nope")).isError).toBe(true);
  });

  it("formats durations as their two largest units", () => {
    expect(formatDuration(0)).toBe("0s");
    expect(formatDuration(65_000)).toBe("1m 5s");
    expect(formatDuration(2 * 3600_000 + 5_000)).toBe("2h 0m");
    expect(formatDuration(3 * 86400_000 + 4 * 3600_000)).toBe("3d 4h");
  });
});

const bob: ResolvedAuthor = { conversationId: "t", kind: "user", author: "bob", user: "bob", lastAt: 1 };
const someone: ResolvedAuthor = {
  conversationId: "t", kind: "identity", author: "i-1", user: null, lastAt: 2, provider: "github", handle: "someone",
};

/** setup() plus a fixed taint and a record of the cards raised. */
function taintedSetup(authors: ResolvedAuthor[]) {
  const { sessions, wiring } = setup();
  const cards: Array<{ id: string; authors: ResolvedAuthor[]; reason: string }> = [];
  wiring.taint = async () => authors;
  wiring.requestUntaint = async (id, a, reason) => {
    cards.push({ id, authors: a, reason });
  };
  return { sessions, wiring, cards };
}

describe("conversation_status taint", () => {
  it("names who taints a private conversation", async () => {
    const { sessions, wiring } = taintedSetup([someone, bob, { ...bob, conversationId: "child" }]);
    await sessions.start("t", undefined, "alice", { visibility: "private" });
    const out = textOf(await handleConversationStatus(wiring, "t"));
    expect(out).toMatch(/credentials: none — tainted by @someone \(github\) and user bob\. .*request_untaint/);
  });

  it("says a clean private conversation acts as its owner", async () => {
    const { sessions, wiring } = taintedSetup([]);
    await sessions.start("t", undefined, "alice", { visibility: "private" });
    expect(textOf(await handleConversationStatus(wiring, "t"))).toMatch(/credentials: the owner's/);
  });

  it("fails closed when the authors can't be read", async () => {
    const { sessions, wiring } = taintedSetup([]);
    wiring.taint = async () => {
      throw new Error("db down");
    };
    await sessions.start("t", undefined, "alice", { visibility: "private" });
    expect(textOf(await handleConversationStatus(wiring, "t"))).toMatch(/credentials: none — the authors could not be read/);
  });
});

describe("request_untaint", () => {
  it("raises a card with the authors and the reason", async () => {
    const { sessions, wiring, cards } = taintedSetup([bob]);
    await sessions.start("t", undefined, "alice", { visibility: "private" });
    const r = await handleRequestUntaint(wiring, "t", { reason: "push the fix as alice" });
    expect(r.isError).toBeFalsy();
    expect(cards).toEqual([{ id: "t", authors: [bob], reason: "push the fix as alice" }]);
  });

  it("refuses a shared conversation, a missing reason and a clean conversation", async () => {
    const shared = taintedSetup([bob]);
    await shared.sessions.start("t", undefined, "alice");
    expect((await handleRequestUntaint(shared.wiring, "t", { reason: "x" })).isError).toBe(true);

    const priv = taintedSetup([bob]);
    await priv.sessions.start("t", undefined, "alice", { visibility: "private" });
    expect((await handleRequestUntaint(priv.wiring, "t", { reason: "  " })).isError).toBe(true);

    const clean = taintedSetup([]);
    await clean.sessions.start("t", undefined, "alice", { visibility: "private" });
    expect(textOf(await handleRequestUntaint(clean.wiring, "t", { reason: "x" }))).toMatch(/not tainted/);
    expect([...shared.cards, ...priv.cards, ...clean.cards]).toEqual([]);
  });
});
