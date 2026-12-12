// @vitest-environment jsdom
/** Core anchors are marked, reveals go there, only drawn elements count. */

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import CORE from "./anchors.json";
import { applyReveal, findAnchor, revealAnchor } from "./anchors.js";
import { loadContribManifest } from "./contribManifest.js";
import { mobileNav } from "./mobileNav.js";
import { panelTab } from "./panelTab.js";
import { viewStore } from "./view.js";

const UI = join(__dirname, "..");

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : sources(p);
    return /\.tsx$/.test(e.name) && !/\.test\.tsx$/.test(e.name) ? [readFileSync(p, "utf8")] : [];
  });
}

describe("core anchors", () => {
  const code = [...sources(join(UI, "src")), ...sources(join(UI, "components"))].join("\n");

  it.each(Object.keys(CORE))("%s is marked in the app", (id) => {
    // Built-in settings tabs are marked by SettingsPage's template.
    if (id.startsWith("settings.") && id !== "settings.nav") {
      expect(code).toContain("data-tour={`settings.${t.id}`}");
      return;
    }
    // Or passed to a component that sets it, as `anchor="<id>"`.
    expect(code).toMatch(new RegExp(`(data-tour=(\\{[^}]*)?|anchor=)"${id.replace(/\./g, "\\.")}"`));
  });
});

describe("applyReveal", () => {
  const mobile = (on: boolean) =>
    vi.stubGlobal("matchMedia", (q: string) => ({ matches: on, media: q, addEventListener() {}, removeEventListener() {} }));

  beforeEach(() => {
    viewStore.set("chat");
    mobileNav.close();
    panelTab.set("approvals");
  });
  afterEach(() => vi.unstubAllGlobals());

  it("opens a settings tab and a view", () => {
    applyReveal({ route: "settings/ssh", drawer: null, panelTab: null });
    expect([viewStore.get(), viewStore.getTab()]).toEqual(["settings", "ssh"]);
    applyReveal({ route: "chat", drawer: null, panelTab: null });
    expect(viewStore.get()).toBe("chat");
  });

  it("selects the panel tab", () => {
    applyReveal({ route: null, drawer: null, panelTab: "session" });
    expect(panelTab.get()).toBe("session");
  });

  it("opens the drawer only on a narrow screen, and closes one that would cover the target", () => {
    mobile(false);
    applyReveal({ route: "chat", drawer: "sessions", panelTab: null });
    expect(mobileNav.get()).toBe("none");
    mobile(true);
    applyReveal({ route: "chat", drawer: "panel", panelTab: null });
    expect(mobileNav.get()).toBe("panel");
    applyReveal({ route: "chat", drawer: null, panelTab: null });
    expect(mobileNav.get()).toBe("none");
  });
});

describe("findAnchor", () => {
  const place = (el: HTMLElement, rect: Partial<DOMRect>, drawn = true) => {
    el.getBoundingClientRect = () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON() {}, ...rect }) as DOMRect;
    el.checkVisibility = () => drawn;
    return el;
  };
  const mark = (id: string) => {
    const el = document.createElement("div");
    el.setAttribute("data-tour", id);
    document.body.append(el);
    return el;
  };
  const shown = { left: 10, top: 10, right: 60, bottom: 30, width: 50, height: 20 };

  afterEach(() => document.body.replaceChildren());

  it("skips an element that is hidden or off screen, and takes the next one drawn", () => {
    place(mark("settings.ssh"), shown, false);
    place(mark("settings.ssh"), { ...shown, left: -400, right: -350 });
    const third = place(mark("settings.ssh"), shown);
    expect(findAnchor("settings.ssh")).toBe(third);
  });

  it("finds nothing for an id that is not a slug", () => {
    place(mark("x"), shown);
    expect(findAnchor('x"], body, [data-tour="x')).toBeNull();
  });
});

describe("revealAnchor", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("is null for an id the registry does not list", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ anchors: {} }) })));
    await loadContribManifest();
    expect(await revealAnchor("sidebar", 50)).toBeNull();
  });
});
