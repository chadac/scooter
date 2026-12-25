import { describe, expect, it, vi } from "vitest";

import { createNotificationBus } from "../../src/notify/bus.js";
import { globMatch, subscriptionMatches } from "../../src/notify/match.js";
import { createMemoryNotificationStore } from "../../src/notify/memoryStore.js";
import type { BusEvent, QueuedEvent, Subscription } from "../../src/notify/types.js";

const sub = (over: Partial<Subscription> = {}): Subscription => ({
  id: "sub_1",
  conversationId: "c1",
  topic: "job.exited",
  resource: "job:j1",
  kind: "linked",
  filter: {},
  delivery: "wake",
  once: false,
  createdBy: "implicit",
  createdAt: 0,
  ...over,
});

const event = (over: Partial<BusEvent> = {}): BusEvent => ({
  topic: "job.exited",
  source: "background job",
  resource: "job:j1",
  conversationId: "c1",
  title: "Job j1 finished",
  body: "exit 0",
  data: { exit_code: 0 },
  ...over,
});

function setup(owned = ["c1"], recordAuthors?: (id: string, authors: unknown[]) => Promise<void>) {
  let t = 1_000;
  const store = createMemoryNotificationStore();
  const turns: Array<{ id: string; text: string; source: string }> = [];
  const bus = createNotificationBus({
    store,
    now: () => t,
    deliverTurn: async (id, text, source) => {
      turns.push({ id, text, source });
      bus.messageArrived(id);
      return true;
    },
    ownedConversations: () => owned,
    recordAuthors,
  });
  const subscribe = (over: Partial<Subscription> = {}) => store.upsertSubscription(sub(over), t);
  return { store, bus, turns, subscribe, advance: (ms: number) => (t += ms) };
}

describe("matching", () => {
  it("globs topics and filter values", () => {
    expect(globMatch("github.ci.*", "github.ci.failed")).toBe(true);
    expect(globMatch("github.ci.*", "github.push")).toBe(false);
    expect(globMatch("job.exited", "job.exited")).toBe(true);
  });

  it("matches a scope subscription through the event's scopes and filter", () => {
    const s = sub({ conversationId: "c2", topic: "github.push", resource: "github:repo:o/r", kind: "scope", filter: { ref: "main" } });
    const push = event({ topic: "github.push", resource: "github:push:o/r@abc", scopes: ["github:repo:o/r"], conversationId: undefined, data: { ref: "main" } });
    expect(subscriptionMatches(s, push, 0)).toBe(true);
    expect(subscriptionMatches(s, { ...push, data: { ref: "dev" } }, 0)).toBe(false);
  });

  it("keeps a conversation's own events to that conversation", () => {
    expect(subscriptionMatches(sub({ conversationId: "c2" }), event(), 0)).toBe(false);
    expect(subscriptionMatches(sub({ resource: "" }), event(), 0)).toBe(true);
    expect(subscriptionMatches(sub({ resource: "", conversationId: "c2" }), event({ conversationId: undefined }), 0)).toBe(false);
  });

  it("ignores expired subscriptions", () => {
    expect(subscriptionMatches(sub({ expiresAt: 5 }), event(), 10)).toBe(false);
  });
});

