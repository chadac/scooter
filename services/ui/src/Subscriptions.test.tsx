/** The subscriptions panel's counts, labels and empty state. */

import { describe, it, expect } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { SubscriptionsPanel, subscriptionLabel, subscriptionTags } from "./Subscriptions.js";
import type { Subscription } from "./client.js";

const sub = (over: Partial<Subscription> = {}): Subscription => ({
  id: "sub_1",
  topic: "github.*",
  resource: "github:pull_request:chadac-me/scooter#12",
  delivery: "wake",
  once: false,
  createdBy: "implicit",
  ...over,
});

const render = (subscriptions: Subscription[], unread = 0) =>
  renderToStaticMarkup(createElement(SubscriptionsPanel, { subscriptions, unread, onStop: () => {} }));

describe("SubscriptionsPanel", () => {
  it("renders nothing without subscriptions", () => {
    expect(render([])).toBe("");
  });

  it("counts active subscriptions and unread notifications, not muted ones", () => {
    const html = render([sub(), sub({ id: "sub_2", delivery: "off" })], 3);
    expect(html).toContain("Subscriptions (1) · 3 unread");
    expect(html).toContain('aria-expanded="false"');
  });
});

describe("subscription labels", () => {
  it("drops the resource kind", () => {
    expect(subscriptionLabel(sub())).toBe("github.* on chadac-me/scooter#12");
    expect(subscriptionLabel(sub({ topic: "job.exited", resource: "job:j1" }))).toBe("job.exited on job j1");
    expect(subscriptionLabel(sub({ topic: "sandbox.build", resource: "" }))).toBe("sandbox.build");
    expect(subscriptionLabel(sub({ topic: "sandbox.*", resource: "sandbox:self" }))).toBe("sandbox.*");
  });

  it("tags delivery, once, implicit and a pending wait", () => {
    expect(subscriptionTags(sub({ delivery: "off" }))).toEqual(["muted", "auto"]);
    expect(subscriptionTags(sub({ createdBy: "agent", once: true, deadlineAt: 1_800_000 }), 0)).toEqual(["wake", "once", "waiting 30m"]);
  });
});
