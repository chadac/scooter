/** Matches queued events, delivers notifications, fires deadlines, serves waits. */

import { logger, formatError } from "../log.js";
import { selectorMatches } from "./match.js";
import { batchSource, renderBatch } from "./render.js";
import { CLAIM_LEASE_MS, type AuthorRef, type BusEvent, type Notification, type NotificationSelector, type NotificationStore, type QueuedEvent } from "./types.js";

const log = logger("notify");

/** Events and notifications are kept this long. */
export const RETENTION_MS = 7 * 24 * 3_600_000;

export interface BusDeps {
  store: NotificationStore;
  /** Start a turn carrying `ids` synchronously; resolves whether it persisted. */
  deliverTurn(conversationId: string, text: string, source: string, ids: number[]): Promise<boolean>;
  /** Conversations this replica owns and may deliver to. */
  ownedConversations(): string[];
  /** Taint the conversation with quoted text's authors; throws on failure. */
  recordAuthors?(conversationId: string, authors: AuthorRef[]): Promise<void>;
  /** Close the cards these notifications report answered elsewhere. */
  settleCards?(conversationId: string, notes: Notification[]): Promise<void>;
  now?: () => number;
}

export type WaitResult =
  | { kind: "matched"; notifications: Notification[] }
  | { kind: "timeout" }
  | { kind: "cancelled"; reason: "message" | "replaced" | "stopped" };

interface Waiter {
  selector: NotificationSelector;
  /** False when the wait had already ended. */
  finish(r: WaitResult): boolean;
}

export interface NotificationBus {
  readonly store: NotificationStore;
  /** Claim notifications a tool result shows, held until the turn ends. */
  takeForTurn(conversationId: string, selector: NotificationSelector): Promise<Notification[]>;
  /** Append and match an event; false when deduped. */
  publish(event: BusEvent): Promise<boolean>;
  /** Match the queue, fire deadlines, deliver pending notifications. */
  pump(): Promise<void>;
  /** Block until a match, the timeout, or another message. */
  wait(conversationId: string, selector: NotificationSelector, timeoutMs: number, signal?: AbortSignal): Promise<WaitResult>;
  /** A message arrived, which cancels the conversation's blocking wait. */
  messageArrived(conversationId: string): void;
  /** Ack what the turn's tools showed if it completed, else release. */
  turnEnded(conversationId: string, completed: boolean): Promise<void>;
  /** Pump every `intervalMs` and reap hourly; returns a stop function. */
  start(intervalMs: number): () => void;
  /** Applies owned conversations' conversation.* events; a throw retries. */
  onConversationEvent(apply: (event: QueuedEvent) => Promise<void>): void;
}

