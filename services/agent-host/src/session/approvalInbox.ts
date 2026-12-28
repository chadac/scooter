/**
 * The Needs attention page: every pending request one person owns or may decide, across
 * conversations, private ones included. Each approval contrib's broker half lists its
 * own (`inboxPath`); this merges them and adds the conversation's title and origin.
 * A private conversation contributes only its title and the agent's task summary, never
 * its transcript.
 */

import type { ApproverIdentity } from "../bridge.js";
import type { BusEvent } from "../notify/types.js";
import { APPROVAL_ANSWERED_TOPIC } from "./answeredCards.js";
import type { Visibility } from "./visibility.js";

/** One contrib's broker route for the inbox; contribs without one are left out. */
export interface InboxContrib {
  inboxPath?: string | null;
}

/** A request as the broker lists it (scooter_broker_lib.approvals `inbox`). */
interface BrokerEntry {
  request_id: string;
  message: string;
  kind?: string;
  data?: Record<string, unknown>;
  options?: Array<{ optionId: string; name: string; kind: string }>;
  conversation_id: string;
  owner: string;
  created_at: number;
  expires_at: number | null;
  summary: string | null;
  mine: boolean;
  can_decide: boolean;
}

export interface InboxConversation {
  id: string;
  title: string;
  visibility: Visibility;
  origin?: string;
}

export interface InboxEntry {
  contrib: string;
  requestId: string;
  message: string;
  kind?: string;
  data?: Record<string, unknown>;
  options?: Array<{ optionId: string; name: string; kind: string }>;
  owner: string;
  /** The owner's learned name and email, when known. */
  ownerName?: string;
  ownerEmail?: string;
  createdAt: number;
  expiresAt: number | null;
  summary: string | null;
  /** The approver owns the conversation. */
  mine: boolean;
  /** The approver may press every option; when false the row is read-only. */
  canDecide: boolean;
  /** Undefined when the conversation is gone; the request still lists. */
  conversation?: InboxConversation;
}

export interface InboxDeps {
  contribs: Record<string, InboxContrib>;
  /** POST `path` on the broker as `approver`; null when there is no broker. */
  fetch(path: string, approver: ApproverIdentity): Promise<unknown | null>;
  /** The conversation a broker key names; undefined when unknown. */
  conversation(key: string): Promise<InboxConversation | undefined>;
  /** A user's learned name and email; absent leaves rows with the bare id. */
  person?(id: string): Promise<{ name?: string; email?: string } | undefined>;
  warn(msg: string, fields: Record<string, unknown>): void;
}

export interface Inbox {
  requests: InboxEntry[];
  /** Contribs whose list could not be read, so the page can say it may be incomplete. */
  unavailable: string[];
}

/** Every contrib's list for `approver`, oldest first; one failing contrib leaves the rest. */
export async function readInbox(deps: InboxDeps, approver: ApproverIdentity, only?: string): Promise<Inbox> {
  const unavailable: string[] = [];
  const lists = await Promise.all(
    Object.entries(deps.contribs)
      .filter(([name, c]) => c.inboxPath && (only === undefined || name === only))
      .map(async ([contrib, c]) => {
        try {
          const body = (await deps.fetch(c.inboxPath!, approver)) as { requests?: unknown } | null;
          const rows = Array.isArray(body?.requests) ? (body.requests as BrokerEntry[]) : [];
          return rows.map((r) => ({ contrib, r }));
        } catch (err) {
          deps.warn("approval inbox fetch failed", { contrib, error: err instanceof Error ? err.message : String(err) });
          unavailable.push(contrib);
          return [];
        }
      }),
  );
  const rows = lists.flat();
  const keys = [...new Set(rows.map(({ r }) => r.conversation_id))];
  const convs = new Map(
    await Promise.all(keys.map(async (k) => [k, await deps.conversation(k).catch(() => undefined)] as const)),
  );
  const owners = [...new Set(rows.map(({ r }) => r.owner))];
  const people = new Map(
    await Promise.all(owners.map(async (o) => [o, await deps.person?.(o).catch(() => undefined)] as const)),
  );
  const requests = rows.map(({ contrib, r }): InboxEntry => {
    const who = people.get(r.owner);
    return {
      contrib,
      requestId: r.request_id,
      message: r.message,
      ...(r.kind ? { kind: r.kind, data: r.data ?? {} } : {}),
      ...(r.options ? { options: r.options } : {}),
      owner: r.owner,
      ...(who?.name ? { ownerName: who.name } : {}),
      ...(who?.email ? { ownerEmail: who.email } : {}),
      createdAt: r.created_at,
      expiresAt: r.expires_at ?? null,
      summary: r.summary ?? null,
      mine: r.mine === true,
      canDecide: r.can_decide === true,
      conversation: convs.get(r.conversation_id),
    };
  });
  requests.sort((a, b) => a.createdAt - b.createdAt);
  return { requests, unavailable };
}

