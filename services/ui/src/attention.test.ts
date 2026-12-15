/** Needs attention joins the user's approvals to their waiting conversations. */

import { describe, expect, it } from "vitest";

import type { InboxRequest } from "./approvalInbox.js";
import { attention, attentionCount } from "./attention.js";
import type { Session } from "./sessions.js";

const session = (id: string, awaitingInputAt?: number): Session => ({ id, serverId: id, title: id, awaitingInputAt }) as Session;
const req = (over: Partial<InboxRequest>): InboxRequest => ({
  contrib: "permissions", requestId: "r", message: "Read prod logs?", owner: "me", createdAt: 0,
  expiresAt: null, summary: null, mine: true, canDecide: true, ...over,
});
const conv = (id: string) => ({ id, title: id, visibility: "shared" as const });

describe("attention", () => {
  it("puts an own request under its waiting conversation", () => {
    const s = session("c1", 50);
    const r = req({ requestId: "a", createdAt: 20, conversation: conv("c1") });
    const a = attention([s], [s], [r]);
    expect(a.yours).toEqual([{ key: "c1", session: s, requests: [r], since: 20 }]);
  });

  it("adds a listed conversation whose request the user can answer", () => {
    const known = session("c2");
    const r = req({ requestId: "b", createdAt: 5, conversation: conv("c2") });
    expect(attention([], [known], [r]).yours).toEqual([{ key: "c2", session: known, requests: [r], since: 5 }]);
  });

  it("keeps a request whose conversation isn't listed, without a session", () => {
    const r = req({ requestId: "c", conversation: conv("gone") });
    expect(attention([], [], [r]).yours).toEqual([{ key: "gone", session: undefined, requests: [r], since: 0 }]);
  });

  it("leaves out own requests waiting on another approver, unless the conversation waits", () => {
    const r = req({ canDecide: false, conversation: conv("c3") });
    expect(attention([], [session("c3")], [r]).yours).toEqual([]);
    expect(attention([session("c3", 1)], [], [r]).yours[0]?.requests).toEqual([r]);
  });

  it("lists others' requests apart, oldest first, and orders entries by wait", () => {
    const late = req({ requestId: "x", mine: false, createdAt: 9 });
    const early = req({ requestId: "y", mine: false, createdAt: 1 });
    const a = attention([session("new", 30), session("old", 10)], [], [late, early]);
    expect(a.needsYou).toEqual([early, late]);
    expect(a.yours.map((e) => e.key)).toEqual(["old", "new"]);
  });

  it("counts entries and others' requests the user can answer", () => {
    const a = attention([session("c", 1)], [], [req({ mine: false }), req({ requestId: "z", mine: false, canDecide: false })]);
    expect(attentionCount(a)).toBe(2);
  });
});
