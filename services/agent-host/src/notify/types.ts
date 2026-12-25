/** The notification bus: events, subscriptions and notifications. */

export type Delivery = "wake" | "inbox";

/** An author of quoted text: an account, or someone unidentifiable. */
export type AuthorRef = { provider: string; externalId: string; handle: string; displayName?: string } | { kind: "unknown" };

/** One event as a producer appends it. */
export interface BusEvent {
  topic: string;
  source: string;
  resource: string;
  /** What else it belongs to, e.g. a PR's repo. */
  scopes?: string[];
  /** Set for an event only this conversation may receive. */
  conversationId?: string;
  /** Linked conversations; each is subscribed on first sight. */
  linked?: string[];
  title: string;
  body: string;
  data?: Record<string, unknown>;
  /** Non-owner authors of text quoted in the body. */
  authoredBy?: AuthorRef[];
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
  /** "" matches any of this conversation's own events. */
  resource: string;
  kind: "linked" | "scope";
  /** Each key must glob-match the event's data field. */
  filter: Record<string, string>;
  /** "off" mutes an implicit subscription. */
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
  authoredBy?: AuthorRef[];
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

/** Unrenewed claims expire after this, freeing a dead replica's claims. */
export const CLAIM_LEASE_MS = 120_000;

/** The owning host applies these; subscriptions never match them. */
export const CONVERSATION_TOPIC_PREFIX = "conversation.";

export const isConversationTopic = (topic: string): boolean => topic.startsWith(CONVERSATION_TOPIC_PREFIX);

export interface NotificationStore {
  /** Append an event; false when its dedupe key was used. */
  appendEvent(event: BusEvent, now: number): Promise<boolean>;
  /** Fan unmatched events out to subscriptions; return new notifications. */
  matchPending(now: number, limit?: number): Promise<Notification[]>;
  /** Claim unapplied conversation.* events linking any of `owned`, oldest first. */
  claimConversationEvents(owned: string[], now: number, limit?: number): Promise<QueuedEvent[]>;
  /** Return claimed events to the queue, to apply again later. */
  releaseEvents(ids: number[]): Promise<void>;

  /** Create, or update the one with the same key. */
  upsertSubscription(input: SubscriptionInput, now: number): Promise<Subscription>;
  getSubscription(conversationId: string, id: string): Promise<Subscription | undefined>;
  deleteSubscription(conversationId: string, id: string): Promise<boolean>;
  listSubscriptions(conversationId: string, now: number): Promise<Subscription[]>;
  /** Set this deadline, clearing the conversation's others. */
  setDeadline(conversationId: string, id: string, deadlineAt: number): Promise<void>;
  /** Clear a due deadline; false when another replica already did. */
  claimDeadline(conversationId: string, id: string, now: number): Promise<boolean>;
  /** Subscriptions whose deadline has passed. */
  dueDeadlines(now: number): Promise<Subscription[]>;

  /** Insert a notification directly, e.g. timer.fired. */
  addNotification(n: Omit<Notification, "id">): Promise<Notification>;
  /** Conversations among `ids` with unclaimed undelivered `wake` notifications. */
  conversationsWithPending(ids: string[], now: number): Promise<string[]>;
  /** Claim and return unclaimed undelivered notifications. */
  takeUndelivered(conversationId: string, now: number, opts?: NotificationSelector & { wakeOnly?: boolean }): Promise<Notification[]>;
  /** Mark claimed notifications delivered. */
  ackNotifications(ids: number[], now: number): Promise<void>;
  /** Return undelivered claimed notifications to the inbox. */
  releaseNotifications(ids: number[]): Promise<void>;
  /** Extend live claims to `until`. */
  renewClaims(ids: number[], until: number): Promise<void>;
  /** Which of `ids` a turn persisted since `since` carried. */
  turnsCarrying(conversationId: string, ids: number[], since: number): Promise<number[]>;
  /** Read the inbox newest first, marking it seen. */
  listNotifications(conversationId: string, now: number, opts: { unreadOnly: boolean; limit: number }): Promise<Notification[]>;
  countUnread(conversationId: string): Promise<number>;

  /** Drop old events and notifications, and expired subscriptions. */
  reap(before: number, now: number): Promise<void>;
}
