/**
 * A lock-private card: only the owner's approval locks the root, and the agent hears the outcome.
 */

import { describe, it, expect } from "vitest";

import { answerLockPrivate, lockPrivateMessage, type LockPrivateAnswerDeps } from "../../src/session/lockPrivate.js";

function setup(access: { owner?: string; visibility?: string; privateLocked?: boolean } | null = { owner: "alice", visibility: "private" }) {
  const locked: string[] = [];
  const told: string[] = [];
  const deps: LockPrivateAnswerDeps = {
    access: async () => access ?? undefined,
    lock: async (id) => { locked.push(id); },
    tell: (_id, text) => { told.push(text); },
  };
  return { deps, locked, told };
}

describe("answerLockPrivate", () => {
  it("approve by the owner locks it and tells the agent", async () => {
    const { deps, locked, told } = setup();
    await answerLockPrivate(deps, "c1", "approve", { id: "alice" });
    expect(locked).toEqual(["c1"]);
    expect(told[0]).toMatch(/locked this conversation private/);
  });

  it("a shared conversation is locked too, since locking makes it private", async () => {
    const { deps, locked } = setup({ owner: "alice", visibility: "shared" });
    await answerLockPrivate(deps, "c1", "approve", { id: "alice" });
    expect(locked).toEqual(["c1"]);
  });

  it("deny leaves it unlocked and tells the agent not to ask again", async () => {
    const { deps, locked, told } = setup();
    await answerLockPrivate(deps, "c1", "deny", { id: "alice" });
    expect(locked).toEqual([]);
    expect(told[0]).toMatch(/declined/);
  });

  it("refuses anyone but the owner, and an unknown conversation", async () => {
    const { deps, locked } = setup();
    await expect(answerLockPrivate(deps, "c1", "approve", { id: "bob" })).rejects.toThrow(/owner/);
    await expect(answerLockPrivate(setup(null).deps, "c1", "approve", { id: "alice" })).rejects.toThrow(/owner/);
    expect(locked).toEqual([]);
  });

  it("an already-locked conversation is left alone", async () => {
    const { deps, locked, told } = setup({ owner: "alice", visibility: "private", privateLocked: true });
    await answerLockPrivate(deps, "c1", "approve", { id: "alice" });
    expect(locked).toEqual([]);
    expect(told[0]).toMatch(/already locked/);
  });

  it("the card says it is permanent, and whether it goes private now", () => {
    expect(lockPrivateMessage("show settings", true)).toMatch(/becomes private now[\s\S]*never be shared[\s\S]*reason: show settings/);
    expect(lockPrivateMessage("show settings", false)).not.toMatch(/becomes private now/);
  });
});
