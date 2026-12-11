/** Event matching: exact or glob fields, never agent-supplied code. */

import type { BusEvent, Notification, NotificationSelector, Subscription } from "./types.js";

/** Whether `value` matches `pattern`; `*` spans any characters. */
export function globMatch(pattern: string, value: string): boolean {
  if (!pattern.includes("*")) return pattern === value;
  const re = new RegExp(`^${pattern.split("*").map(escapeRe).join(".*")}$`);
  return re.test(value);
}

function escapeRe(s: string): string {
  return s.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
}

/** Whether `sub` receives `event` at time `now`. */
export function subscriptionMatches(sub: Subscription, event: BusEvent, now: number): boolean {
  if (sub.delivery === "off") return false;
  if (sub.expiresAt !== undefined && sub.expiresAt <= now) return false;
  if (event.conversationId !== undefined && event.conversationId !== sub.conversationId) return false;
  if (!globMatch(sub.topic, event.topic)) return false;
  if (sub.resource === "") {
    if (event.conversationId !== sub.conversationId) return false;
  } else if (sub.resource !== event.resource && !(event.scopes ?? []).includes(sub.resource)) {
    return false;
  }
  for (const [key, want] of Object.entries(sub.filter)) {
    const got = event.data?.[key];
    if (got === undefined || got === null || !globMatch(want, String(got))) return false;
  }
  return true;
}

/** Whether `n` fits the selector; an empty selector takes anything. */
export function selectorMatches(sel: NotificationSelector, n: Notification): boolean {
  if (sel.subscriptionIds?.length && !(n.subscriptionId && sel.subscriptionIds.includes(n.subscriptionId))) return false;
  if (sel.topic && !globMatch(sel.topic, n.topic)) return false;
  return true;
}

/** The implicit subscription a linked conversation gets. */
export function linkedSubscription(conversationId: string, event: BusEvent) {
  return {
    conversationId,
    topic: `${event.source}.*`,
    resource: event.resource,
    kind: "linked" as const,
    filter: {},
    delivery: "wake" as const,
    once: false,
    createdBy: "implicit" as const,
  };
}
