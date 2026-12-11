/**
 * The notification bus: producers append events, agent-host matches each against the
 * conversations' subscriptions and delivers the resulting notifications.
 */

export type Delivery = "wake" | "inbox";

/** One event as a producer appends it. */
export interface BusEvent {
  topic: string;
  source: string;
  resource: string;
  /** Other resources the event belongs to, e.g. a PR's repo and branch. */
  scopes?: string[];
  /** Set for an event only this conversation may receive. */
  conversationId?: string;
  /** Conversations linked to the resource; each gets an implicit subscription on first sight. */
  linked?: string[];
  title: string;
  body: string;
  data?: Record<string, unknown>;
  /** Non-owner authors of text quoted in the body. */
  authoredBy?: Array<{ kind: string; author: string }>;
  dedupeKey?: string;
}

/** A stored event, as the consumer claims it. */
export interface QueuedEvent extends BusEvent {
  id: number;
  createdAt: number;
}

export interface Subscription {
  id: string;
  conversationId: string;
  /** Exact topic or a glob such as `github.ci.*`. */
  topic: string;
  /** "" matches any resource, but only for this conversation's own events. */
  resource: string;
  kind: "linked" | "scope";
  /** Each key must equal, or glob-match, the event's data field of that name. */
  filter: Record<string, string>;
  /** "off" mutes an implicit subscription, so a linked resource doesn't re-create it. */
  delivery: Delivery | "off";
  once: boolean;
  createdBy: "agent" | "implicit";
  createdAt: number;
  expiresAt?: number;
  deadlineAt?: number;
}

/** What a caller supplies to create or update a subscription. */
export type SubscriptionInput = Omit<Subscription, "id" | "createdAt"> & { id?: string };

export interface Notification {
  id: number;
  conversationId: string;
  subscriptionId?: string;
  eventId?: number;
  topic: string;
  source: string;
  resource: string;
  title: string;
  body: string;
  data: Record<string, unknown>;
  authoredBy?: Array<{ kind: string; author: string }>;
  delivery: Delivery;
  createdAt: number;
  deliveredAt?: number;
  seenAt?: number;
}

/** Narrows which notifications a wait or a read takes. */
export interface NotificationSelector {
  subscriptionIds?: string[];
  topic?: string;
}

export interface NotificationStore {
  /** Append an event; false when its dedupe key was already used. */
  appendEvent(event: BusEvent, now: number): Promise<boolean>;
  /** Claim unmatched events, fan them out to matching subscriptions, and return the new notifications. */
  matchPending(now: number, limit?: number): Promise<Notification[]>;

  /** Create, or update the one with the same conversation, topic, resource and filter. */
  upsertSubscription(input: SubscriptionInput, now: number): Promise<Subscription>;
  getSubscription(conversationId: string, id: string): Promise<Subscription | undefined>;
  deleteSubscription(conversationId: string, id: string): Promise<boolean>;
  listSubscriptions(conversationId: string, now: number): Promise<Subscription[]>;
  /** Set this subscription's deadline and clear every other one in the conversation. */
  setDeadline(conversationId: string, id: string, deadlineAt: number): Promise<void>;
  clearDeadline(conversationId: string, id: string): Promise<void>;
  /** Subscriptions whose deadline has passed. */
  dueDeadlines(now: number): Promise<Subscription[]>;

  /** Insert a notification straight into a conversation's inbox (timer.fired). */
  addNotification(n: Omit<Notification, "id">): Promise<Notification>;
  /** Conversations among `ids` that have undelivered `wake` notifications. */
  conversationsWithPending(ids: string[]): Promise<string[]>;
  /** Mark the undelivered notifications delivered and return them; `wakeOnly` skips inbox ones. */
  takeUndelivered(conversationId: string, now: number, opts?: NotificationSelector & { wakeOnly?: boolean }): Promise<Notification[]>;
  /** Mark the given notifications delivered; returns the ids that were still undelivered. */
  markDelivered(conversationId: string, ids: number[], now: number): Promise<number[]>;
  /** Read the inbox newest first, marking what it returns as seen. */
  listNotifications(conversationId: string, now: number, opts: { unreadOnly: boolean; limit: number }): Promise<Notification[]>;
  countUnread(conversationId: string): Promise<number>;

  /** Drop events and notifications older than `before`, and expired subscriptions. */
  reap(before: number, now: number): Promise<void>;
  deleteConversation(conversationId: string): Promise<void>;
}
