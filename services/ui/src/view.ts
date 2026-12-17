/**
 * Top-level view and settings routing: a small useSyncExternalStore store (the app has
 * no router) that also owns the settings path so settings has bookmarkable URLs.
 *
 *   /                     -> chat
 *   /home                 -> Home ("My work"); the phone's landing screen
 *   /chats                -> the chat list as its own screen (phone); chat elsewhere
 *   /you                  -> You: account, theme, settings sections (phone)
 *   /settings             -> settings, first tab
 *   /settings/<tab>       -> settings, that tab (built-in or contrib; see resolveTab)
 *   /approvals            -> Needs attention too, so old links still land
 *   /attention            -> the Needs attention page
 *   /<view>[/<path>]      -> a contrib view from the manifest (`ui.views`), reading `path`
 *
 * Navigation uses history.pushState and listens to popstate so Back/Forward work, and
 * nginx serves the SPA with `try_files $uri $uri/ /index.html` so a hard refresh on a
 * deep link re-derives the tab from the path.
 */

import { useSyncExternalStore } from "react";

import { contribViews } from "./contribManifest.js";

export type View = "chat" | "home" | "chats" | "you" | "settings" | "attention" | "contrib";

/** Views with a fixed one-segment path. */
const FIXED: Partial<Record<string, View>> = { home: "home", chats: "chats", you: "you", attention: "attention", approvals: "attention" };

/** Where the app is; `viewId` and `viewPath` are set only on a contrib view. */
export interface Route {
  view: View;
  tab: SettingsTab;
  viewId?: string;
  viewPath?: string;
}

/** Sidebar sections in display order; mirrored in contrib/submodule.nix. */
export const SETTINGS_SECTIONS = [
  { id: "appearance", label: "Appearance" },
  { id: "sandbox", label: "Workspace Customization" },
  { id: "identity", label: "Identity" },
  { id: "integrations", label: "Integrations" },
  { id: "admin", label: "Admin" },
] as const;

export type SettingsSection = (typeof SETTINGS_SECTIONS)[number]["id"];

export const isSettingsSection = (v: string): v is SettingsSection => SETTINGS_SECTIONS.some((s) => s.id === v);

/** The Workspace Customization section's id, kept so contrib configs still match. */
const CUSTOMIZATION = "sandbox";

/** The built-in settings tabs; `id` is the URL segment and `order` places them among
 *  contrib tabs (contrib/README.md tells contribs to pick around these). */
export const SETTINGS_TABS = [
  { id: "appearance", label: "Theme", section: "appearance", order: 10 },
  { id: "skills", label: "Skills", section: CUSTOMIZATION, order: 10 },
  { id: "hooks", label: "Hooks", section: CUSTOMIZATION, order: 30 },
  { id: "tasks", label: "Scheduled Tasks", section: CUSTOMIZATION, order: 50 },
  { id: "keep-awake", label: "Keep Awake", section: CUSTOMIZATION, order: 60 },
  { id: "claude", label: "Bring Your Own Claude", section: "integrations", order: 30 },
  { id: "users", label: "Users", section: "admin", order: 10 },
  { id: "roles", label: "Roles", section: "admin", order: 20 },
] as const satisfies readonly { id: string; label: string; section: SettingsSection; order: number }[];

export type BuiltinTab = (typeof SETTINGS_TABS)[number]["id"];

/** A settings tab id: a built-in, or a contrib tab from the runtime manifest. A string
 *  because contrib tabs are only known once the manifest has loaded. */
export type SettingsTab = string;

export const DEFAULT_TAB: BuiltinTab = "appearance";

/** Every tab id, built-in or contrib, is a URL slug (contrib/settings-tabs.nix). */
const TAB_SLUG = /^[a-z][a-z0-9-]*$/;

/** Old tab ids mapped to their replacement tab. */
const TAB_ALIASES: Readonly<Record<string, BuiltinTab>> = { admin: "roles" };

export const isBuiltinTab = (v: string): v is BuiltinTab => SETTINGS_TABS.some((t) => t.id === v);

/** Parse a pathname into the view and tab. A slug-shaped segment is kept as-is even if it
 *  is not a built-in, since it may be a contrib tab; resolveTab decides once the manifest
 *  is in. Anything else falls back to the default tab. A first segment naming one of
 *  `views` is that contrib view, and the rest of the path is its own. */
