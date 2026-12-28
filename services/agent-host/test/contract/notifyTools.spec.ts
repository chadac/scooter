import { describe, expect, it } from "vitest";

import { createNotificationBus } from "../../src/notify/bus.js";
import { parseDuration } from "../../src/notify/duration.js";
import { createMemoryNotificationStore } from "../../src/notify/memoryStore.js";
import { createTopicRegistry } from "../../src/notify/topics.js";
import {
  handleListNotifications,
  handleListSubscriptions,
  handleSubscribe,
  handleUnsubscribe,
  handleWaitForNotification,
  SUBSCRIPTION_TTL_MS,
  type NotifyToolsWiring,
} from "../../src/notify/tools.js";

function wiring(): NotifyToolsWiring & { turns: string[] } {
  const turns: string[] = [];
  const store = createMemoryNotificationStore();
  const bus = createNotificationBus({
    store,
    now: () => 1_000,
    deliverTurn: async (_id, text) => (turns.push(text), true),
    ownedConversations: () => ["c1"],
  });
  const topics = createTopicRegistry([
    {
      topic: "github.push",
      description: "A push to a repo.",
      resources: ["github:repo:"],
      scopes: ["github:repo:"],
      filters: ["ref"],
    },
  ]);
  return { bus, topics, now: () => 1_000, turns };
}

const text = (r: { content: Array<{ text: string }> }) => r.content.map((c) => c.text).join("");

describe("parseDuration", () => {
  it("reads units and bare seconds", () => {
    expect(parseDuration("30m")).toBe(1_800_000);
    expect(parseDuration("2h")).toBe(7_200_000);
    expect(parseDuration(90)).toBe(90_000);
    expect(parseDuration("soon")).toBeUndefined();
  });
});

