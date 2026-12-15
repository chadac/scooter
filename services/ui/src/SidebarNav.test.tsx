/** The sidebar's nav: listed views in order, Settings last, the active link and badges. */

import { describe, it, expect } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { NavBadge, SidebarNavView, navViews } from "./SidebarNav.js";
import type { ContribView } from "./contribTypes.js";

const view = (label: string, order: number, extra: Partial<ContribView> = {}): ContribView => ({
  contrib: "demo",
  label,
  order,
  entry: "demo/ui/View.tsx",
  switcher: true,
  ...extra,
});

const VIEWS = {
  zeta: view("Zeta", 100),
  alpha: view("Alpha", 100),
  first: view("First", 10),
  hidden: view("Hidden", 1, { switcher: false }),
};

describe("navViews", () => {
  it("lists switcher views by order, then id", () => {
    expect(navViews(VIEWS).map(([id]) => id)).toEqual(["first", "alpha", "zeta"]);
  });
});

describe("SidebarNavView", () => {
  const html = (current?: string, views: Record<string, ContribView> = VIEWS) =>
    renderToStaticMarkup(createElement(SidebarNavView, { views, current }));

  it("draws a link per listed view, then Needs attention, Approvals and Settings", () => {
    const out = html();
    const order = ["nav-view-first", "nav-view-alpha", "nav-view-zeta", "nav-attention", "nav-approvals", "nav-settings"].map((t) => out.indexOf(t));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(out).not.toContain("nav-view-hidden");
  });

  it("marks only the current link", () => {
    const out = html("alpha");
    expect(out.match(/aria-current="page"/g)).toHaveLength(1);
    expect(out).toMatch(/data-testid="nav-view-alpha"[^>]*aria-current="page"/);
    expect(html("settings")).toMatch(/data-testid="nav-settings"[^>]*aria-current="page"/);
    expect(html("approvals")).toMatch(/data-testid="nav-approvals"[^>]*aria-current="page"/);
    expect(html("attention")).toMatch(/data-testid="nav-attention"[^>]*aria-current="page"/);
  });

  it("keeps Settings and drops the views anchor when no view is listed", () => {
    const out = html(undefined, {});
    expect(out).toContain("nav-settings");
    expect(out).not.toContain('data-tour="nav.views"');
  });
});

describe("NavBadge", () => {
  const badge = (count: number) => renderToStaticMarkup(createElement(NavBadge, { count }));

  it("shows a positive count, capped at 99+", () => {
    expect(badge(3)).toContain(">3<");
    expect(badge(120)).toContain(">99+<");
  });

  it("draws nothing at zero", () => {
    expect(badge(0)).toBe("");
    expect(badge(-1)).toBe("");
  });
});