export function createNotificationBus(deps: BusDeps): NotificationBus {
  const { store } = deps;
  const now = deps.now ?? Date.now;
  const waiters = new Map<string, Waiter>();
  // The bus's own deliveries must not cancel a wait.
  const delivering = new Set<string>();
  // Claims this replica holds, renewed each pump.
  const inFlight = new Set<number>();
  // Claims a tool result showed, settled when its turn ends.
  const held = new Map<string, number[]>();
  let pumping: Promise<void> | undefined;
  let again = false;
  let applyEvent: ((event: QueuedEvent) => Promise<void>) | undefined;

  const admit = async (conversationId: string, notes: Notification[]): Promise<void> => {
    const authors = notes.flatMap((n) => n.authoredBy ?? []);
    if (authors.length && deps.recordAuthors) await deps.recordAuthors(conversationId, authors);
    await deps.settleCards?.(conversationId, notes);
  };

  /** False, and the text is dropped, when authors aren't recorded. */
  const admitted = async (conversationId: string, notes: Notification[]): Promise<boolean> => {
    try {
      await admit(conversationId, notes);
      return true;
    } catch (e) {
      log.error("could not record who wrote a notification; dropping it", { conversation_id: conversationId, error: formatError(e) });
      return false;
    }
  };

  /** Mark delivered; on failure the lease expires instead. */
  const ack = async (ids: number[]): Promise<void> => {
    for (const id of ids) inFlight.delete(id);
    await store.ackNotifications(ids, now());
  };

  /** Back to the inbox; on failure the lease expires instead. */
  const release = async (ids: number[]): Promise<void> => {
    for (const id of ids) inFlight.delete(id);
    await store.releaseNotifications(ids).catch((e) => log.warn("could not release notifications", { error: formatError(e) }));
  };

  const hold = (conversationId: string, notes: Notification[]): void => {
    for (const n of notes) inFlight.add(n.id);
    held.set(conversationId, [...(held.get(conversationId) ?? []), ...notes.map((n) => n.id)]);
  };

  /** Turn for claimed notes: ack once persisted, else release. */
  const deliver = async (conversationId: string, claimed: Notification[]): Promise<void> => {
    if (!claimed.length) return;
    for (const n of claimed) inFlight.add(n.id);
    try {
      // A turn persisted before a crash lost its ack.
      const since = Math.min(...claimed.map((n) => n.createdAt));
      const carried = new Set(await store.turnsCarrying(conversationId, claimed.map((n) => n.id), since));
      if (carried.size) await ack([...carried]);
      const notes = claimed.filter((n) => !carried.has(n.id));
      if (!notes.length) return;
      const ids = notes.map((n) => n.id);
      if (!(await admitted(conversationId, notes))) return void (await ack(ids));
      delivering.add(conversationId);
      let persisted: Promise<boolean>;
      try {
        persisted = deps.deliverTurn(conversationId, renderBatch(notes), batchSource(notes), ids);
      } finally {
        delivering.delete(conversationId);
      }
      // In the background: the turn may queue behind a run.
      void persisted
        .catch(() => false)
        .then((ok) => (ok ? ack(ids) : release(ids)))
        .catch((e) => log.warn("could not settle a notification turn", { conversation_id: conversationId, error: formatError(e) }));
    } catch (e) {
      await release(claimed.filter((n) => inFlight.has(n.id)).map((n) => n.id));
      throw e;
    }
  };

  /** Give claimed notes to the wait, else their own turn. */
  const settleWait = async (conversationId: string, waiter: Waiter, notes: Notification[]): Promise<void> => {
    if (!(await admitted(conversationId, notes))) return void (await ack(notes.map((n) => n.id)));
    if (waiters.get(conversationId) !== waiter) return deliver(conversationId, notes);
    hold(conversationId, notes);
    waiter.finish({ kind: "matched", notifications: notes });
  };

  /** Give pending notifications to the open wait, else a turn. */
  const flush = async (conversationId: string): Promise<void> => {
    const waiter = waiters.get(conversationId);
    if (waiter) {
      const taken = await store.takeUndelivered(conversationId, now(), waiter.selector);
      if (taken.length) return void (await settleWait(conversationId, waiter, taken));
      // An unwanted wake notification cancels the wait, becoming a turn.
      const other = await store.conversationsWithPending([conversationId], now());
      if (!other.length) return;
      waiter.finish({ kind: "cancelled", reason: "message" });
    }
    const notes = await store.takeUndelivered(conversationId, now(), { wakeOnly: true });
    await deliver(conversationId, notes);
  };

  const fireDeadlines = async (owned: Set<string>): Promise<void> => {
    for (const sub of await store.dueDeadlines(now())) {
      if (!owned.has(sub.conversationId)) continue;
      if (!(await store.claimDeadline(sub.conversationId, sub.id, now()))) continue;
      const what = sub.topic === "timer.fired" ? "Timer" : `${sub.id} (${sub.topic}${sub.resource ? ` ${sub.resource}` : ""})`;
      await store.addNotification({
        conversationId: sub.conversationId,
        subscriptionId: sub.id,
        topic: "timer.fired",
        source: "timer",
        resource: `timer:${sub.id}`,
        title: sub.topic === "timer.fired" ? "Timer fired" : `Wait on ${sub.id} timed out`,
        body: sub.topic === "timer.fired" ? "The timer you set has elapsed." : `${what}: nothing arrived before the deadline.`,
        data: {},
        delivery: "wake",
        createdAt: now(),
      });
      if (sub.topic === "timer.fired") await store.deleteSubscription(sub.conversationId, sub.id);
    }
  };

  /** In order; a failure requeues that conversation's remaining events. */
  const applyConversationEvents = async (owned: string[]): Promise<void> => {
    if (!applyEvent) return;
    const failed = new Set<string>();
    const release: number[] = [];
    for (const ev of await store.claimConversationEvents(owned, now())) {
      const id = ev.conversationId ?? ev.linked?.[0] ?? "";
      if (failed.has(id)) {
        release.push(ev.id);
        continue;
      }
      try {
        await applyEvent(ev);
      } catch (e) {
        log.warn("conversation event not applied; retrying", { conversation_id: id, topic: ev.topic, error: formatError(e) });
        failed.add(id);
        release.push(ev.id);
      }
    }
    await store.releaseEvents(release);
  };

  const pumpOnce = async (): Promise<void> => {
    if (inFlight.size) await store.renewClaims([...inFlight], now() + CLAIM_LEASE_MS);
    const fresh = await store.matchPending(now());
    const owned = new Set(deps.ownedConversations());
    await applyConversationEvents([...owned]);
    await fireDeadlines(owned);
    const targets = new Set(fresh.map((n) => n.conversationId).filter((id) => owned.has(id)));
    // Waits take inbox notifications too.
    for (const id of waiters.keys()) if (fresh.some((n) => n.conversationId === id)) targets.add(id);
    for (const id of await store.conversationsWithPending([...owned], now())) targets.add(id);
    for (const id of targets) {
      await flush(id).catch((e) => log.warn("notification delivery failed", { conversation_id: id, error: formatError(e) }));
    }
  };

  const bus: NotificationBus = {
    store,

    async takeForTurn(conversationId, selector) {
      const notes = await store.takeUndelivered(conversationId, now(), selector);
      if (!notes.length) return notes;
      try {
        await admit(conversationId, notes);
      } catch (e) {
        await release(notes.map((n) => n.id));
        throw e;
      }
      hold(conversationId, notes);
      return notes;
    },

    async publish(event) {
      const added = await store.appendEvent(event, now());
      if (added) void bus.pump();
      return added;
    },

    pump() {
      if (pumping) {
        again = true;
        return pumping;
      }
      pumping = (async () => {
        try {
          do {
            again = false;
            await pumpOnce();
          } while (again);
        } catch (e) {
          log.warn("notification pump failed", { error: formatError(e) });
        } finally {
          pumping = undefined;
        }
      })();
      return pumping;
    },

    wait(conversationId, selector, timeoutMs, signal) {
      // Registered before awaiting, so a racing message still cancels it.
      waiters.get(conversationId)?.finish({ kind: "cancelled", reason: "replaced" });
      return new Promise<WaitResult>((resolve) => {
        const timer = setTimeout(() => waiter.finish({ kind: "timeout" }), timeoutMs);
        const onAbort = () => waiter.finish({ kind: "cancelled", reason: "stopped" });
        const waiter: Waiter = {
          selector,
          finish(r) {
            if (waiters.get(conversationId) !== waiter) return false;
            waiters.delete(conversationId);
            clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
            resolve(r);
            // Deliver the wake notifications this wait left behind.
            if (r.kind !== "matched") void bus.pump();
            return true;
          },
        };
        waiters.set(conversationId, waiter);
        if (signal?.aborted) {
          waiter.finish({ kind: "cancelled", reason: "stopped" });
          return;
        }
        signal?.addEventListener("abort", onAbort);
        void store
          .takeUndelivered(conversationId, now(), selector)
          .then((ready) => (ready.length ? settleWait(conversationId, waiter, ready) : void bus.pump()))
          .catch((e) => log.warn("wait could not read the inbox", { conversation_id: conversationId, error: formatError(e) }));
      });
    },

    messageArrived(conversationId) {
      if (delivering.has(conversationId)) return;
      waiters.get(conversationId)?.finish({ kind: "cancelled", reason: "message" });
    },

    async turnEnded(conversationId, completed) {
      const ids = held.get(conversationId);
      if (!ids) return;
      held.delete(conversationId);
      // An interrupted turn may not have shown the result.
      if (completed) return ack(ids);
      await release(ids);
      void bus.pump();
    },

    onConversationEvent(apply) {
      applyEvent = apply;
    },

    start(intervalMs) {
      const pumpTimer = setInterval(() => void bus.pump(), intervalMs);
      const reap = () =>
        void store.reap(now() - RETENTION_MS, now()).catch((e) => log.warn("notification reap failed", { error: formatError(e) }));
      const reapTimer = setInterval(reap, 3_600_000);
      pumpTimer.unref?.();
      reapTimer.unref?.();
      return () => {
        clearInterval(pumpTimer);
        clearInterval(reapTimer);
        for (const w of [...waiters.values()]) w.finish({ kind: "cancelled", reason: "stopped" });
      };
    },
  };
  return bus;
}
