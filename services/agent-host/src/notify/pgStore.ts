/** NotificationStore on Postgres; any replica may consume the queue. */

import { and, asc, desc, eq, inArray, isNotNull, isNull, like, lt, lte, ne, notLike, or, sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { agent_host } from "@scooter/schema";

import { createPgPool } from "../db/pgPool.js";
import { globMatch, linkedSubscription, subscriptionMatches } from "./match.js";
import { newSubscriptionId } from "./memoryStore.js";
import { CLAIM_LEASE_MS, CONVERSATION_TOPIC_PREFIX, type BusEvent, type Delivery, type Notification, type NotificationStore, type QueuedEvent, type Subscription } from "./types.js";

const { eventQueue, conversationSubscriptions: subsT, conversationNotifications: notesT, conversationEvents } = agent_host;

type SubRow = typeof subsT.$inferSelect;
type NoteRow = typeof notesT.$inferSelect;
type EventRow = typeof eventQueue.$inferSelect;

/** Undelivered, with no live claim. */
const unclaimed = (now: number) =>
  and(isNull(notesT.deliveredAt), or(isNull(notesT.claimedUntil), lte(notesT.claimedUntil, now)));

export interface PgNotificationStore extends NotificationStore {
  close(): Promise<void>;
}

const toSub = (r: SubRow): Subscription => ({
  id: r.id,
  conversationId: r.conversationId,
  topic: r.topic,
  resource: r.resource,
  kind: r.kind as Subscription["kind"],
  filter: (r.filter ?? {}) as Record<string, string>,
  delivery: r.delivery as Subscription["delivery"],
  once: r.once,
  createdBy: r.createdBy as Subscription["createdBy"],
  createdAt: Number(r.createdAt),
  ...(r.expiresAt == null ? {} : { expiresAt: Number(r.expiresAt) }),
  ...(r.deadlineAt == null ? {} : { deadlineAt: Number(r.deadlineAt) }),
});

const toNote = (r: NoteRow): Notification => ({
  id: Number(r.id),
  conversationId: r.conversationId,
  ...(r.subscriptionId == null ? {} : { subscriptionId: r.subscriptionId }),
  ...(r.eventId == null ? {} : { eventId: Number(r.eventId) }),
  topic: r.topic,
  source: r.source,
  resource: r.resource,
  title: r.title,
  body: r.body,
  data: (r.data ?? {}) as Record<string, unknown>,
  ...(r.authoredBy == null ? {} : { authoredBy: r.authoredBy as Notification["authoredBy"] }),
  delivery: r.delivery as Delivery,
  createdAt: Number(r.createdAt),
  ...(r.deliveredAt == null ? {} : { deliveredAt: Number(r.deliveredAt) }),
  ...(r.seenAt == null ? {} : { seenAt: Number(r.seenAt) }),
});

const toEvent = (r: EventRow): BusEvent & { id: number } => ({
  id: Number(r.id),
  topic: r.topic,
  source: r.source,
  resource: r.resource,
  scopes: r.scopes,
  ...(r.conversationId == null ? {} : { conversationId: r.conversationId }),
  linked: r.linked,
  title: r.title,
  body: r.body,
  data: (r.data ?? {}) as Record<string, unknown>,
  ...(r.authoredBy == null ? {} : { authoredBy: r.authoredBy as BusEvent["authoredBy"] }),
  ...(r.dedupeKey == null ? {} : { dedupeKey: r.dedupeKey }),
});

export function createPgNotificationStore(config: { dsn?: string; db?: NodePgDatabase }): PgNotificationStore {
  const ownPool = config.db ? undefined : createPgPool("notificationStore", { connectionString: config.dsn!, max: 3 });
  const db: NodePgDatabase = config.db ?? drizzle(ownPool!);

  return {
    async appendEvent(event, now) {
      const rows = await db
        .insert(eventQueue)
        .values({
          topic: event.topic,
          source: event.source,
          resource: event.resource,
          scopes: event.scopes ?? [],
          conversationId: event.conversationId ?? null,
          linked: event.linked ?? [],
          title: event.title,
          body: event.body,
          data: event.data ?? {},
          authoredBy: event.authoredBy ?? null,
          dedupeKey: event.dedupeKey ?? null,
          createdAt: now,
        })
        .onConflictDoNothing()
        .returning({ id: eventQueue.id });
      return rows.length > 0;
    },

    async matchPending(now, limit = 100) {
      return db.transaction(async (tx) => {
        const claimed = await tx
          .select()
          .from(eventQueue)
          .where(and(isNull(eventQueue.matchedAt), notLike(eventQueue.topic, `${CONVERSATION_TOPIC_PREFIX}%`)))
          .orderBy(asc(eventQueue.id))
          .limit(limit)
          .for("update", { skipLocked: true });
        const out: Notification[] = [];
        for (const row of claimed) {
          const ev = toEvent(row);
          for (const conv of ev.linked ?? []) {
            const has = await tx
              .select({ id: subsT.id })
              .from(subsT)
              .where(and(eq(subsT.conversationId, conv), eq(subsT.resource, ev.resource)))
              .limit(1);
            if (!has.length) {
              await tx
                .insert(subsT)
                .values({ ...linkedSubscription(conv, ev), id: newSubscriptionId(), createdAt: now })
                .onConflictDoNothing();
            }
          }
          const resources = [ev.resource, ...(ev.scopes ?? [])];
          const byResource = inArray(subsT.resource, resources);
          const own = ev.conversationId ? and(eq(subsT.resource, ""), eq(subsT.conversationId, ev.conversationId)) : undefined;
          const candidates = await tx
            .select()
            .from(subsT)
            .where(
              and(
                own ? or(byResource, own) : byResource,
                ev.conversationId ? eq(subsT.conversationId, ev.conversationId) : undefined,
              ),
            );
          for (const sub of candidates.map(toSub)) {
            if (!subscriptionMatches(sub, ev, now)) continue;
            // A replica matching another event may have used this one-shot.
            if (sub.once && !(await tx.delete(subsT).where(eq(subsT.id, sub.id)).returning({ id: subsT.id })).length) continue;
            const inserted = await tx
              .insert(notesT)
              .values({
                conversationId: sub.conversationId,
                subscriptionId: sub.id,
                eventId: ev.id,
                topic: ev.topic,
                source: ev.source,
                resource: ev.resource,
                title: ev.title,
                body: ev.body,
                data: ev.data ?? {},
                authoredBy: ev.authoredBy ?? null,
                delivery: sub.deadlineAt !== undefined ? "wake" : (sub.delivery as Delivery),
                dedupeKey: ev.dedupeKey ?? null,
                createdAt: now,
              })
              .onConflictDoNothing()
              .returning();
            out.push(...inserted.map(toNote));
            if (!sub.once && sub.deadlineAt !== undefined) await tx.update(subsT).set({ deadlineAt: null }).where(eq(subsT.id, sub.id));
          }
        }
        if (claimed.length) {
          await tx.update(eventQueue).set({ matchedAt: now }).where(inArray(eventQueue.id, claimed.map((r) => r.id)));
        }
        return out;
      });
    },

    async claimConversationEvents(owned, now, limit = 100) {
      if (!owned.length) return [];
      const ids = db
        .select({ id: eventQueue.id })
        .from(eventQueue)
        .where(
          and(
            isNull(eventQueue.matchedAt),
            like(eventQueue.topic, `${CONVERSATION_TOPIC_PREFIX}%`),
            sql`${eventQueue.linked} && ARRAY[${sql.join(owned.map((id) => sql`${id}`), sql`, `)}]::text[]`,
          ),
        )
        .orderBy(asc(eventQueue.id))
        .limit(limit)
        .for("update", { skipLocked: true });
      const rows = await db.update(eventQueue).set({ matchedAt: now }).where(inArray(eventQueue.id, ids)).returning();
      return rows
        .map((r): QueuedEvent => ({ ...toEvent(r), createdAt: Number(r.createdAt) }))
        .sort((a, b) => a.id - b.id);
    },

    async releaseEvents(ids) {
      if (ids.length) await db.update(eventQueue).set({ matchedAt: null }).where(inArray(eventQueue.id, ids));
    },

    async upsertSubscription(input, now) {
      const rows = await db
        .insert(subsT)
        .values({
          id: input.id ?? newSubscriptionId(),
          conversationId: input.conversationId,
          topic: input.topic,
          resource: input.resource,
          kind: input.kind,
          filter: input.filter,
          delivery: input.delivery,
          once: input.once,
          createdBy: input.createdBy,
          createdAt: now,
          expiresAt: input.expiresAt ?? null,
          deadlineAt: input.deadlineAt ?? null,
        })
        .onConflictDoUpdate({
          target: [subsT.conversationId, subsT.topic, subsT.resource, subsT.filter],
          set: {
            delivery: input.delivery,
            once: input.once,
            expiresAt: input.expiresAt ?? null,
            ...(input.deadlineAt === undefined ? {} : { deadlineAt: input.deadlineAt }),
          },
        })
        .returning();
      return toSub(rows[0]);
    },

    async getSubscription(conversationId, id) {
      const rows = await db.select().from(subsT).where(and(eq(subsT.id, id), eq(subsT.conversationId, conversationId)));
      return rows[0] ? toSub(rows[0]) : undefined;
    },

    async deleteSubscription(conversationId, id) {
      const rows = await db
        .delete(subsT)
        .where(and(eq(subsT.id, id), eq(subsT.conversationId, conversationId)))
        .returning({ id: subsT.id });
      return rows.length > 0;
    },

    async listSubscriptions(conversationId, now) {
      const rows = await db
        .select()
        .from(subsT)
        .where(and(eq(subsT.conversationId, conversationId), or(isNull(subsT.expiresAt), sql`${subsT.expiresAt} > ${now}`)))
        .orderBy(asc(subsT.createdAt));
      return rows.map(toSub);
    },

    async setDeadline(conversationId, id, deadlineAt) {
      await db.transaction(async (tx) => {
        await tx
          .update(subsT)
          .set({ deadlineAt: null })
          .where(and(eq(subsT.conversationId, conversationId), ne(subsT.id, id), isNotNull(subsT.deadlineAt)));
        await tx.update(subsT).set({ deadlineAt }).where(and(eq(subsT.conversationId, conversationId), eq(subsT.id, id)));
      });
    },

    async claimDeadline(conversationId, id, now) {
      const rows = await db
        .update(subsT)
        .set({ deadlineAt: null })
        .where(and(eq(subsT.conversationId, conversationId), eq(subsT.id, id), lte(subsT.deadlineAt, now)))
        .returning({ id: subsT.id });
      return rows.length > 0;
    },

    async dueDeadlines(now) {
      const rows = await db.select().from(subsT).where(lte(subsT.deadlineAt, now));
      return rows.map(toSub);
    },

    async addNotification(n) {
      const rows = await db
        .insert(notesT)
        .values({
          conversationId: n.conversationId,
          subscriptionId: n.subscriptionId ?? null,
          eventId: n.eventId ?? null,
          topic: n.topic,
          source: n.source,
          resource: n.resource,
          title: n.title,
          body: n.body,
          data: n.data,
          authoredBy: n.authoredBy ?? null,
          delivery: n.delivery,
          createdAt: n.createdAt,
        })
        .returning();
      return toNote(rows[0]);
    },

    async conversationsWithPending(ids, now) {
      if (!ids.length) return [];
      const rows = await db
        .selectDistinct({ id: notesT.conversationId })
        .from(notesT)
        .where(and(inArray(notesT.conversationId, ids), unclaimed(now), eq(notesT.delivery, "wake")));
      return rows.map((r) => r.id);
    },

    async takeUndelivered(conversationId, now, opts = {}) {
      // A concurrent claimer re-checks after we commit: one claim each.
      const rows = await db
        .update(notesT)
        .set({ claimedUntil: now + CLAIM_LEASE_MS })
        .where(
          and(
            eq(notesT.conversationId, conversationId),
            unclaimed(now),
            opts.wakeOnly ? eq(notesT.delivery, "wake") : undefined,
            opts.subscriptionIds?.length ? inArray(notesT.subscriptionId, opts.subscriptionIds) : undefined,
          ),
        )
        .returning();
      // Rows outside the topic glob go back unclaimed.
      const notes = rows.map(toNote).sort((a, b) => a.id - b.id);
      if (!opts.topic) return notes;
      const keep = notes.filter((n) => globMatch(opts.topic!, n.topic));
      const back = notes.filter((n) => !globMatch(opts.topic!, n.topic)).map((n) => n.id);
      if (back.length) await db.update(notesT).set({ claimedUntil: null }).where(inArray(notesT.id, back));
      return keep;
    },

    async ackNotifications(ids, now) {
      if (!ids.length) return;
      await db
        .update(notesT)
        .set({ deliveredAt: sql`coalesce(${notesT.deliveredAt}, ${now})`, claimedUntil: null })
        .where(inArray(notesT.id, ids));
    },

    async releaseNotifications(ids) {
      if (!ids.length) return;
      await db.update(notesT).set({ claimedUntil: null }).where(and(inArray(notesT.id, ids), isNull(notesT.deliveredAt)));
    },

    async renewClaims(ids, until) {
      if (!ids.length) return;
      await db
        .update(notesT)
        .set({ claimedUntil: until })
        .where(and(inArray(notesT.id, ids), isNull(notesT.deliveredAt), isNotNull(notesT.claimedUntil)));
    },

    async turnsCarrying(conversationId, ids, since) {
      if (!ids.length) return [];
      const rows = await db
        .select({ ids: sql<number[]>`${conversationEvents.event} -> 'notificationIds'` })
        .from(conversationEvents)
        .where(
          and(
            eq(conversationEvents.conversationId, conversationId),
            sql`${conversationEvents.event} ->> 'type' = 'SYSTEM_MESSAGE'`,
            sql`${conversationEvents.event} ? 'notificationIds'`,
            sql`${conversationEvents.createdAt} >= to_timestamp(${since} / 1000.0)`,
          ),
        );
      const carried = new Set(rows.flatMap((r) => r.ids ?? []).map(Number));
      return ids.filter((id) => carried.has(id));
    },


    async listNotifications(conversationId, now, { unreadOnly, limit }) {
      const rows = await db
        .select()
        .from(notesT)
        .where(and(eq(notesT.conversationId, conversationId), unreadOnly ? isNull(notesT.seenAt) : undefined))
        .orderBy(desc(notesT.id))
        .limit(limit);
      const unseen = rows.filter((r) => r.seenAt == null).map((r) => r.id);
      if (unseen.length) await db.update(notesT).set({ seenAt: now }).where(inArray(notesT.id, unseen));
      return rows.map(toNote);
    },

    async countUnread(conversationId) {
      const rows = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(notesT)
        .where(and(eq(notesT.conversationId, conversationId), isNull(notesT.seenAt), isNull(notesT.deliveredAt)));
      return rows[0]?.n ?? 0;
    },

    async reap(before, now) {
      await db.delete(eventQueue).where(lt(eventQueue.createdAt, before));
      await db.delete(notesT).where(lt(notesT.createdAt, before));
      await db.delete(subsT).where(lte(subsT.expiresAt, now));
    },


    async close() {
      await ownPool?.end();
    },
  };
}
