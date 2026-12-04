/**
 * A make-private card: only the owner's approval flips the root, and the agent hears the outcome.
 */

import { describe, it, expect } from "vitest";

import { answerMakePrivate, makePrivateMessage, type MakePrivateAnswerDeps } from "../../src/session/makePrivate.js";

function setup(visibility = "shared", owner: string | null = "alice") {
  const flipped: string[] = [];
  const told: string[] = [];
  const deps: MakePrivateAnswerDeps = {
    access: async () => (owner === null ? undefined : { owner, visibility }),
    makePrivate: async (id) => { flipped.push(id); },
    tell: (_id, text) => { told.push(text); },
  };
  return { deps, flipped, told };
}

describe("answerMakePrivate", () => {
  it("approve by the owner makes it private and tells the agent", async () => {
    const { deps, flipped, told } = setup();
    await answerMakePrivate(deps, "c1", "approve", { id: "alice" });
    expect(flipped).toEqual(["c1"]);
    expect(told[0]).toMatch(/made this conversation private/);
  });

  it("deny leaves it shared and tells the agent not to ask again", async () => {
    const { deps, flipped, told } = setup();
    await answerMakePrivate(deps, "c1", "deny", { id: "alice" });
    expect(flipped).toEqual([]);
    expect(told[0]).toMatch(/declined/);
  });

  it("refuses anyone but the owner, and an unowned conversation", async () => {
    const { deps, flipped } = setup();
    await expect(answerMakePrivate(deps, "c1", "approve", { id: "bob" })).rejects.toThrow(/owner/);
    await expect(answerMakePrivate(setup("shared", null).deps, "c1", "approve", { id: "alice" })).rejects.toThrow(/owner/);
    expect(flipped).toEqual([]);
  });

  it("an already-private conversation is left alone", async () => {
    const { deps, flipped, told } = setup("private");
    await answerMakePrivate(deps, "c1", "approve", { id: "alice" });
    expect(flipped).toEqual([]);
    expect(told[0]).toMatch(/already private/);
  });

  it("the card carries the agent's reason", () => {
    expect(makePrivateMessage("push over ssh")).toMatch(/reason: push over ssh/);
  });
});
