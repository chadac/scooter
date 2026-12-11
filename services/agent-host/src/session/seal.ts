/**
 * Sealing makes a tree forever-private: it can never be shared again, and nothing the platform
 * runs copies its history out. The agent asks with a card; only the owner's answer seals.
 */

import type { AguiEvent } from "../bridge.js";

/** The approval-card contrib name of a seal request. */
export const SEAL_CONTRIB = "seal";

/** The reason on the seal card `id` raised, from the log; undefined when it isn't there. */
export function sealReasonOf(events: AguiEvent[], id: string): string | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.type !== "RUN_FINISHED" || e.outcome?.type !== "interrupt") continue;
    const raised = e.outcome.interrupts.find((x) => x.id === id);
    if (!raised) continue;
    const reason = raised.metadata?.reason;
    return typeof reason === "string" ? reason : undefined;
  }
  return undefined;
}

/** The card's text, with the agent's reason. */
export function sealMessage(reason: string): string {
  return (
    `The agent asks you to seal this conversation. A sealed conversation is private for good: ` +
    `it can never be made shared again, and its history is never copied into another ` +
    `conversation (handoff, search, personalization). This cannot be undone.\n\nThe agent's reason: ${reason}`
  );
}

/** What answering a seal card needs from the agent-host. */
export interface SealAnswerDeps {
  /** The tree's owner and whether it is sealed; undefined for an unknown conversation. */
  access(conversationId: string): Promise<{ owner?: string; sealed?: unknown } | undefined>;
  /** Make the tree private and seal its root. */
  seal(conversationId: string, reason: string): Promise<void>;
  /** Tell the agent the outcome. */
  tell(conversationId: string, text: string): void;
}

/** Apply the owner's answer, then tell the agent. */
export async function answerSeal(
  deps: SealAnswerDeps,
  conversationId: string,
  optionId: string,
  approver: { id: string },
  reason: string,
): Promise<void> {
  const access = await deps.access(conversationId);
  const owner = access?.owner;
  if (!owner || approver.id !== owner) throw new Error("only the conversation's owner can seal it");
  if (optionId !== "approve") {
    deps.tell(conversationId, "The owner declined to seal this conversation. Don't ask again unless they say to.");
    return;
  }
  if (access.sealed) {
    deps.tell(conversationId, "This conversation is already sealed; nothing changed.");
    return;
  }
  await deps.seal(conversationId, reason);
  deps.tell(
    conversationId,
    "The owner sealed this conversation: it is private for good. Within about 10 seconds the broker " +
      "allows what needs a sealed conversation, if nobody but the owner wrote here; conversation_status says which.",
  );
}
