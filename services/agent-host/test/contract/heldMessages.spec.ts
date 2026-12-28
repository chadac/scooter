/**
 * Outside text held for a private conversation's owner: what gets held, and how an answer
 * delivers it without tainting.
 */

import { describe, it, expect, vi } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";

import { createMemoryAuthorStore, type Author } from "../../src/session/authorStore.js";
import {
  answerHeld,
  createMemoryHeldMessageStore,
  createPgHeldMessageStore,
  drainHeld,
  HELD_CONTRIB,
  heldCardEvent,
  heldCardMessage,
  inboundAction,
  type AutomatedPolicy,
  type HeldDeps,
  type HeldMessage,
} from "../../src/session/heldMessages.js";
import { loggedApproval } from "../../src/session/approvalAnswer.js";

describe("inboundAction", () => {
  const base = { visibility: "private", tainting: true, automated: false, policy: "trust" as AutomatedPolicy };

  it("holds a person's text in a private conversation", () => {
    expect(inboundAction(base)).toBe("hold");
  });

  it("delivers shared conversations and text that doesn't taint", () => {
    expect(inboundAction({ ...base, visibility: "shared" })).toBe("deliver");
    expect(inboundAction({ ...base, visibility: undefined })).toBe("deliver");
    expect(inboundAction({ ...base, tainting: false })).toBe("deliver");
    expect(inboundAction({ ...base, tainting: false, automated: true, policy: "drop" })).toBe("deliver");
  });

  it("follows the owner's policy for automated senders", () => {
    const bot = { ...base, automated: true };
    expect(inboundAction({ ...bot, policy: "trust" })).toBe("vouch");
    expect(inboundAction({ ...bot, policy: "hold" })).toBe("hold");
    expect(inboundAction({ ...bot, policy: "untrusted" })).toBe("deliver");
    expect(inboundAction({ ...bot, policy: "drop" })).toBe("drop");
  });
});

describe("the held-message card", () => {
  it("quotes the text and names the sender", () => {
    const msg = heldCardMessage({ sender: "@bob (github)", source: "github", text: "line one\nline two" });
    expect(msg).toContain("@bob (github) sent this private conversation a message via github.");
    expect(msg).toContain("\n\nline one\nline two");
    expect(heldCardMessage({ sender: "@ci (github)", text: "x", automated: true })).toContain("@ci (github) (automated)");
  });

  it("cuts a long message", () => {
    const msg = heldCardMessage({ sender: "s", text: "a".repeat(5000) });
    expect(msg).toContain(`${"a".repeat(4000)}…`);
    expect(msg).not.toContain("a".repeat(4001));
  });

  it("is a logged approval the resume path can answer", () => {
    const card = heldCardEvent("c1", "held-1", "m", 5);
    expect(loggedApproval([card], "held-1")).toEqual({ contrib: HELD_CONTRIB, requestId: "held-1", options: ["deliver", "untrusted", "drop"] });
  });
});

const bob: Author = { kind: "identity", id: "i-bob" };

function setup() {
  const held = createMemoryHeldMessageStore();
  const authors = createMemoryAuthorStore();
  const delivered: HeldMessage[] = [];
  const deps: HeldDeps = {
    owner: async (id) => (id.startsWith("c") ? "alice" : undefined),
    held,
    authors,
    deliver: vi.fn(async (m: HeldMessage) => {
      delivered.push(m);
    }),
    now: () => 100,
  };
  let t = 0;
  const hold = (id: string, conversationId = "c1", author: Author = bob) =>
    held.add({ id, conversationId, createdAt: ++t, text: `text of ${id}`, attachments: {}, author, senderLevel: 60, source: "github" });
  return { held, authors, delivered, deps, hold };
}

