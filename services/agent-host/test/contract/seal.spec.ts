/**
 * Sealing: the agent only asks; the owner's approval seals for good, and a sealed tree's
 * history is shown to its owner alone.
 */

import type { IncomingMessage } from "node:http";

import { describe, it, expect } from "vitest";

import { answerSeal, sealMessage, sealReasonOf, type SealAnswerDeps } from "../../src/session/seal.js";
import { createAccessCheck } from "../../src/session/access.js";
import { handleSealConversation, type ConversationToolsWiring } from "../../src/agent/conversationTools.js";
import type { AguiEvent } from "../../src/bridge.js";
import type { Conversation } from "../../src/session/manager.js";

function setup(sealed = false, owner: string | null = "alice") {
  const done: Array<[string, string]> = [];
  const told: string[] = [];
  const deps: SealAnswerDeps = {
    access: async () => (owner === null ? undefined : { owner, sealed: sealed ? { at: 1, reason: "x" } : undefined }),
    seal: async (id, reason) => { done.push([id, reason]); },
    tell: (_id, text) => { told.push(text); },
  };
  return { deps, done, told };
}

describe("answerSeal", () => {
  it("approve by the owner seals with the card's reason", async () => {
    const { deps, done, told } = setup();
    await answerSeal(deps, "c1", "approve", { id: "alice" }, "gmail:read-medical");
    expect(done).toEqual([["c1", "gmail:read-medical"]]);
    expect(told[0]).toMatch(/sealed this conversation/);
  });

  it("deny seals nothing", async () => {
    const { deps, done, told } = setup();
    await answerSeal(deps, "c1", "deny", { id: "alice" }, "r");
    expect(done).toEqual([]);
    expect(told[0]).toMatch(/declined/);
  });

  it("refuses anyone but the owner", async () => {
    const { deps, done } = setup();
    await expect(answerSeal(deps, "c1", "approve", { id: "bob" }, "r")).rejects.toThrow(/owner/);
    await expect(answerSeal(setup(false, null).deps, "c1", "approve", { id: "alice" }, "r")).rejects.toThrow(/owner/);
    expect(done).toEqual([]);
  });

  it("an already-sealed tree is left alone", async () => {
    const { deps, done, told } = setup(true);
    await answerSeal(deps, "c1", "approve", { id: "alice" }, "r");
    expect(done).toEqual([]);
    expect(told[0]).toMatch(/already sealed/);
  });

  it("the card says it is irreversible and carries the reason", () => {
    expect(sealMessage("gmail:read-medical")).toMatch(/cannot be undone[\s\S]*reason: gmail:read-medical/);
  });

  it("a restarted answer reads its reason back from the log", () => {
    const events = [
      { type: "RUN_FINISHED", outcome: { type: "interrupt", interrupts: [{ id: "seal-1", metadata: { contrib: "seal", reason: "why" } }] } },
    ] as unknown as AguiEvent[];
    expect(sealReasonOf(events, "seal-1")).toBe("why");
    expect(sealReasonOf(events, "seal-2")).toBeUndefined();
  });
});

describe("seal_conversation", () => {
  const conv = { id: "c1", owner: "alice", title: "t", createdAt: 0, lastActivityAt: 0 } as unknown as Conversation;
  const wiring = (sealed: boolean, cards: string[]): ConversationToolsWiring => ({
    get: (id) => (id === "c1" ? conv : undefined),
    currentVisibility: async () => "private",
    requestPrivate: async () => {},
    sealed: async () => (sealed ? { at: 1, reason: "x" } : undefined),
    requestSeal: async (_id, reason) => { cards.push(reason); },
  });

  it("asks the owner with a card", async () => {
    const cards: string[] = [];
    const r = await handleSealConversation(wiring(false, cards), "c1", { reason: "gmail:read-medical" });
    expect(r.isError).toBeFalsy();
    expect(cards).toEqual(["gmail:read-medical"]);
  });

  it("needs a reason, and leaves a sealed tree alone", async () => {
    const cards: string[] = [];
    expect((await handleSealConversation(wiring(false, cards), "c1", {})).isError).toBe(true);
    expect((await handleSealConversation(wiring(true, cards), "c1", { reason: "r" })).isError).toBeFalsy();
    expect(cards).toEqual([]);
  });
});

describe("a sealed tree's history", () => {
  const req = {} as IncomingMessage;
  const check = createAccessCheck({
    readAccess: async () => ({ owner: "alice", visibility: "private", sealed: { at: 1, reason: "x" } }),
    memory: () => undefined,
    trustedService: async () => true,
  });

  it("is shown to its owner", async () => {
    expect(await check("c1", req, { anonymous: false, id: "alice" } as never, { history: true })).toBe("allow");
  });

  it("is never shown to a trusted service, which still reaches the rest", async () => {
    expect(await check("c1", req, undefined, { history: true })).toBe("deny");
    expect(await check("c1", req, undefined)).toBe("allow");
  });
});
