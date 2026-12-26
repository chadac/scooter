/** Home: search, My work with counts and each listed view, Starred and Recent rows, and empty states. */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { ContribView } from "./contribTypes.js";

vi.mock("./contribManifest.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./contribManifest.js")>();
  const view = (label: string, order: number, switcher = true): ContribView => ({ contrib: "demo", label, order, switcher, entry: "demo/ui/V.tsx" });
  return { ...real, contribViews: () => ({ boards: view("Boards", 10), hidden: view("Hidden", 1, false) }) };
});

const { HomePage } = await import("./HomePage.js");
const { sessionStore } = await import("./sessions.js");

const NOW = 1_800_000_000_000;
const render = () => renderToStaticMarkup(createElement(HomePage, { now: NOW }));
const count = (html: string, id: string) => html.split(`data-testid="${id}"`).length - 1;

beforeEach(() => {
  globalThis.localStorage?.clear?.();
  sessionStore.setScope("all");
  sessionStore.setStarredKeys(new Set());
});

describe("HomePage", () => {
  it("draws the search field and My work: Conversations, Needs attention, then each listed view", () => {
    const html = render();
    for (const id of ["home-search", "home-work-chats", "home-work-attention", "home-work-boards"]) expect(html, id).toContain(`data-testid="${id}"`);
    expect(html).not.toContain('data-testid="home-work-hidden"');
    const at = ["home-work-chats", "home-work-attention", "home-work-boards"].map((t) => html.indexOf(`data-testid="${t}"`));
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it("shows empty Starred and Recent before any conversation exists", () => {
    const html = render();
    expect(html).toContain('data-testid="home-starred-empty"');
    expect(html).toContain('data-testid="home-recent-empty"');
    expect(html).not.toContain('data-testid="home-work-starred"');
  });

  it("lists recent conversations newest first with their dot, title and age, and the starred ones under Starred", () => {
    sessionStore.mergeFromServer([
      { id: "old", title: "Old chat", lastActivityAt: NOW - 3 * 3600_000, createdAt: 1 },
      { id: "new", title: "New chat today", lastActivityAt: NOW - 5 * 60_000, createdAt: 1, awaitingInputAt: NOW - 60_000 },
    ]);
    sessionStore.setStarredKeys(new Set(["old"]));
    const html = render();
    expect(count(html, "home-recent-row")).toBe(2);
    expect(html.indexOf("New chat today")).toBeLessThan(html.indexOf("Old chat", html.indexOf('data-testid="home-recent"')));
    expect(html).toMatch(/data-testid="home-recent-row"[^>]*data-conversation-id="new"[\s\S]*?data-dot="question"/);
    expect(html).toContain(">5m</time>");
    expect(html).toContain(">3h</time>");
    expect(count(html, "home-starred-row")).toBe(1);
    expect(html).toContain('data-testid="home-work-starred"');
    expect(html).toMatch(/data-testid="home-work-attention-count"[^>]*>1</);
    expect(html).toMatch(/data-testid="home-work-chats-count"[^>]*>2</);
  });
});
