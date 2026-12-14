/**
 * Outside messages waiting for a private conversation's owner; see schema.sql.
 *
 * Outside text never reaches a private conversation's agent unannounced: it waits here, and
 * a card asks the owner to deliver it vouched, deliver it untrusted (it taints), or drop it.
 */

import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { agent_host } from "@scooter/schema";

import type { AguiEvent } from "../bridge.js";
import { createPgPool } from "../db/pgPool.js";
import type { Author, AuthorStore } from "./authorStore.js";

const { heldMessages, userPrivacySettings } = agent_host;

/** The approval-card contrib name of a held message. */
export const HELD_CONTRIB = "held-message";

/** What private conversations do with bot and app messages. */
export type AutomatedPolicy = "trust" | "hold" | "untrusted" | "drop";
export const AUTOMATED_POLICIES: readonly AutomatedPolicy[] = ["trust", "hold", "untrusted", "drop"];
export const DEFAULT_AUTOMATED_POLICY: AutomatedPolicy = "trust";

export function parseAutomatedPolicy(v: unknown): AutomatedPolicy | undefined {
  return AUTOMATED_POLICIES.find((p) => p === v);
}

/** What happens to one inbound message. */
export type InboundAction = "deliver" | "hold" | "vouch" | "drop";

/** Only text that would taint a private conversation is held. */
export function inboundAction(p: {
  visibility: string | undefined;
  /** Its author would taint the conversation. */
  tainting: boolean;
  automated: boolean;
  policy: AutomatedPolicy;
}): InboundAction {
  if (p.visibility !== "private" || !p.tainting) return "deliver";
  if (!p.automated) return "hold";
  switch (p.policy) {
    case "trust":
      return "vouch";
    case "hold":
      return "hold";
    case "untrusted":
      return "deliver";
    case "drop":
      return "drop";
  }
}

export interface HeldAttachments {
  images?: Array<{ assetId: string; mimeType: string }>;
  files?: Array<{ name: string; data: string; mimeType: string }>;
}

export type HeldState = "held" | "approved" | "untrusted" | "dropped" | "delivered";

export interface HeldMessage {
  id: string;
  conversationId: string;
  createdAt: number;
  text: string;
  attachments: HeldAttachments;
  source?: string;
  provider?: string;
  author: Author;
  senderLevel?: number;
  state: HeldState;
  decidedBy?: string;
}

/** The answers a card can give. */
export type HeldAnswer = "approved" | "untrusted" | "dropped";

export interface HeldMessageStore {
  add(m: Omit<HeldMessage, "state" | "decidedBy">): Promise<void>;
  get(id: string): Promise<HeldMessage | undefined>;
  /** Held or answered but not yet delivered, oldest first. */
  pending(conversationId: string): Promise<HeldMessage[]>;
  /** Answers a held message; false when it was already answered. */
  decide(id: string, answer: HeldAnswer, by: string, at: number): Promise<boolean>;
  /** Marks an answered message delivered; false if already claimed. */
  claim(id: string): Promise<boolean>;
  /** Undoes a claim whose delivery failed. */
  unclaim(id: string, state: "approved" | "untrusted"): Promise<void>;
}

/** Users' automated-sender policies; none means the deployment's default. */
export interface PrivacySettingsStore {
  get(owner: string): Promise<AutomatedPolicy | undefined>;
  set(owner: string, policy: AutomatedPolicy | null): Promise<void>;
}

type Row = typeof heldMessages.$inferSelect;

const authorOf = (kind: string, author: string): Author =>
  kind === "identity" ? { kind: "identity", id: author } : kind === "user" ? { kind: "user", id: author } : { kind: "unknown" };

function fromRow(r: Row): HeldMessage {
  return {
    id: r.id,
    conversationId: r.conversationId,
    createdAt: r.createdAt,
    text: r.text,
    attachments: (r.attachments ?? {}) as HeldAttachments,
    ...(r.source ? { source: r.source } : {}),
    ...(r.provider ? { provider: r.provider } : {}),
    author: authorOf(r.authorKind, r.author),
    ...(r.senderLevel !== null ? { senderLevel: r.senderLevel } : {}),
    state: r.state as HeldState,
    ...(r.decidedBy ? { decidedBy: r.decidedBy } : {}),
  };
}

