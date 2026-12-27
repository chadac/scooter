/**
 * Going private is the owner's call. The agent asks with a card; the owner's answer flips the
 * root, and with it every subagent, private, which is when the broker starts vending their
 * credentials. The agent only ever asks.
 */

/** The approval-card contrib name of a make-private request. */
export const MAKE_PRIVATE_CONTRIB = "make-private";

/** The card's text, with the agent's reason. */
export function makePrivateMessage(reason: string): string {
  return (
    `The agent asks you to make this conversation private, so it can use your credentials ` +
    `(SSH key, commit identity, forge tokens). Everything already asked here would then run as ` +
    `you, unless someone other than you wrote text here, which keeps it tainted until you clear ` +
    `that too.\n\nThe agent's reason: ${reason}`
  );
}

/** What answering a make-private card needs from the agent-host. */
export interface MakePrivateAnswerDeps {
  /** The tree's owner and visibility; undefined for an unknown conversation. */
  access(conversationId: string): Promise<{ owner?: string; visibility?: string } | undefined>;
  /** Make the root, and every subagent, private. */
  makePrivate(conversationId: string): Promise<void>;
  /** Tell the agent the outcome. */
  tell(conversationId: string, text: string): void;
}

/** Apply the owner's answer, then tell the agent. */
export async function answerMakePrivate(
  deps: MakePrivateAnswerDeps,
  conversationId: string,
  optionId: string,
  approver: { id: string },
): Promise<void> {
  const access = await deps.access(conversationId);
  const owner = access?.owner;
  if (!owner || approver.id !== owner) throw new Error("only the conversation's owner can make it private");
  if (optionId !== "approve") {
    deps.tell(conversationId, "The owner declined to make this conversation private, so it stays shared and acts as nobody. Don't ask again unless they say to.");
    return;
  }
  if (access.visibility === "private") {
    deps.tell(conversationId, "This conversation is already private; nothing changed.");
    return;
  }
  await deps.makePrivate(conversationId);
  deps.tell(
    conversationId,
    "The owner made this conversation private. Within about 10 seconds the workspace acts as them " +
      "(SSH key, commit identity, forge tokens) unless someone other than the owner wrote text here; " +
      "conversation_status says which.",
  );
}
