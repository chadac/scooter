/**
 * Locking private for good is the owner's call, like going private. The agent asks with a card;
 * the owner's approval makes the root private, if it isn't yet, and locks it so it can never be
 * shared again. Settings cards need it, because what they set up stays in the transcript.
 */

/** The approval-card contrib name of a lock-private request. */
export const LOCK_PRIVATE_CONTRIB = "lock-private";

/** The card's text, in plain words, with the agent's reason. */
export function lockPrivateMessage(reason: string, shared: boolean): string {
  return (
    `The agent asks you to lock this conversation private. ` +
    (shared ? `It becomes private now, so only you can see it, and ` : `Only you can see it, and `) +
    `it stays private forever: it can never be shared, and handoffs from it are private too.\n\n` +
    `The agent's reason: ${reason}`
  );
}

/** What answering a lock-private card needs from the agent-host. */
export interface LockPrivateAnswerDeps {
  /** The tree's owner, visibility and lock. */
  access(conversationId: string): Promise<{ owner?: string; visibility?: string; privateLocked?: boolean } | undefined>;
  /** Make the whole tree private and lock its root. */
  lock(conversationId: string): Promise<void>;
  /** Tell the agent the outcome. */
  tell(conversationId: string, text: string): void;
}

/** Apply the owner's answer, then tell the agent. */
export async function answerLockPrivate(
  deps: LockPrivateAnswerDeps,
  conversationId: string,
  optionId: string,
  approver: { id: string },
): Promise<void> {
  const access = await deps.access(conversationId);
  const owner = access?.owner;
  if (!owner || approver.id !== owner) throw new Error("only the conversation's owner can lock it private");
  if (optionId !== "approve") {
    deps.tell(conversationId, "The owner declined to lock this conversation private, so settings can't be shown here. Don't ask again unless they say to.");
    return;
  }
  if (access.privateLocked) {
    deps.tell(conversationId, "This conversation is already locked private; nothing changed.");
    return;
  }
  await deps.lock(conversationId);
  deps.tell(conversationId, "The owner locked this conversation private for good. It can never be shared again.");
}