export function createPgHeldMessageStore(config: { dsn?: string; db?: NodePgDatabase }): HeldMessageStore {
  const ownPool = config.db ? undefined : createPgPool("heldMessages", { connectionString: config.dsn!, max: 2 });
  const db: NodePgDatabase = config.db ?? drizzle(ownPool!);
  return {
    async add(m) {
      await db.insert(heldMessages).values({
        id: m.id,
        conversationId: m.conversationId,
        createdAt: m.createdAt,
        text: m.text,
        attachments: m.attachments,
        source: m.source ?? null,
        provider: m.provider ?? null,
        authorKind: m.author.kind,
        author: m.author.kind === "unknown" ? "" : m.author.id,
        senderLevel: m.senderLevel ?? null,
        state: "held",
      });
    },
    async get(id) {
      const rows = await db.select().from(heldMessages).where(eq(heldMessages.id, id));
      return rows[0] && fromRow(rows[0]);
    },
    async pending(conversationId) {
      const rows = await db
        .select()
        .from(heldMessages)
        .where(and(eq(heldMessages.conversationId, conversationId), inArray(heldMessages.state, ["held", "approved", "untrusted"])))
        .orderBy(asc(heldMessages.createdAt), asc(heldMessages.id));
      return rows.map(fromRow);
    },
    async decide(id, answer, by, at) {
      const res = await db
        .update(heldMessages)
        .set({ state: answer, decidedBy: by, decidedAt: at })
        .where(and(eq(heldMessages.id, id), eq(heldMessages.state, "held")));
      return (res.rowCount ?? 0) > 0;
    },
    async claim(id) {
      const res = await db
        .update(heldMessages)
        .set({ state: "delivered" })
        .where(and(eq(heldMessages.id, id), inArray(heldMessages.state, ["approved", "untrusted"])));
      return (res.rowCount ?? 0) > 0;
    },
    async unclaim(id, state) {
      await db.update(heldMessages).set({ state }).where(and(eq(heldMessages.id, id), eq(heldMessages.state, "delivered")));
    },
  };
}

/** In-memory, for tests and database-less runs. */
export function createMemoryHeldMessageStore(): HeldMessageStore & { rows: Map<string, HeldMessage> } {
  const rows = new Map<string, HeldMessage>();
  return {
    rows,
    async add(m) {
      rows.set(m.id, { ...m, state: "held" });
    },
    async get(id) {
      const m = rows.get(id);
      return m && { ...m };
    },
    async pending(conversationId) {
      return [...rows.values()]
        .filter((m) => m.conversationId === conversationId && (m.state === "held" || m.state === "approved" || m.state === "untrusted"))
        .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
        .map((m) => ({ ...m }));
    },
    async decide(id, answer, by) {
      const m = rows.get(id);
      if (!m || m.state !== "held") return false;
      m.state = answer;
      m.decidedBy = by;
      return true;
    },
    async claim(id) {
      const m = rows.get(id);
      if (!m || (m.state !== "approved" && m.state !== "untrusted")) return false;
      m.state = "delivered";
      return true;
    },
    async unclaim(id, state) {
      const m = rows.get(id);
      if (m?.state === "delivered") m.state = state;
    },
  };
}

export function createPgPrivacySettingsStore(config: { dsn?: string; db?: NodePgDatabase; now?: () => number }): PrivacySettingsStore {
  const ownPool = config.db ? undefined : createPgPool("privacySettings", { connectionString: config.dsn!, max: 2 });
  const db: NodePgDatabase = config.db ?? drizzle(ownPool!);
  const now = config.now ?? (() => Date.now());
  return {
    async get(owner) {
      const rows = await db
        .select({ policy: userPrivacySettings.automatedSenders })
        .from(userPrivacySettings)
        .where(eq(userPrivacySettings.owner, owner));
      return parseAutomatedPolicy(rows[0]?.policy);
    },
    async set(owner, policy) {
      if (policy === null) {
        await db.delete(userPrivacySettings).where(eq(userPrivacySettings.owner, owner));
        return;
      }
      await db
        .insert(userPrivacySettings)
        .values({ owner, automatedSenders: policy, updatedAt: now() })
        .onConflictDoUpdate({
          target: userPrivacySettings.owner,
          set: { automatedSenders: sql`excluded.automated_senders`, updatedAt: sql`excluded.updated_at` },
        });
    },
  };
}