export function parsePath(pathname: string, views: readonly string[] = Object.keys(contribViews())): Route {
  const parts = pathname.split("/").filter(Boolean);
  const fixed = parts[0] ? FIXED[parts[0]] : undefined;
  if (fixed) return { view: fixed, tab: DEFAULT_TAB };
  if (parts[0] && views.includes(parts[0])) {
    return { view: "contrib", tab: DEFAULT_TAB, viewId: parts[0], viewPath: parts.slice(1).join("/") };
  }
  if (parts[0] !== "settings") return { view: "chat", tab: DEFAULT_TAB };
  const seg = parts[1] ?? "";
  return { view: "settings", tab: TAB_ALIASES[seg] ?? (TAB_SLUG.test(seg) ? seg : DEFAULT_TAB) };
}

/** One row of the settings sidebar. `contrib` is set for a contrib tab. */
export interface TabRow {
  id: SettingsTab;
  label: string;
  section: SettingsSection;
  order: number;
  contrib?: string;
}

/** The `scooter.roles` role that sees the Users and Roles tabs. */
export const ADMIN_ROLE = "admin";

/** Built-in tabs only admins see. */
const ADMIN_TABS: ReadonlySet<string> = new Set(["users", "roles"]);

const sectionRank = (s: SettingsSection) => SETTINGS_SECTIONS.findIndex((x) => x.id === s);

/** The sidebar: built-ins plus the manifest's contrib tabs, by section, `order`, then id.
 *  A contrib tab can never shadow a built-in or sit in Admin or an unknown section (the
 *  eval refuses each; this is the backstop). Admin-only tabs appear only when `isAdmin`;
 *  the agent-host refuses their APIs anyway. */