describe("notification bus", () => {
  it("delivers a matching wake event as one turn under its source", async () => {
    const { bus, turns, subscribe } = setup();
    await subscribe();
    await bus.publish(event());
    await bus.pump();
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({ id: "c1", source: "background job" });
    expect(turns[0].text).toContain("Job j1 finished");
  });

  it("notifies once per dedupe key", async () => {
    const { bus, turns, subscribe } = setup();
    await subscribe();
    expect(await bus.publish(event({ dedupeKey: "k" }))).toBe(true);
    expect(await bus.publish(event({ dedupeKey: "k" }))).toBe(false);
    await bus.pump();
    expect(turns).toHaveLength(1);
  });

  it("batches notifications that pile up into one turn", async () => {
    const { store, bus, turns, subscribe } = setup();
    await subscribe({ resource: "" });
    await store.appendEvent(event({ title: "first" }), 1);
    await store.appendEvent(event({ title: "second", source: "subagent" }), 1);
    await bus.pump();
    expect(turns).toHaveLength(1);
    expect(turns[0].text).toContain("2 notifications arrived");
    expect(turns[0].source).toBe("notification");
  });

  it("stores inbox notifications without a turn", async () => {
    const { store, bus, turns, subscribe } = setup();
    await subscribe({ delivery: "inbox" });
    await bus.publish(event());
    await bus.pump();
    expect(turns).toHaveLength(0);
    expect(await store.countUnread("c1")).toBe(1);
  });

  it("leaves conversations owned by another replica alone", async () => {
    const { bus, turns, subscribe } = setup([]);
    await subscribe();
    await bus.publish(event());
    await bus.pump();
    expect(turns).toHaveLength(0);
  });

  it("removes a once subscription after its first event", async () => {
    const { store, bus, subscribe } = setup();
    await subscribe({ once: true });
    await bus.publish(event());
    await bus.pump();
    expect(await store.listSubscriptions("c1", 0)).toHaveLength(0);
  });

  it("wakes the agent when a deadline passes with nothing matched", async () => {
    const { store, bus, turns, subscribe, advance } = setup();
    const s = await subscribe({ delivery: "inbox" });
    await store.setDeadline("c1", s.id, 2_000);
    advance(5_000);
    await bus.pump();
    expect(turns).toHaveLength(1);
    expect(turns[0].text).toContain(`Wait on ${s.id} timed out`);
    expect((await store.listSubscriptions("c1", 0))[0].deadlineAt).toBeUndefined();
  });

  it("fires a deadline once when two replicas pump together", async () => {
    const { store, bus, turns, subscribe, advance } = setup();
    const other = createNotificationBus({ store, now: () => 6_000, deliverTurn: async () => true, ownedConversations: () => ["c1"] });
    const s = await subscribe({ delivery: "inbox" });
    await store.setDeadline("c1", s.id, 2_000);
    advance(5_000);
    await Promise.all([bus.pump(), other.pump()]);
    const timeouts = (await store.listNotifications("c1", 0, { unreadOnly: false, limit: 10 })).filter((n) => n.topic === "timer.fired");
    expect(timeouts).toHaveLength(1);
    expect(turns.length).toBeLessThanOrEqual(1);
  });

  it("delivers an inbox subscription's match as a turn while it has a deadline", async () => {
    const { store, bus, turns, subscribe } = setup();
    const s = await subscribe({ delivery: "inbox" });
    await store.setDeadline("c1", s.id, 1_000_000);
    await bus.publish(event());
    await bus.pump();
    expect(turns).toHaveLength(1);
    expect((await store.listSubscriptions("c1", 0))[0].deadlineAt).toBeUndefined();
  });

  it("gives a linked conversation an implicit subscription on first sight", async () => {
    const { store, bus, turns } = setup(["c1"]);
    const ci = { topic: "github.ci.failed", source: "github", resource: "github:pull_request:o/r#1", linked: ["c1"], title: "CI failed", body: "b" };
    await bus.publish(ci);
    await bus.pump();
    expect(turns).toHaveLength(1);
    const [s] = await store.listSubscriptions("c1", 0);
    expect(s).toMatchObject({ topic: "github.*", resource: ci.resource, createdBy: "implicit", delivery: "wake" });
  });

  it("closes answered cards before the turn that reports them", async () => {
    const store = createMemoryNotificationStore();
    const order: string[] = [];
    const bus = createNotificationBus({
      store,
      deliverTurn: async () => (order.push("turn"), true),
      ownedConversations: () => ["c1"],
      settleCards: async (id, notes) => void order.push(`settle ${id} ${notes.map((n) => n.data.requestId).join()}`),
    });
    await bus.publish({ topic: "broker.approval.answered", source: "broker", resource: "broker:c1", conversationId: "c1", linked: ["c1"], title: "Approved.", body: "", data: { requestId: "r1" } });
    await bus.pump();
    expect(order).toEqual(["settle c1 r1", "turn"]);
  });

  it("doesn't re-create a muted implicit subscription", async () => {
    const { store, bus, turns } = setup(["c1"]);
    const ci = { topic: "github.ci.failed", source: "github", resource: "github:pull_request:o/r#1", linked: ["c1"], title: "CI failed", body: "b" };
    await bus.publish(ci);
    await bus.pump();
    const [s] = await store.listSubscriptions("c1", 0);
    await store.upsertSubscription({ ...s, delivery: "off" }, 0);
    await bus.publish({ ...ci, title: "again" });
    await bus.pump();
    expect(turns).toHaveLength(1);
    expect(await store.listSubscriptions("c1", 0)).toHaveLength(1);
  });

  it("records who wrote quoted text before the agent sees it", async () => {
    const recorded: unknown[] = [];
    const { bus, turns, subscribe } = setup(["c1"], async (_id, authors) => void recorded.push(...authors));
    await subscribe();
    await bus.publish(event({ authoredBy: [{ kind: "unknown" }] }));
    await bus.pump();
    expect(recorded).toEqual([{ kind: "unknown" }]);
    expect(turns).toHaveLength(1);
  });

  it("drops a notification whose authors can't be recorded", async () => {
    const { bus, turns, subscribe } = setup(["c1"], async () => {
      throw new Error("db down");
    });
    await subscribe();
    await bus.publish(event({ authoredBy: [{ kind: "unknown" }] }));
    await bus.pump();
    expect(turns).toHaveLength(0);
  });

  describe("wait", () => {
    it("returns a match that is already waiting", async () => {
      const { bus, subscribe } = setup();
      await subscribe({ delivery: "inbox" });
      await bus.publish(event());
      await bus.pump();
      const r = await bus.wait("c1", {}, 1_000);
      expect(r.kind).toBe("matched");
    });

    it("hands a new match to the wait instead of a turn", async () => {
      const { bus, turns, subscribe } = setup();
      await subscribe();
      const waiting = bus.wait("c1", { topic: "job.*" }, 60_000);
      await bus.publish(event());
      await bus.pump();
      const r = await waiting;
      expect(r.kind).toBe("matched");
      expect(turns).toHaveLength(0);
    });

    it("is cancelled by any other message", async () => {
      const { bus } = setup();
      const waiting = bus.wait("c1", {}, 60_000);
      bus.messageArrived("c1");
      expect(await waiting).toEqual({ kind: "cancelled", reason: "message" });
    });

    it("is cancelled by a wake notification it doesn't want, which then arrives as a turn", async () => {
      const { bus, turns, subscribe } = setup();
      await subscribe();
      const waiting = bus.wait("c1", { topic: "subagent.*" }, 60_000);
      await bus.publish(event());
      await bus.pump();
      expect(await waiting).toEqual({ kind: "cancelled", reason: "message" });
      await bus.pump();
      expect(turns).toHaveLength(1);
    });

    it("times out", async () => {
      vi.useFakeTimers();
      try {
        const { bus } = setup();
        const waiting = bus.wait("c1", {}, 5_000);
        await vi.advanceTimersByTimeAsync(5_001);
        expect(await waiting).toEqual({ kind: "timeout" });
      } finally {
        vi.useRealTimers();
      }
    });

    it("ends when the call is aborted", async () => {
      const { bus } = setup();
      const ac = new AbortController();
      const waiting = bus.wait("c1", {}, 60_000, ac.signal);
      ac.abort();
      expect(await waiting).toEqual({ kind: "cancelled", reason: "stopped" });
    });
  });
});