/** In-memory, for tests. */
export function createMemoryPrivacySettingsStore(): PrivacySettingsStore {
  const rows = new Map<string, AutomatedPolicy>();
  return {
    async get(owner) {
      return rows.get(owner);
    },
    async set(owner, policy) {
      if (policy === null) rows.delete(owner);
      else rows.set(owner, policy);
    },
  };
}

/** The longest message text a card quotes. */
const CARD_TEXT_MAX = 4000;

/** The card's text: who wrote, from where, and what. */
export function heldCardMessage(p: { sender: string; source?: string; text: string; automated?: boolean }): string {
  const text = p.text.length > CARD_TEXT_MAX ? `${p.text.slice(0, CARD_TEXT_MAX)}…` : p.text;
  const from = p.source ? ` via ${p.source}` : "";
  const quoted = text.split("\n").map((l) => `> ${l}`).join("\n");
  return (
    `${p.sender}${p.automated ? " (automated)" : ""} sent this private conversation a message${from}. ` +
    `The agent hasn't seen it. **Deliver** vouches for it, so the conversation keeps acting as you; ` +
    `**Deliver as untrusted** lets it in but stops your credentials, as other people's text does.\n\n${quoted}`
  );
}

export const HELD_OPTIONS = [
  { optionId: "deliver", name: "Deliver", kind: "allow_once" },
  { optionId: "untrusted", name: "Deliver as untrusted", kind: "allow_once" },
  { optionId: "drop", name: "Drop", kind: "reject_once" },
] as const;

const ANSWERS: Record<string, HeldAnswer> = { deliver: "approved", untrusted: "untrusted", drop: "dropped" };

/** The held message's card, appended straight to the log. */
export function heldCardEvent(conversationId: string, heldId: string, message: string, at: number): AguiEvent {
  return {
    type: "RUN_FINISHED",
    threadId: conversationId,
    runId: `ext-${heldId}`,
    ts: at,
    outcome: {
      type: "interrupt",
      interrupts: [
        {
          id: heldId,
          reason: "confirmation",
          message,
          metadata: { contrib: HELD_CONTRIB, requestId: heldId, options: HELD_OPTIONS.map((o) => ({ ...o })) },
        },
      ],
    },
  } as AguiEvent;
}

export interface HeldDeps {
  /** The tree root's owner; undefined for an unknown conversation. */
  owner(conversationId: string): Promise<string | undefined>;
  held: HeldMessageStore;
  authors: Pick<AuthorStore, "record" | "vouch">;
  /** Queue the message for the agent; resolves once queued. */
  deliver(m: HeldMessage): Promise<void>;
  now?(): number;
}

/** Applies the owner's answer, then delivers whatever is next. */
export async function answerHeld(
  deps: HeldDeps,
  conversationId: string,
  requestId: string,
  optionId: string,
  approver: { id: string },
): Promise<void> {
  const owner = await deps.owner(conversationId);
  if (!owner || approver.id !== owner) throw new Error("only the conversation's owner can let a held message in");
  const answer = ANSWERS[optionId];
  if (!answer) throw new Error(`unknown answer ${optionId} for held message ${requestId}`);
  const m = await deps.held.get(requestId);
  if (!m || m.conversationId !== conversationId) throw new Error(`held message ${requestId} is not in this conversation`);
  await deps.held.decide(requestId, answer, owner, (deps.now ?? Date.now)());
  await drainHeld(deps, conversationId);
}

/** Delivers answered messages in order, stopping at one still held. */
export async function drainHeld(deps: HeldDeps, conversationId: string): Promise<void> {
  for (const m of await deps.held.pending(conversationId)) {
    if (m.state === "held") return;
    if (m.state !== "approved" && m.state !== "untrusted") continue;
    if (!(await deps.held.claim(m.id))) continue;
    try {
      if (m.state === "approved") {
        await deps.authors.vouch(m.conversationId, m.author, { user: m.decidedBy ?? "", via: "held", reason: m.id });
      } else {
        // Recorded first: unrecorded text would leave the tree untainted.
        await deps.authors.record(m.conversationId, m.author);
      }
      await deps.deliver(m);
    } catch (e) {
      await deps.held.unclaim(m.id, m.state);
      throw e;
    }
  }
}