describe("subscription tools", () => {
  it("subscribes to a scope with a filter and a 7-day default expiry", async () => {
    const w = wiring();
    const r = await handleSubscribe(w, "c1", { topic: "github.push", resource: "github:repo:o/r", filter: { ref: "main" } });
    expect(r.isError).toBeUndefined();
    expect(text(r)).toMatch(/^Subscribed \(sub_/);
    const [s] = await w.bus.store.listSubscriptions("c1", 1_000);
    expect(s).toMatchObject({ kind: "scope", delivery: "wake", expiresAt: 1_000 + SUBSCRIPTION_TTL_MS });
  });

  it("rejects unknown topics, wrong resources and unsupported filters", async () => {
    const w = wiring();
    expect((await handleSubscribe(w, "c1", { topic: "nope" })).isError).toBe(true);
    expect((await handleSubscribe(w, "c1", { topic: "github.push", resource: "job:x" })).isError).toBe(true);
    expect((await handleSubscribe(w, "c1", { topic: "github.push", filter: { pusher: "x" } })).isError).toBe(true);
    expect((await handleSubscribe(w, "c1", {})).isError).toBe(true);
  });

  it("updates an implicit subscription instead of adding one", async () => {
    const w = wiring();
    await w.bus.store.upsertSubscription(
      { conversationId: "c1", topic: "job.exited", resource: "job:j1", kind: "linked", filter: {}, delivery: "wake", once: true, createdBy: "implicit" },
      0,
    );
    const r = await handleSubscribe(w, "c1", { topic: "job.exited", resource: "job:j1", delivery: "inbox", timeout: "30m" });
    expect(text(r)).toMatch(/^Updated .*Waiting up to 30m\. End your turn now/);
    const subs = await w.bus.store.listSubscriptions("c1", 1_000);
    expect(subs).toHaveLength(1);
    expect(subs[0]).toMatchObject({ createdBy: "implicit", delivery: "inbox", once: true, deadlineAt: 1_000 + 1_800_000 });
  });

  it("accepts a sandbox topic its scripts publish", async () => {
    const w = wiring();
    expect((await handleSubscribe(w, "c1", { topic: "sandbox.build", timeout: "10m" })).isError).toBeUndefined();
  });

  it("caps the timeout at 24h", async () => {
    const w = wiring();
    expect((await handleSubscribe(w, "c1", { topic: "job.exited", timeout: "25h" })).isError).toBe(true);
  });

  it("sets a plain timer with only a timeout", async () => {
    const w = wiring();
    const r = await handleSubscribe(w, "c1", { timeout: "10m" });
    expect(text(r)).toMatch(/^Timer set/);
    const [s] = await w.bus.store.listSubscriptions("c1", 1_000);
    expect(s).toMatchObject({ topic: "timer.fired", deadlineAt: 1_000 + 600_000 });
  });

  it("returns what already arrived instead of waiting", async () => {
    const w = wiring();
    const s = await w.bus.store.upsertSubscription(
      { conversationId: "c1", topic: "job.exited", resource: "job:j1", kind: "linked", filter: {}, delivery: "inbox", once: false, createdBy: "implicit" },
      0,
    );
    await w.bus.publish({ topic: "job.exited", source: "background job", resource: "job:j1", conversationId: "c1", title: "Job j1 finished", body: "exit 0" });
    await w.bus.pump();
    const r = await handleSubscribe(w, "c1", { topic: "job.exited", resource: "job:j1", timeout: "30m" });
    expect(text(r)).toContain("Already arrived");
    expect(text(r)).toContain("Job j1 finished");
    expect((await w.bus.store.getSubscription("c1", s.id))?.deadlineAt).toBeUndefined();
  });

  it("lists topics and subscriptions, unsubscribes, and reads the inbox", async () => {
    const w = wiring();
    await handleSubscribe(w, "c1", { topic: "job.exited", resource: "job:j1", delivery: "inbox" });
    const listed = text(await handleListSubscriptions(w, "c1"));
    expect(listed).toContain("github.push");
    expect(listed).toMatch(/sub_\w+: job.exited on job:j1/);
    await w.bus.publish({ topic: "job.exited", source: "background job", resource: "job:j1", conversationId: "c1", title: "Job j1 finished", body: "exit 0" });
    await w.bus.pump();
    expect(text(await handleListNotifications(w, "c1", {}))).toContain("Job j1 finished");
    expect(text(await handleListNotifications(w, "c1", {}))).toBe("No unread notifications.");
    const id = /(sub_\w+)/.exec(listed)![1];
    expect(text(await handleUnsubscribe(w, "c1", { id }))).toBe(`Unsubscribed ${id}.`);
    expect((await handleUnsubscribe(w, "c1", { id })).isError).toBe(true);
  });

  it("mutes an implicit subscription instead of removing it, and subscribe turns it back on", async () => {
    const w = wiring();
    const s = await w.bus.store.upsertSubscription(
      { conversationId: "c1", topic: "job.exited", resource: "job:j1", kind: "linked", filter: {}, delivery: "wake", once: true, createdBy: "implicit" },
      0,
    );
    expect(text(await handleUnsubscribe(w, "c1", { id: s.id }))).toMatch(/^Muted /);
    expect((await w.bus.store.getSubscription("c1", s.id))?.delivery).toBe("off");
    expect(text(await handleListSubscriptions(w, "c1"))).toContain("muted");
    await handleSubscribe(w, "c1", { topic: "job.exited", resource: "job:j1" });
    expect((await w.bus.store.getSubscription("c1", s.id))?.delivery).toBe("wake");
  });

  it("caps the blocking wait at 30m and points at subscribe", async () => {
    const w = wiring();
    const r = await handleWaitForNotification(w, "c1", { timeout: "1h" });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("subscribe");
  });

  it("explains a cancelled wait", async () => {
    const w = wiring();
    const waiting = handleWaitForNotification(w, "c1", {});
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    w.bus.messageArrived("c1");
    expect(text(await waiting)).toBe("Wait cancelled: a new message arrived; it follows this result.");
  });
});
