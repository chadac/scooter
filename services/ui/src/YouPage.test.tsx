/** You: identity, theme mode, every visible settings tab grouped by section, and About. */

import { describe, it, expect, beforeEach } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { YouPage } from "./YouPage.js";
import { sessionStore } from "./sessions.js";
import { SETTINGS_TABS } from "./view.js";

const render = () => renderToStaticMarkup(createElement(YouPage));

beforeEach(() => sessionStore.setCurrentUser({ id: "ada", email: "ada@example.com" }));

describe("YouPage", () => {
  it("names the signed-in user beside their initial", () => {
    const html = render();
    expect(html).toMatch(/data-testid="you-identity"[^>]*>ada@example.com</);
    expect(html).toMatch(/>A<\/span>/);
  });

  it("says so when nobody is signed in", () => {
    sessionStore.setCurrentUser({ id: "", anonymous: true });
    expect(render()).toMatch(/data-testid="you-identity"[^>]*>Not signed in</);
  });

  it("offers light, dark and system, and the About box with the version", () => {
    const html = render();
    for (const m of ["light", "dark", "system"]) expect(html).toContain(`data-testid="you-theme-mode-${m}"`);
    expect(html).toContain('data-testid="you-about"');
    expect(html).toContain('data-testid="about-version"');
  });

  it("lists every non-admin settings tab, and the admin ones only for an admin", () => {
    const admin = new Set(["users", "roles"]);
    let html = render();
    for (const t of SETTINGS_TABS) expect(html.includes(`data-testid="you-tab-${t.id}"`), t.id).toBe(!admin.has(t.id));
    expect(html).not.toContain('data-testid="you-section-admin"');

    sessionStore.setCurrentUser({ id: "ada", email: "ada@example.com", roles: ["admin"] });
    html = render();
    for (const t of SETTINGS_TABS) expect(html, t.id).toContain(`data-testid="you-tab-${t.id}"`);
    expect(html).toContain('data-testid="you-section-admin"');
  });
});
