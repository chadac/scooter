/** useSidebarSearch: the sidebar's search box as a test contrib views can apply. */

import { describe, it, expect, beforeEach } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { sessionStore } from "../sessions.js";
import { useSidebarSearch, type ViewConversation, type ViewLink } from "./views.js";

const conv = (title: string, links: ViewLink[] = []) => ({ id: title, title, links }) as unknown as ViewConversation;
const CONVS = [
  conv("Fix flaky broker test", [
    { source: "github", resourceType: "pull_request", url: "https://github.com/org/app/pull/203", title: "org/app #203" },
  ] as ViewLink[]),
  conv("Investigate outage"),
];

// Renders the ids the hook keeps, or "all" while the search is empty.
function Probe() {
  const test = useSidebarSearch();
  return createElement("p", null, test ? CONVS.filter(test).map((c) => c.id).join("|") : "all");
}
const render = () => renderToStaticMarkup(createElement(Probe));

beforeEach(() => sessionStore.setQuery(""));

describe("useSidebarSearch", () => {
  it("is null while the search box is empty or blank", () => {
    expect(render()).toBe("<p>all</p>");
    sessionStore.setQuery("   ");
    expect(render()).toBe("<p>all</p>");
  });

  it("matches titles case-insensitively", () => {
    sessionStore.setQuery("OUTAGE");
    expect(render()).toBe("<p>Investigate outage</p>");
  });

  it("matches linked resources' names and urls", () => {
    sessionStore.setQuery("org/app #203");
    expect(render()).toBe("<p>Fix flaky broker test</p>");
    sessionStore.setQuery("pull/203");
    expect(render()).toBe("<p>Fix flaky broker test</p>");
  });

  it("keeps nothing when nothing matches", () => {
    sessionStore.setQuery("nope");
    expect(render()).toBe("<p></p>");
  });
});