describe("conversation events", () => {
  const card = (topic: string, conv = "c1", over: Partial<BusEvent> = {}): BusEvent =>
    event({ topic, source: "controller", resource: `card:${conv}:${topic}`, conversationId: conv, linked: [conv], dedupeKey: `${conv}:${topic}`, ...over });

  it("are applied by the owner in order, never matched or delivered as turns", async () => {
    const { store, bus, turns } = setup(["c1"]);
    const applied: string[] = [];
    bus.onConversationEvent(async (ev) => void applied.push(`${ev.conversationId}:${ev.topic}`));
    await bus.publish(card("conversation.card.raised"));
    await bus.publish(card("conversation.card.withdrawn"));
    await bus.publish(card("conversation.card.raised", "c2"));
    await bus.pump();
    expect(applied).toEqual(["c1:conversation.card.raised", "c1:conversation.card.withdrawn"]);
    expect(turns).toEqual([]);
    expect(await store.listSubscriptions("c1", 0)).toEqual([]);
    await bus.pump();
    expect(applied).toHaveLength(2);
  });

  it("wait for a host that takes ownership", async () => {
    const owned: string[] = [];
    const { bus } = setup(owned);
    const applied: string[] = [];
    bus.onConversationEvent(async (ev) => void applied.push(ev.topic));
    await bus.publish(card("conversation.card.raised"));
    await bus.pump();
    expect(applied).toEqual([]);
    owned.push("c1");
    await bus.pump();
    expect(applied).toEqual(["conversation.card.raised"]);
  });

  it("retry from the first failure, keeping the conversation's order", async () => {
    const { bus } = setup(["c1"]);
    const applied: string[] = [];
    let fail = true;
    bus.onConversationEvent(async (ev: QueuedEvent) => {
      if (fail && ev.topic === "conversation.card.raised") throw new Error("no bridge");
      applied.push(ev.topic);
    });
    await bus.publish(card("conversation.card.raised"));
    await bus.publish(card("conversation.card.withdrawn"));
    await bus.pump();
    expect(applied).toEqual([]);
    fail = false;
    await bus.pump();
    expect(applied).toEqual(["conversation.card.raised", "conversation.card.withdrawn"]);
  });
});
