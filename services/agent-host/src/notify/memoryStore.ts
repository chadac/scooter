/** In-process NotificationStore, for tests and deployments without Postgres. */

import { randomBytes } from "node:crypto";

import { linkedSubscription, selectorMatches, subscriptionMatches } from "./match.js";
import { CLAIM_LEASE_MS, isConversationTopic, type BusEvent, type Delivery, type Notification, type NotificationStore, type QueuedEvent, type Subscription, type SubscriptionInput } from "./types.js";

export function newSubscriptionId(): string {
  return `sub_${randomBytes(4).toString("hex")}`;
}

/** Same subscription: the upsert key. */
export function sameKey(a: Pick<Subscription, "conversationId" | "topic" | "resource" | "filter">, b: typeof a): boolean {
  return (
    a.conversationId === b.conversationId &&
    a.topic === b.topic &&
    a.resource === b.resource &&
    JSON.stringify(sortKeys(a.filter)) === JSON.stringify(sortKeys(b.filter))
  );
}

function sortKeys(o: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(o).sort(([x], [y]) => x.localeCompare(y)));
}

export function createMemoryNotificationStore(): NotificationStore {
  const events: Array<QueuedEvent & { matchedAt?: number }> = [];
  const dedupe = new Set<string>();
  const subs = new Map<string, Subscription>();
  const notes: Notification[] = [];
  const noteDedupe = new Set<string>();
  let nextEvent = 1;
  let nextNote = 1;

  const insertNote = (n: Omit<Notification, "id">, dedupeKey?: string): Notification | undefined => {
    if (dedupeKey) {
      const k = `${n.conversationId}\0${dedupeKey}`;
      if (noteDedupe.has(k)) return undefined;
      noteDedupe.add(k);
    }
    const full = { ...n, id: nextNote++ };
    notes.push(full);
    return full;
  };

  const forConv = (id: string) => notes.filter((n) => n.conversationId === id);
  // Lease expiry by notification id.
  const claims = new Map<number, number>();
  const available = (n: Notification, now: number) => n.deliveredAt === undefined && !((claims.get(n.id) ?? 0) > now);

  return {
    async appendEvent(event: BusEvent, now: number) {
      if (event.dedupeKey) {
        if (dedupe.has(event.dedupeKey)) return false;
        dedupe.add(event.dedupeKey);
      }
      events.push({ ...event, id: nextEvent++, createdAt: now });
      return true;
    },

    async matchPending(now, limit = 100) {
      const out: Notification[] = [];
      for (const ev of events.filter((e) => e.matchedAt === undefined && !isConversationTopic(e.topic)).slice(0, limit)) {
        ev.matchedAt = now;
        for (const conv of ev.linked ?? []) {
          const has = [...subs.values()].some((s) => s.conversationId === conv && s.resource === ev.resource);
          if (!has) {
            const id = newSubscriptionId();
            subs.set(id, { ...linkedSubscription(conv, ev), id, createdAt: now });
          }
        }
        for (const sub of [...subs.values()]) {
          if (!subscriptionMatches(sub, ev, now)) continue;
          const n = insertNote(
            {
              conversationId: sub.conversationId,
              subscriptionId: sub.id,
              eventId: ev.id,
              topic: ev.topic,
              source: ev.source,
              resource: ev.resource,
              title: ev.title,
              body: ev.body,
              data: ev.data ?? {},
              ...(ev.authoredBy ? { authoredBy: ev.authoredBy } : {}),
              delivery: sub.deadlineAt !== undefined ? "wake" : (sub.delivery as Delivery),
              createdAt: now,
            },
            ev.dedupeKey,
          );
          if (n) out.push(n);
          if (sub.once) subs.delete(sub.id);
          else if (sub.deadlineAt !== undefined) subs.set(sub.id, { ...sub, deadlineAt: undefined });
        }
      }
      return out;
    },

    async claimConversationEvents(owned, now, limit = 100) {
      const mine = new Set(owned);
      const claimed = events
        .filter((e) => e.matchedAt === undefined && isConversationTopic(e.topic) && (e.linked ?? []).some((c) => mine.has(c)))
        .slice(0, limit);
      for (const e of claimed) e.matchedAt = now;
      return claimed.map(({ matchedAt: _, ...e }) => e);
    },

    async releaseEvents(ids) {
      const back = new Set(ids);
      for (const e of events) if (back.has(e.id)) e.matchedAt = undefined;
    },

    async upsertSubscription(input: SubscriptionInput, now) {
      const existing = [...subs.values()].find((s) => sameKey(s, input));
      const sub: Subscription = {
        ...input,
        id: existing?.id ?? input.id ?? newSubscriptionId(),
        createdAt: existing?.createdAt ?? now,
        deadlineAt: input.deadlineAt ?? existing?.deadlineAt,
      };
      subs.set(sub.id, sub);
      return sub;
    },

    async getSubscription(conversationId, id) {
      const s = subs.get(id);
      return s?.conversationId === conversationId ? s : undefined;
    },

    async deleteSubscription(conversationId, id) {
      if (subs.get(id)?.conversationId !== conversationId) return false;
      return subs.delete(id);
    },

    async listSubscriptions(conversationId, now) {
      return [...subs.values()]
        .filter((s) => s.conversationId === conversationId && (s.expiresAt === undefined || s.expiresAt > now))
        .sort((a, b) => a.createdAt - b.createdAt);
    },

    async setDeadline(conversationId, id, deadlineAt) {
      for (const s of subs.values()) {
        if (s.conversationId !== conversationId) continue;
        subs.set(s.id, { ...s, deadlineAt: s.id === id ? deadlineAt : undefined });
      }
    },

    async claimDeadline(conversationId, id, now) {
      const s = subs.get(id);
      if (s?.conversationId !== conversationId || s.deadlineAt === undefined || s.deadlineAt > now) return false;
      subs.set(id, { ...s, deadlineAt: undefined });
      return true;
    },

    async dueDeadlines(now) {
      return [...subs.values()].filter((s) => s.deadlineAt !== undefined && s.deadlineAt <= now);
    },

    async addNotification(n) {
      return insertNote(n)!;
    },

    async conversationsWithPending(ids, now) {
      const want = new Set(ids);
      return [...new Set(notes.filter((n) => want.has(n.conversationId) && available(n, now) && n.delivery === "wake").map((n) => n.conversationId))];
    },

    async takeUndelivered(conversationId, now, opts = {}) {
      const taken = forConv(conversationId).filter(
        (n) => available(n, now) && (!opts.wakeOnly || n.delivery === "wake") && selectorMatches(opts, n),
      );
      for (const n of taken) claims.set(n.id, now + CLAIM_LEASE_MS);
      return taken.map((n) => ({ ...n }));
    },

    async ackNotifications(ids, now) {
      for (const n of notes) {
        if (!ids.includes(n.id)) continue;
        n.deliveredAt ??= now;
        claims.delete(n.id);
      }
    },

    async releaseNotifications(ids) {
      for (const id of ids) claims.delete(id);
    },

    async renewClaims(ids, until) {
      for (const id of ids) if (claims.has(id)) claims.set(id, until);
    },

    // Nothing here survives a restart, so nothing redelivers.
    async turnsCarrying() {
      return [];
    },


    async listNotifications(conversationId, now, { unreadOnly, limit }) {
      const list = forConv(conversationId)
        .filter((n) => !unreadOnly || n.seenAt === undefined)
        .sort((a, b) => b.id - a.id)
        .slice(0, limit);
      for (const n of list) n.seenAt ??= now;
      return list.map((n) => ({ ...n }));
    },

    async countUnread(conversationId) {
      return forConv(conversationId).filter((n) => n.seenAt === undefined && n.deliveredAt === undefined).length;
    },

    async reap(before, now) {
      for (let i = events.length - 1; i >= 0; i--) if (events[i].createdAt < before) events.splice(i, 1);
      for (let i = notes.length - 1; i >= 0; i--) if (notes[i].createdAt < before) notes.splice(i, 1);
      for (const s of [...subs.values()]) if (s.expiresAt !== undefined && s.expiresAt <= now) subs.delete(s.id);
    },
  };
}
