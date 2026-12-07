/**
 * The linked-resources panel's collapse default.
 *
 * SSR render of the pure `LinkedResourcesPanel`: a short list is expanded, a long
 * one (>= 5) starts collapsed so it cannot crowd out the session list beside it.
 * Clicking the toggle is covered by the Playwright e2e.
 */

import { describe, it, expect } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { LinkedResourcesPanel, AUTO_COLLAPSE_AT } from "./LinkedResources.js";
import type { ConversationLink } from "./client.js";

const links = (n: number): ConversationLink[] =>
  Array.from({ length: n }, (_, i) => ({
    source: "github",
    resourceType: "pull_request",
    url: `https://github.com/example-org/example-app/pull/${i + 1}`,
    title: `example-app #${i + 1}`,
  }));

const render = (n: number) => renderToStaticMarkup(createElement(LinkedResourcesPanel, { links: links(n) }));

describe("LinkedResourcesPanel", () => {
  it("renders nothing when there are no links", () => {
    expect(render(0)).toBe("");
  });

  it("starts expanded below the auto-collapse threshold", () => {
    const html = render(AUTO_COLLAPSE_AT - 1);
    expect(html).toContain('data-testid="linked-resources"');
    expect(html).toContain('aria-expanded="true"');
    expect(html.match(/data-testid="linked-resource"/g) ?? []).toHaveLength(AUTO_COLLAPSE_AT - 1);
  });

  it("starts collapsed at or above the threshold, still showing the count", () => {
    const html = render(AUTO_COLLAPSE_AT);
    expect(html).toContain('data-testid="linked-resources-toggle"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain(`Linked (${AUTO_COLLAPSE_AT})`);
    expect(html).not.toContain('data-testid="linked-resource"');
  });

  it("draws a PR's recorded state in place of the source mark", () => {
    const [open, merged, closed, unknown] = links(4);
    const html = renderToStaticMarkup(
      createElement(LinkedResourcesPanel, {
        links: [{ ...open, state: "open" }, { ...merged, state: "merged" }, { ...closed, state: "closed" }, unknown],
      }),
    );
    expect([...html.matchAll(/data-testid="link-state" data-state="(\w+)"/g)].map((m) => m[1])).toEqual([
      "open",
      "merged",
      "closed",
    ]);
    // No state recorded yet: the link keeps the GitHub mark rather than guessing "open".
    expect(html.match(/data-testid="source-icon"/g) ?? []).toHaveLength(1);
    expect(html).toContain(`title="Merged: ${merged.title}"`);
  });

  it("keeps the source mark for a state it does not know", () => {
    const html = renderToStaticMarkup(createElement(LinkedResourcesPanel, { links: [{ ...links(1)[0], state: "locked" }] }));
    expect(html).not.toContain("link-state");
    expect(html).toContain(`data-testid="source-icon"`);
  });
});