export function settingsTabList(
  contribTabs: Record<string, { contrib: string; label: string; section?: string; order: number }>,
  isAdmin = false,
): TabRow[] {
  const rows: TabRow[] = SETTINGS_TABS.filter((t) => isAdmin || !ADMIN_TABS.has(t.id)).map((t) => ({
    id: t.id,
    label: t.label,
    section: t.section,
    order: t.order,
  }));
  for (const [id, t] of Object.entries(contribTabs)) {
    if (isBuiltinTab(id) || t.section === undefined || !isSettingsSection(t.section) || t.section === "admin") continue;
    rows.push({ id, label: t.label, section: t.section, order: t.order, contrib: t.contrib });
  }
  return rows.sort(
    (a, b) =>
      sectionRank(a.section) - sectionRank(b.section) || a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

/** The sidebar's rows grouped under their sections, skipping empty sections. */
export function settingsSections(rows: readonly TabRow[]): { id: SettingsSection; label: string; tabs: TabRow[] }[] {
  return SETTINGS_SECTIONS.map((s) => ({ id: s.id, label: s.label, tabs: rows.filter((r) => r.section === s.id) })).filter(
    (s) => s.tabs.length > 0,
  );
}

/** The tab to show for a parsed id: itself if it is in the list, its parent if it is drawn
 *  inside one, else the default (a stale bookmark, a renamed tab, or a contrib this
 *  deployment does not ship). */
export function resolveTab(
  tab: SettingsTab,
  list: readonly TabRow[],
  contribTabs: Record<string, { parent?: string }> = {},
): SettingsTab {
  const target = isBuiltinTab(tab) ? tab : (contribTabs[tab]?.parent ?? tab);
  return list.some((t) => t.id === target) ? target : DEFAULT_TAB;
}

/** The contrib tabs drawn inside built-in tab `parent`, by `order`, then id. Never inside
 *  Admin, whose APIs only admins may call. */
export function nestedTabIds(
  contribTabs: Record<string, { parent?: string; order: number }>,
  parent: SettingsTab,
): string[] {
  if (!isBuiltinTab(parent) || ADMIN_TABS.has(parent)) return [];
  return Object.entries(contribTabs)
    .filter(([id, t]) => t.parent === parent && !isBuiltinTab(id))
    .sort(([a, x], [b, y]) => x.order - y.order || (a < b ? -1 : a > b ? 1 : 0))
    .map(([id]) => id);
}

/** The URL for a route — the single place paths are constructed. */
export function pathFor(view: View, tab: SettingsTab = DEFAULT_TAB, viewId?: string, viewPath = ""): string {
  if (view === "contrib" && viewId) return viewPath ? `/${viewId}/${viewPath}` : `/${viewId}`;
  if (view === "home" || view === "chats" || view === "you" || view === "attention") return `/${view}`;
  return view === "settings" ? `/settings/${tab}` : "/";
}

/** Rewrite a retired tab's URL to its replacement, adding no history entry. */
function replaceAliasUrl() {
  const loc = globalThis.location;
  const [first, seg = ""] = (loc?.pathname ?? "").split("/").filter(Boolean);
  const tab = first === "settings" ? TAB_ALIASES[seg] : undefined;
  if (!tab) return;
  const url = new URL(loc.href);
  url.pathname = pathFor("settings", tab);
  globalThis.history.replaceState(null, "", url);
}

replaceAliasUrl();
let state: Route = parsePath(globalThis.location?.pathname ?? "/");
let snapshot = state; // stable reference for useSyncExternalStore
const listeners = new Set<() => void>();
const emit = () => {
  snapshot = state;
  listeners.forEach((l) => l());
};

const same = (a: Route, b: Route) =>
  a.view === b.view && a.tab === b.tab && a.viewId === b.viewId && a.viewPath === b.viewPath;

/** Apply a state change and push it to the URL; `replace` rewrites the current entry instead. */
function go(next: Route, replace = false) {
  if (same(next, state)) return;
  // A chat opened from a view (a board's "Open in chat") marks its entry, so the phone's
  // back button returns there rather than to Chats.
  const fromView = !replace && next.view === "chat" && state.view === "contrib";
  state = next;
  const url = new URL(globalThis.location.href);
  url.pathname = pathFor(next.view, next.tab, next.viewId, next.viewPath);
  // Preserving ?thread= means Back to chat restores the same conversation.
  if (replace) globalThis.history.replaceState(globalThis.history.state, "", url);
  // `inApp` marks an entry this app pushed, so Back has somewhere in the app to go.
  else globalThis.history.pushState({ inApp: true, fromView }, "", url);
  emit();
}

/** A view path without leading or trailing slashes. */
const trimSlashes = (p: string) => p.split("/").filter(Boolean).join("/");

export const viewStore = {
  /** Switch the top-level view; settings lands on the default tab. */
  set(v: View) {
    go({ view: v, tab: v === "settings" ? DEFAULT_TAB : state.tab });
  },
  /** Switch view without a history entry (a landing redirect). */
  replace(v: View) {
    go({ view: v, tab: state.tab }, true);
  },
  /** Open settings on a specific tab. */
  setTab(tab: SettingsTab) {
    go({ view: "settings", tab });
  },
  /** Open a contrib view, at `path` within it. */
  openView(viewId: string, path = "") {
    go({ view: "contrib", tab: state.tab, viewId, viewPath: trimSlashes(path) });
  },
  get(): View {
    return state.view;
  },
  /** Back to the previous page in the app, else to `fallback` (a deep link has none).
   *  The open chat goes back only to the view it was opened from, else to Chats. */
  back(fallback: View = "home") {
    const entry = globalThis.history.state as { inApp?: boolean; fromView?: boolean } | null;
    const chat = state.view === "chat";
    if (chat ? entry?.fromView : entry?.inApp) globalThis.history.back();
    else this.set(chat ? "chats" : fallback);
  },
  getTab(): SettingsTab {
    return state.tab;
  },
  /** Re-derive from the current URL — for popstate (Back/Forward), and once the manifest
   *  has named the contrib views. */
  syncFromUrl() {
    replaceAliasUrl();
    const next = parsePath(globalThis.location?.pathname ?? "/");
    if (same(next, state)) return;
    state = next;
    emit();
  },
  subscribe(cb: () => void) {
    listeners.add(cb);
    return () => listeners.delete(cb);
  },
};

// Browser Back/Forward must move between chat and settings tabs.
globalThis.addEventListener?.("popstate", () => viewStore.syncFromUrl());

function subscribe(cb: () => void) {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function useView(): View {
  return useSyncExternalStore(subscribe, () => snapshot.view, () => snapshot.view);
}

export function useSettingsTab(): SettingsTab {
  return useSyncExternalStore(subscribe, () => snapshot.tab, () => snapshot.tab);
}

/** The whole route, for a contrib view's id and path. */
export function useRoute(): Route {
  return useSyncExternalStore(subscribe, () => snapshot, () => snapshot);
}