/** The request `approver` may decide, or why not; the browser names it, so look it up again. */
export async function decidable(
  deps: InboxDeps,
  approver: ApproverIdentity,
  contrib: string,
  requestId: string,
): Promise<{ entry: InboxEntry } | { status: 403 | 404; error: string }> {
  if (!deps.contribs[contrib]?.inboxPath) return { status: 404, error: `no approvals inbox for '${contrib}'` };
  const { requests, unavailable } = await readInbox(deps, approver, contrib);
  if (unavailable.length) return { status: 404, error: `the ${contrib} broker could not be reached; try again` };
  const entry = requests.find((r) => r.requestId === requestId);
  if (!entry) return { status: 404, error: "this request is no longer pending" };
  // Deny is gated here too: anyone could otherwise deny a request they can't see.
  if (!entry.canDecide) return { status: 403, error: "you may not decide this request" };
  if (!entry.conversation) return { status: 404, error: "the request's conversation no longer exists" };
  return { entry };
}

/** A broker verb's raw reply. */
export interface RelayReply {
  status: number;
  body: string;
}

export interface AnswerDeps extends InboxDeps {
  /** POST the verb to the contrib's broker half as `approver`. */
  relay(
    contrib: string,
    requestId: string,
    optionId: string,
    approver: ApproverIdentity,
    result?: Record<string, unknown>,
  ): Promise<RelayReply>;
  /** Queue the answer for the conversation's owning host. */
  publish(event: BusEvent): Promise<boolean>;
}

export type AnswerOutcome = { ok: true } | { ok: false; status: 400 | 403 | 404 | 409 | 502; error: string };

/** Relay the verb, then queue it; any replica may run this. */
export async function answerFromInbox(
  deps: AnswerDeps,
  approver: ApproverIdentity,
  contrib: string,
  requestId: string,
  optionId: string,
  result?: Record<string, unknown>,
): Promise<AnswerOutcome> {
  const found = await decidable(deps, approver, contrib, requestId);
  if (!("entry" in found)) return { ok: false, ...found };
  const options = found.entry.options?.map((o) => o.optionId) ?? ["approve", "deny"];
  if (!options.includes(optionId)) return { ok: false, status: 400, error: `'${optionId}' is not an option of this request` };
  const reply = await deps.relay(contrib, requestId, optionId, approver, result);
  // 409: already decided or replaced.
  if (reply.status === 409) return { ok: false, status: 409, error: "this request is no longer pending" };
  if (reply.status >= 300) {
    deps.warn("broker refused an approval answer", {
      contrib,
      request_id: requestId,
      status: reply.status,
      body: reply.body.slice(0, 500),
    });
    return { ok: false, status: 502, error: `the ${contrib} broker did not record it (${brokerError(reply.body)}); please try again` };
  }
  const conversationId = found.entry.conversation!.id;
  const message = agentMessage(reply.body) ?? `Your ${contrib} request was answered "${optionId}".`;
  const [title, ...rest] = message.trim().split("\n");
  await deps.publish({
    topic: APPROVAL_ANSWERED_TOPIC,
    source: "broker",
    resource: `broker:${conversationId}`,
    conversationId,
    linked: [conversationId],
    title,
    body: rest.join("\n").trim(),
    data: { contrib, requestId, optionId },
    dedupeKey: `approval-answered:${contrib}:${requestId}`,
  });
  return { ok: true };
}

/** The contrib-rendered `agent_message` in a verb's reply. */
function agentMessage(body: string): string | undefined {
  try {
    const msg = (JSON.parse(body) as { agent_message?: unknown } | null)?.agent_message;
    return typeof msg === "string" && msg.trim() ? msg : undefined;
  } catch {
    return undefined;
  }
}

/** `errors` under `detail` is how scooter_broker_lib raises RequestError. */
function brokerError(body: string): string {
  try {
    const j = JSON.parse(body) as { detail?: { errors?: unknown }; errors?: unknown } | null;
    const errs = j?.detail?.errors ?? j?.errors;
    if (Array.isArray(errs) && errs.length) return errs.map(String).join("; ");
  } catch {
    /* not JSON */
  }
  return body.slice(0, 300) || "no detail";
}
