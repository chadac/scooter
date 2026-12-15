/** Needs attention: the user's own conversations waiting on them, longest-waiting first. */

import { beforeEach, describe, expect, it } from "vitest";

import { needsAttention, sessionStore } from "./sessions.js";

const ids = () => needsAttention(sessionStore.get()).map((s) => s.serverId);

beforeEach(() => {
  globalThis.localStorage?.clear?.();
  sessionStore.setCurrentUser({ id: "me", email: "me@example.com" });
  sessionStore.setScope("all");
});

describe("needsAttention", () => {
  it("lists the user's waiting conversations, longest-waiting first", () => {
    sessionStore.mergeFromServer([
      { id: "new", owner: "me", status: "running", awaitingInputAt: 300 },
      { id: "old", owner: "me", status: "suspended", awaitingInputAt: 100 },
      { id: "idle", owner: "me", status: "running", lastReplyAt: 5 },
      { id: "busy", owner: "me", status: "running", runStartedAt: 5 },
    ]);
    expect(ids()).toEqual(["old", "new"]);
  });

  it("leaves out others' conversations, whatever the sidebar's scope", () => {
    sessionStore.mergeFromServer([
      { id: "mine", owner: "me", awaitingInputAt: 1 },
      { id: "theirs", owner: "them", awaitingInputAt: 1 },
    ]);
    expect(ids()).toEqual(["mine"]);
  });

  it("leaves out a failed conversation, which the sidebar marks as failed", () => {
    sessionStore.mergeFromServer([{ id: "dead", owner: "me", status: "failed", awaitingInputAt: 1 }]);
    expect(ids()).toEqual([]);
  });
});
