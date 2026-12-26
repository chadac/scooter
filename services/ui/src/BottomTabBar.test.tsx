/** The tab bar: Home, Chats, the first listed view, Needs attention and You, the current one marked. */

import { describe, it, expect } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { BottomTabBarView, tabOf, tabsFor } from "./BottomTabBar.js";

type Current = Parameters<typeof BottomTabBarView>[0]["current"];
const BOARDS = { id: "kanban", label: "Boards" };
const render = (current: Current, waiting = 0, view: typeof BOARDS | null = BOARDS) =>
  renderToStaticMarkup(createElement(BottomTabBarView, { tabs: tabsFor(view ?? undefined), current, waiting }));

describe("BottomTabBar", () => {
  it("draws Home, Chats, Boards, Needs attention and You in order, marking the current tab", () => {
    const html = render("chats");
    expect(html).toMatch(/data-testid="tab-view-kanban"[^>]*>.*Boards</);
    const at = ["tab-home", "tab-chats", "tab-view-kanban", "tab-attention", "tab-you"].map((t) => html.indexOf(`data-testid="${t}"`));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(html).toMatch(/data-testid="tab-chats"[^>]*aria-current="page"/);
    expect(html).not.toMatch(/data-testid="tab-home"[^>]*aria-current/);
  });

  it("counts what is waiting on the user, capped at 99+", () => {
    expect(render("home")).not.toContain("tab-attention-count");
    expect(render("home", 3)).toMatch(/tab-attention-count[^>]*>3</);
    expect(render("home", 120)).toMatch(/tab-attention-count[^>]*>99\+</);
  });

  it("leaves the view tab out when no view is listed", () => {
    expect(render("home", 0, null)).not.toContain("tab-view-");
  });

  it("puts settings under You, the tabbed view under its tab and other views under Home", () => {
    expect(tabOf({ view: "settings" })).toBe("you");
    expect(tabOf({ view: "contrib", viewId: "kanban" }, "kanban")).toBe("view:kanban");
    expect(tabOf({ view: "contrib", viewId: "other" }, "kanban")).toBe("home");
    expect(tabOf({ view: "chat" })).toBe("chats");
    expect(tabOf({ view: "attention" })).toBe("attention");
  });
});
