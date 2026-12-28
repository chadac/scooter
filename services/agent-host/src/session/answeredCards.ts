/** Closes approval cards answered off-pod, so the log keeps one writer. */

import type { AguiEvent } from "../bridge.js";
import type { Notification } from "../notify/types.js";
import { loggedApproval } from "./approvalAnswer.js";

export const APPROVAL_ANSWERED_TOPIC = "broker.approval.answered";

export interface AnsweredCardsDeps {
  /** Settle a live bridge's card; false if it holds none. */
  withdraw(conversationId: string, requestId: string, optionId: string | null): boolean;
  events(conversationId: string): Promise<AguiEvent[]>;
  /** Append to the log and mirror to open streams. */
  append(conversationId: string, event: AguiEvent): Promise<void>;
}

/** The request id and verb each answered-approval notification names. */
export function answeredCards(notes: Notification[]): Array<{ requestId: string; optionId: string | null }> {
  return notes.flatMap((n) => {
    if (n.topic !== APPROVAL_ANSWERED_TOPIC) return [];
    const { requestId, optionId } = n.data;
    if (typeof requestId !== "string" || !requestId) return [];
    return [{ requestId, optionId: typeof optionId === "string" && optionId ? optionId : null }];
  });
}

/** Close each card still open, live or only in the log. */
export async function settleAnsweredCards(deps: AnsweredCardsDeps, conversationId: string, notes: Notification[]): Promise<void> {
  const answered = answeredCards(notes);
  if (!answered.length) return;
  let events: AguiEvent[] | undefined;
  for (const { requestId, optionId } of answered) {
    if (deps.withdraw(conversationId, requestId, optionId)) continue;
    events ??= await deps.events(conversationId);
    if (!loggedApproval(events, requestId)) continue;
    await deps.append(conversationId, { type: "PERMISSION_RESOLVED", toolCallId: requestId, optionId });
  }
}
