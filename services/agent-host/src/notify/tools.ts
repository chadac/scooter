/**
 * The agent's subscription tools: list_subscriptions, subscribe, unsubscribe,
 * list_notifications and the blocking wait_for_notification. Only the wait blocks.
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import type { NotificationBus } from "./bus.js";
import { formatDuration, parseDuration } from "./duration.js";
import { sameKey } from "./memoryStore.js";
import { renderBatch } from "./render.js";
import type { TopicRegistry } from "./topics.js";
import type { Delivery, Notification, Subscription, SubscriptionInput } from "./types.js";

export interface NotifyToolsWiring {
  bus: NotificationBus;
  topics: TopicRegistry;
  now?: () => number;
}

interface ToolResult {
  [key: string]: unknown;
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

const ok = (text: string): ToolResult => ({ content: [{ type: "text", text }] });
const err = (text: string): ToolResult => ({ isError: true, content: [{ type: "text", text }] });

export const SUBSCRIPTION_TTL_MS = 7 * 86_400_000;
export const WAKE_MAX_MS = 24 * 3_600_000;
export const WAIT_DEFAULT_MS = 5 * 60_000;
export const WAIT_MAX_MS = 30 * 60_000;

function describeSub(s: Subscription, now: number): string {
  const parts = [`${s.id}: ${s.topic}${s.resource ? ` on ${s.resource}` : ""}`];
  if (Object.keys(s.filter).length) parts.push(`filter ${JSON.stringify(s.filter)}`);
  parts.push(s.delivery === "off" ? "muted" : s.delivery);
  if (s.once) parts.push("once");
  if (s.createdBy === "implicit") parts.push("implicit");
  if (s.expiresAt !== undefined) parts.push(`expires in ${formatDuration(Math.max(0, s.expiresAt - now))}`);
  if (s.deadlineAt !== undefined) parts.push(`deadline in ${formatDuration(Math.max(0, s.deadlineAt - now))}`);
  return parts.join(", ");
}

function noteLine(n: Notification): string {
  const when = new Date(n.createdAt).toISOString();
  return `#${n.id} [${n.topic}] ${n.title} (${when}${n.seenAt === undefined && n.deliveredAt === undefined ? ", unread" : ""})\n${n.body}`;
}

export async function handleListSubscriptions(w: NotifyToolsWiring, conversationId: string): Promise<ToolResult> {
  const now = (w.now ?? Date.now)();
  const subs = await w.bus.store.listSubscriptions(conversationId, now);
  const unread = await w.bus.store.countUnread(conversationId);
  const topics = w.topics
    .list()
    .map((t) => {
      const filters = t.filters?.length ? `; filters: ${t.filters.join(", ")}` : "";
      return `- ${t.topic} (resource: ${t.resources.map((r) => `${r}…`).join(" | ")}${filters}): ${t.description}`;
    })
    .join("\n");
  const mine = subs.length ? subs.map((s) => `- ${describeSub(s, now)}`).join("\n") : "(none)";
  return ok(`Topics you can subscribe to:\n${topics}\n\nThis conversation's subscriptions:\n${mine}\n\nUnread notifications: ${unread}`);
}

export interface SubscribeArgs {
  topic?: string;
  resource?: string;
  filter?: Record<string, string>;
  delivery?: Delivery;
  once?: boolean;
  expires_in?: string;
  timeout?: string;
}

export async function handleSubscribe(w: NotifyToolsWiring, conversationId: string, args: SubscribeArgs): Promise<ToolResult> {
  const now = (w.now ?? Date.now)();
  const store = w.bus.store;
  let timeoutMs: number | undefined;
  if (args.timeout !== undefined) {
    timeoutMs = parseDuration(args.timeout);
    if (timeoutMs === undefined) return err(`subscribe: timeout "${args.timeout}" is not a duration like "30m" or "2h".`);
    if (timeoutMs > WAKE_MAX_MS) return err(`subscribe: timeout is at most ${formatDuration(WAKE_MAX_MS)}.`);
  }
  let expiresMs: number | undefined;
  if (args.expires_in !== undefined) {
    expiresMs = parseDuration(args.expires_in);
    if (expiresMs === undefined) return err(`subscribe: expires_in "${args.expires_in}" is not a duration like "7d".`);
  }

  // A bare timeout is a plain timer.
  if (!args.topic) {
    if (timeoutMs === undefined) return err("subscribe: give a topic, a timeout, or both. list_subscriptions shows the topics.");
    const sub = await store.upsertSubscription(
      {
        conversationId,
        topic: "timer.fired",
        resource: `timer:${now}`,
        kind: "linked",
        filter: {},
        delivery: "wake",
        once: true,
        createdBy: "agent",
      },
      now,
    );
    await store.setDeadline(conversationId, sub.id, now + timeoutMs);
    return ok(
      `Timer set (${sub.id}): you'll be woken in ${formatDuration(timeoutMs)}. End your turn now; ` +
        `user messages can arrive meanwhile. Don't poll or sleep.`,
    );
  }

  const specs = w.topics.matching(args.topic);
  if (!specs.length) return err(`subscribe: no topic matches "${args.topic}". list_subscriptions shows the topics.`);
  const resource = args.resource ?? "";
  let kind: Subscription["kind"] = "linked";
  if (resource) {
    const spec = specs.find((t) => t.resources.some((r) => resource.startsWith(r)));
    if (!spec) {
      const kinds = [...new Set(specs.flatMap((t) => t.resources))].join(", ");
      return err(`subscribe: ${args.topic} doesn't accept resource "${resource}"; it takes ${kinds}.`);
    }
    if (spec.scopes?.some((s) => resource.startsWith(s))) kind = "scope";
  }
  const filter = args.filter ?? {};
  for (const key of Object.keys(filter)) {
    if (!specs.some((t) => t.filters?.includes(key))) {
      return err(`subscribe: ${args.topic} can't filter on "${key}". list_subscriptions shows each topic's filters.`);
    }
  }

  // Re-subscribing updates the existing subscription, implicit ones included.
  const key = { conversationId, topic: args.topic, resource, filter };
  const existing = (await store.listSubscriptions(conversationId, now)).find((s) => sameKey(s, key));
  const input: SubscriptionInput = existing
    ? {
        ...existing,
        delivery: args.delivery ?? (existing.delivery === "off" ? "wake" : existing.delivery),
        once: args.once ?? existing.once,
        expiresAt: expiresMs !== undefined ? now + expiresMs : existing.expiresAt,
      }
    : {
        ...key,
        kind,
        delivery: args.delivery ?? "wake",
        once: args.once ?? false,
        createdBy: "agent",
        expiresAt: now + (expiresMs ?? SUBSCRIPTION_TTL_MS),
      };
  const sub = await store.upsertSubscription(input, now);

  const ready = await store.takeUndelivered(conversationId, now, { subscriptionIds: [sub.id] });
  const verb = existing ? "Updated" : "Subscribed";
  const head = `${verb} (${describeSub(sub, now)}).`;
  if (ready.length) {
    return ok(`${head}\nAlready arrived:\n\n${renderBatch(ready)}`);
  }
  if (timeoutMs === undefined) return ok(head);
  await store.setDeadline(conversationId, sub.id, now + timeoutMs);
  return ok(
    `${head} Waiting up to ${formatDuration(timeoutMs)}. End your turn now: you'll be woken when it fires ` +
      `or when the wait times out, and user messages can arrive meanwhile. Don't poll or sleep.`,
  );
}

export async function handleUnsubscribe(w: NotifyToolsWiring, conversationId: string, args: { id: string }): Promise<ToolResult> {
  const now = (w.now ?? Date.now)();
  const sub = await w.bus.store.getSubscription(conversationId, args.id);
  // A muted implicit subscription stays, so its linked resource doesn't re-create it.
  if (sub?.createdBy === "implicit") {
    await w.bus.store.upsertSubscription({ ...sub, delivery: "off" }, now);
    return ok(`Muted ${args.id}; subscribe to the same topic and resource to turn it back on.`);
  }
  const gone = await w.bus.store.deleteSubscription(conversationId, args.id);
  return gone ? ok(`Unsubscribed ${args.id}.`) : err(`unsubscribe: no subscription ${args.id} in this conversation.`);
}

export async function handleListNotifications(
  w: NotifyToolsWiring,
  conversationId: string,
  args: { unread_only?: boolean; limit?: number },
): Promise<ToolResult> {
  const now = (w.now ?? Date.now)();
  const notes = await w.bus.store.listNotifications(conversationId, now, {
    unreadOnly: args.unread_only ?? true,
    limit: Math.min(args.limit ?? 20, 100),
  });
  if (!notes.length) return ok(args.unread_only === false ? "No notifications." : "No unread notifications.");
  return ok(notes.map(noteLine).join("\n\n"));
}

export async function handleWaitForNotification(
  w: NotifyToolsWiring,
  conversationId: string,
  args: { subscription_ids?: string[]; topic?: string; timeout?: string },
  signal?: AbortSignal,
): Promise<ToolResult> {
  const timeoutMs = args.timeout === undefined ? WAIT_DEFAULT_MS : parseDuration(args.timeout);
  if (timeoutMs === undefined) return err(`wait_for_notification: timeout "${args.timeout}" is not a duration like "5m".`);
  if (timeoutMs > WAIT_MAX_MS) {
    return err(
      `wait_for_notification: timeout is at most ${formatDuration(WAIT_MAX_MS)}. For longer, call subscribe ` +
        `with a timeout and end your turn, so the conversation can idle.`,
    );
  }
  const r = await w.bus.wait(conversationId, { subscriptionIds: args.subscription_ids, topic: args.topic }, timeoutMs, signal);
  switch (r.kind) {
    case "matched":
      return ok(renderBatch(r.notifications));
    case "timeout":
      return ok(`Nothing arrived in ${formatDuration(timeoutMs)}.`);
    case "cancelled":
      if (r.reason === "message") return ok("Wait cancelled: a new message arrived; it follows this result.");
      if (r.reason === "replaced") return ok("Wait cancelled: a newer wait_for_notification replaced it.");
      return ok("Wait cancelled.");
  }
}

/** Register the five tools on a conversation's MCP server. */
export function registerNotifyTools(server: McpServer, w: NotifyToolsWiring, conversationId: string): void {
  server.registerTool(
    "list_subscriptions",
    {
      title: "List subscriptions",
      description:
        "List the event topics you can subscribe to (with the resources and filters each accepts), this " +
        "conversation's subscriptions (including the implicit ones for your jobs, subagents and linked PRs) " +
        "and the unread count.",
      inputSchema: {},
    },
    async () => handleListSubscriptions(w, conversationId),
  );
  server.registerTool(
    "subscribe",
    {
      title: "Subscribe to events, optionally waiting",
      description:
        "Subscribe to an event topic and return immediately. Matching events arrive as a new turn (delivery " +
        '"wake") or only in your inbox ("inbox"). Re-subscribing with the same topic, resource and filter ' +
        "updates that subscription, e.g. to turn an implicit one to inbox. Pass timeout (e.g. \"30m\", max 24h) " +
        "to also wait: END YOUR TURN after the call and you'll be woken by the first match or when the timeout " +
        'passes. Don\'t poll or sleep. With only a timeout, it is a plain timer ("wake me in 10m"). Background ' +
        "jobs and subagents already notify you when they finish; subscribe to their job:<id> or subagent:<id> " +
        "only to add a deadline.",
      inputSchema: {
        topic: z.string().optional().describe("Topic or glob, e.g. job.exited or github.ci.*. Omit for a plain timer."),
        resource: z.string().optional().describe("What the event is about, e.g. job:<id> or github:repo:<owner>/<repo>."),
        filter: z.record(z.string()).optional().describe("Data fields that must equal (or glob-match) these values."),
        delivery: z.enum(["wake", "inbox"]).optional().describe('"wake" (default) starts a turn; "inbox" only stores it.'),
        once: z.boolean().optional().describe("Remove the subscription after its first event."),
        expires_in: z.string().optional().describe('How long the subscription lasts (default "7d").'),
        timeout: z.string().optional().describe('Also wait up to this long, e.g. "30m" (max "24h"), then end your turn.'),
      },
    },
    async (args) => handleSubscribe(w, conversationId, args),
  );
  server.registerTool(
    "unsubscribe",
    {
      title: "Unsubscribe",
      description: "Remove one of this conversation's subscriptions, implicit ones included, by its id.",
      inputSchema: { id: z.string().describe("The subscription id, e.g. sub_ab12cd34.") },
    },
    async (args) => handleUnsubscribe(w, conversationId, args),
  );
  server.registerTool(
    "list_notifications",
    {
      title: "Read the notification inbox",
      description: "Read this conversation's notifications, newest first, and mark them seen.",
      inputSchema: {
        unread_only: z.boolean().optional().describe("Only unread ones (default true)."),
        limit: z.number().int().positive().optional().describe("At most this many (default 20, max 100)."),
      },
    },
    async (args) => handleListNotifications(w, conversationId, args),
  );
  server.registerTool(
    "wait_for_notification",
    {
      title: "Block until a notification arrives",
      description:
        "BLOCK this run until a matching notification arrives, the timeout passes (default 5m, max 30m), or " +
        "any other message arrives (which cancels the wait and follows the result). Use it when you expect " +
        "something within minutes and want to keep going in this run. For anything longer, call subscribe " +
        "with a timeout and end your turn, so the conversation can idle.",
      inputSchema: {
        subscription_ids: z.array(z.string()).optional().describe("Only these subscriptions; omit for any."),
        topic: z.string().optional().describe("Only this topic or glob."),
        timeout: z.string().optional().describe('How long to block, e.g. "2m" (default "5m", max "30m").'),
      },
    },
    async (args, extra) => handleWaitForNotification(w, conversationId, args, extra.signal),
  );
}
