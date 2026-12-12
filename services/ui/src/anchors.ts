/** Named `data-tour` elements an agent may point the user at. */

import { contribAnchors } from "./contribManifest.js";
import type { AnchorReveal, ContribAnchor } from "./contribTypes.js";
import { mobileNav } from "./mobileNav.js";
import { panelTab } from "./panelTab.js";
import { viewStore } from "./view.js";

export type { AnchorReveal, ContribAnchor };

/** The registry by id; empty without a manifest. */
export function anchors(): Record<string, ContribAnchor> {
  return contribAnchors();
}

// Matches the CSS `desk:` cutover, as mobileNav.ts does.
const MOBILE_QUERY = "(max-width: 1199.98px)";
const isMobile = () => globalThis.matchMedia?.(MOBILE_QUERY).matches ?? false;

/** Go where `reveal` says, skipping steps already true. */
export function applyReveal(reveal: AnchorReveal): void {
  const route = reveal.route;
  if (route === "chat") {
    if (viewStore.get() !== "chat") viewStore.set("chat");
  } else if (route === "settings") {
    if (viewStore.get() !== "settings") viewStore.set("settings");
  } else if (route?.startsWith("settings/")) {
    const tab = route.slice("settings/".length);
    if (viewStore.get() !== "settings" || viewStore.getTab() !== tab) viewStore.setTab(tab);
  } else if (route?.startsWith("view/")) {
    viewStore.openView(route.slice("view/".length));
  }
  if (reveal.panelTab) panelTab.set(reveal.panelTab);
  // A drawer left open would cover whatever is not in it.
  if (isMobile()) {
    if (reveal.drawer) mobileNav.open(reveal.drawer);
    else mobileNav.close();
  }
}

// Matches contrib/ui-anchors.nix, so an id is safe inside a selector.
const ANCHOR_ID = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/;

const onScreen = (r: DOMRect) =>
  r.width > 0 && r.height > 0 && r.right > 0 && r.bottom > 0 &&
  r.left < globalThis.innerWidth && r.top < globalThis.innerHeight;

/** The first drawn element marked `id`, scrolled into view. */
export function findAnchor(id: string): HTMLElement | null {
  if (!ANCHOR_ID.test(id)) return null;
  for (const el of document.querySelectorAll<HTMLElement>(`[data-tour="${id}"]`)) {
    if (el.checkVisibility ? !el.checkVisibility() : el.offsetParent === null) continue;
    el.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    if (onScreen(el.getBoundingClientRect())) return el;
  }
  return null;
}

/** Reveal anchor `id`; its element once on screen and still, else null. */
export async function revealAnchor(id: string, timeoutMs = 3000): Promise<HTMLElement | null> {
  const a = anchors()[id];
  if (!a) return null;
  applyReveal(a.reveal);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    // A sliding drawer moves it; wait until it holds still.
    const el = findAnchor(id);
    if (el) {
      const before = el.getBoundingClientRect();
      await new Promise((r) => setTimeout(r, 120));
      const after = el.getBoundingClientRect();
      if (el.isConnected && before.left === after.left && before.top === after.top) return el;
    } else {
      await new Promise((r) => setTimeout(r, 100));
    }
    if (Date.now() >= deadline) return findAnchor(id);
  }
}
