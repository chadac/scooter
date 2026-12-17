import { describe, expect, it } from "vitest";

import type { InboxRequest } from "./approvalInbox.js";
import { matches, shortSpan } from "./ApprovalRow.js";

const req = (over: Partial<InboxRequest>): InboxRequest => ({
  contrib: "permissions", requestId: "r", message: "Read prod logs?", owner: "priya", createdAt: 0,
  expiresAt: null, summary: null, mine: false, canDecide: true, ...over,
});

describe("approvals inbox", () => {
  it("filters by owner, summary and conversation title", () => {
    const r = req({ ownerName: "Priya Patel", summary: "Checkout 502s", conversation: { id: "c", title: "Q4 spend", visibility: "private" } });
    expect(["priya", "502", "q4 SPEND", ""].map((q) => matches(r, q))).toEqual([true, true, true, true]);
    expect(matches(r, "marcus")).toBe(false);
  });

  it("writes spans in the largest whole unit", () => {
    expect([59_000, 12 * 60_000, 3 * 3600_000, 72 * 3600_000].map(shortSpan)).toEqual(["1m", "12m", "3h", "3d"]);
  });
});
