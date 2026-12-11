/**
 * Conversation visibility: who may see and drive a conversation. Mirrors canAccess in
 * services/conversation-router/visibility.go; test/fixtures/visibility-cases.json pins both.
 */

export type Visibility = "shared" | "private";

/** A child's kind: agent-spawned "subagent" or person-driven "session". */
export type ConversationKind = "subagent" | "session";

export const VISIBILITIES: readonly Visibility[] = ["shared", "private"];

export function isVisibility(v: unknown): v is Visibility {
  return v === "shared" || v === "private";
}

/** The access facts for one conversation. */
export interface AccessFacts {
  owner?: string;
  visibility?: Visibility;
  /** Locked private: never shared again. */
  privateLocked?: boolean;
}

/**
 * Whether `caller` may see or act on the conversation. A private conversation admits its owner
 * alone, never an anonymous caller: private rows always have an owner, and a request that lost
 * its identity on a multi-user deployment must not read as "everyone".
 */
export function canAccess(conv: AccessFacts, caller: { anonymous: boolean; id: string } | undefined): boolean {
  if (conv.visibility !== "private") return true;
  return !!caller && !caller.anonymous && !!caller.id && conv.owner === caller.id;
}

/** The CHECK that keeps a locked conversation private. */
const PRIVATE_LOCKED_CONSTRAINT = "conversations_private_locked_is_private";

/** A write that would share a conversation locked private. */
export class PrivateLockedError extends Error {
  constructor() {
    super("this conversation is locked private and can never be shared");
    this.name = "PrivateLockedError";
  }
}

/** Whether `e` or its causes is the lock's CHECK failing. */
export function isPrivateLockedViolation(e: unknown): boolean {
  for (let c: unknown = e; c instanceof Error; c = c.cause) {
    if ((c as { constraint?: unknown }).constraint === PRIVATE_LOCKED_CONSTRAINT) return true;
  }
  return false;
}