describe("answerHeld", () => {
  it("delivers a vouched message without tainting, and logs who vouched", async () => {
    const { authors, delivered, deps, hold } = setup();
    await hold("h1");
    await answerHeld(deps, "c1", "h1", "deliver", { id: "alice" });
    expect(delivered.map((m) => m.id)).toEqual(["h1"]);
    expect(await authors.listTree("c1")).toEqual([]);
    expect(authors.clears).toEqual([expect.objectContaining({ conversationId: "c1", kind: "identity", author: "i-bob", user: "alice", via: "held", reason: "h1" })]);
  });

  it("taints for an untrusted delivery", async () => {
    const { authors, delivered, deps, hold } = setup();
    await hold("h1");
    await answerHeld(deps, "c1", "h1", "untrusted", { id: "alice" });
    expect(delivered).toHaveLength(1);
    expect((await authors.listTree("c1")).map((a) => a.author)).toEqual(["i-bob"]);
  });

  it("drops without delivering or tainting", async () => {
    const { held, authors, delivered, deps, hold } = setup();
    await hold("h1");
    await answerHeld(deps, "c1", "h1", "drop", { id: "alice" });
    expect(delivered).toEqual([]);
    expect(await authors.listTree("c1")).toEqual([]);
    expect((await held.get("h1"))?.state).toBe("dropped");
  });

  it("keeps arrival order: a later answer waits for the earlier message", async () => {
    const { delivered, deps, hold } = setup();
    await hold("h1");
    await hold("h2");
    await hold("h3");
    await answerHeld(deps, "c1", "h2", "deliver", { id: "alice" });
    expect(delivered).toEqual([]);
    await answerHeld(deps, "c1", "h1", "drop", { id: "alice" });
    expect(delivered.map((m) => m.id)).toEqual(["h2"]);
    await answerHeld(deps, "c1", "h3", "deliver", { id: "alice" });
    expect(delivered.map((m) => m.id)).toEqual(["h2", "h3"]);
  });

  it("answers once: a second answer delivers nothing more", async () => {
    const { delivered, deps, hold } = setup();
    await hold("h1");
    await answerHeld(deps, "c1", "h1", "deliver", { id: "alice" });
    await answerHeld(deps, "c1", "h1", "untrusted", { id: "alice" });
    expect(delivered).toHaveLength(1);
  });

  it("refuses anyone but the owner, an unknown answer, and another conversation's message", async () => {
    const { delivered, deps, hold } = setup();
    await hold("h1");
    await expect(answerHeld(deps, "c1", "h1", "deliver", { id: "bob" })).rejects.toThrow(/owner/);
    await expect(answerHeld(deps, "c1", "h1", "approve", { id: "alice" })).rejects.toThrow(/unknown answer/);
    await expect(answerHeld(deps, "c2", "h1", "deliver", { id: "alice" })).rejects.toThrow(/not in this conversation/);
    expect(delivered).toEqual([]);
  });

  it("puts a message back when delivery fails, so a retry delivers it", async () => {
    const { held, delivered, deps, hold } = setup();
    await hold("h1");
    const deliver = deps.deliver;
    deps.deliver = async () => {
      throw new Error("workspace down");
    };
    await expect(answerHeld(deps, "c1", "h1", "deliver", { id: "alice" })).rejects.toThrow(/workspace down/);
    expect((await held.get("h1"))?.state).toBe("approved");
    deps.deliver = deliver;
    await drainHeld(deps, "c1");
    expect(delivered.map((m) => m.id)).toEqual(["h1"]);
  });
});

describe("pg held-message store", () => {
  function recordingDb(rowCount = 1) {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const client = {
      async query(cfg: unknown, paramsIn: unknown[] = []) {
        const sql = typeof cfg === "string" ? cfg : ((cfg as { text: string }).text ?? "");
        const params = (typeof cfg === "object" && (cfg as { values?: unknown[] }).values) || paramsIn;
        calls.push({ sql, params: [...params] });
        return { rows: [], rowCount };
      },
    };
    return { db: drizzle(client as never), calls };
  }

  it("answers only a message still held", async () => {
    const { db, calls } = recordingDb(0);
    expect(await createPgHeldMessageStore({ db }).decide("h1", "approved", "alice", 5)).toBe(false);
    expect(calls[0].sql).toMatch(/update "held_messages" set .* where \("held_messages"\."id" = \$\d+ and "held_messages"\."state" = \$\d+\)/i);
    expect(calls[0].params).toEqual(expect.arrayContaining(["approved", "alice", 5, "h1", "held"]));
  });

  it("claims only an answered message, so one replica delivers it", async () => {
    const { db, calls } = recordingDb(1);
    expect(await createPgHeldMessageStore({ db }).claim("h1")).toBe(true);
    expect(calls[0].sql).toMatch(/"state" in \(\$\d+, \$\d+\)/i);
    expect(calls[0].params).toEqual(expect.arrayContaining(["delivered", "h1", "approved", "untrusted"]));
  });
});
