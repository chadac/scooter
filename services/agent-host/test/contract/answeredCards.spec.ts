/** Answered-approval notifications close their cards on the owning pod. */

import { describe, it, expect, vi } from "vitest";

import { answeredCards, settleAnsweredCards, type AnsweredCardsDeps } from "../../src/session/answeredCards.js";
import type { AguiEvent } from "../../src/bridge.js";
import type { Notification } from "../../src/notify/types.js";

const note = (topic: string, data: Record<string, unknown>): Notification =>
  ({ id: 1, conversationId: "c", topic, source: "broker", resource: "broker:c", title: "t", body: "", data, delivery: "wake", createdAt: 1 }) as Notification;

const card = (id: string): AguiEvent =>
  ({
    type: "RUN_FINISHED",
    threadId: "c",
    runId: `ext-${id}`,
    outcome: { type: "interrupt", interrupts: [{ id, reason: "confirmation", message: "ok?", metadata: { contrib: "k8s", requestId: id } }] },
  }) as AguiEvent;

const deps = (events: AguiEvent[], live = false) => {
  const appended: AguiEvent[] = [];
  const d: AnsweredCardsDeps = {
    withdraw: vi.fn(() => live),
    events: async () => events,
    append: async (_id, e) => void appended.push(e),
  };
  return { d, appended };
};

describe("answeredCards", () => {
  it("reads the request and verb an answered-approval notification names", () => {
    expect(answeredCards([note("broker.approval.answered", { requestId: "r1", optionId: "approve" })])).toEqual([
      { requestId: "r1", optionId: "approve" },
    ]);
  });

  it("ignores other topics and notifications without a request id", () => {
    expect(answeredCards([note("github.push", { requestId: "r1" }), note("broker.approval.answered", {})])).toEqual([]);
  });
});

describe("settleAnsweredCards", () => {
  it("settles a card a live bridge holds, writing nothing itself", async () => {
    const { d, appended } = deps([card("r1")], true);
    await settleAnsweredCards(d, "c", [note("broker.approval.answered", { requestId: "r1", optionId: "deny" })]);
    expect(d.withdraw).toHaveBeenCalledWith("c", "r1", "deny");
    expect(appended).toEqual([]);
  });

  it("closes a card only the log still shows open", async () => {
    const { d, appended } = deps([card("r1")]);
    await settleAnsweredCards(d, "c", [note("broker.approval.answered", { requestId: "r1", optionId: "approve" })]);
    expect(appended).toEqual([{ type: "PERMISSION_RESOLVED", toolCallId: "r1", optionId: "approve" }]);
  });

  it("leaves a card already closed alone", async () => {
    const closed: AguiEvent = { type: "PERMISSION_RESOLVED", toolCallId: "r1", optionId: "approve" };
    const { d, appended } = deps([card("r1"), closed]);
    await settleAnsweredCards(d, "c", [note("broker.approval.answered", { requestId: "r1", optionId: "approve" })]);
    expect(appended).toEqual([]);
  });
});
