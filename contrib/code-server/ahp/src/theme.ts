/** VS Code settings from the owner's Scooter theme. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

type Appearance = "light" | "dark";
type Tokens = Record<string, string>;

/** agent-host's `_scooter/theme.json` (services/agent-host/src/theme/serviceTheme.ts). */
export interface ServiceTheme {
  themeId: string;
  mode: Appearance | "system";
  fixed?: Appearance;
  variants: Partial<Record<Appearance, Tokens>>;
}

const VSCODE_THEME: Record<Appearance, string> = { light: "Default Light Modern", dark: "Default Dark Modern" };

/** VS Code colour ids, each from a Scooter token. */
const COLORS: Record<string, string> = {
  "editor.background": "background",
  "editor.foreground": "foreground",
  "editor.selectionBackground": "accent",
  "editorWidget.background": "popover",
  "editorGroupHeader.tabsBackground": "sidebar",
  "editorGroup.border": "border",
  "tab.activeBackground": "background",
  "tab.activeForeground": "foreground",
  "tab.inactiveBackground": "sidebar",
  "tab.inactiveForeground": "muted-foreground",
  "tab.border": "border",
  "activityBar.background": "sidebar",
  "activityBar.foreground": "sidebar-foreground",
  "activityBar.border": "sidebar-border",
  "sideBar.background": "sidebar",
  "sideBar.foreground": "sidebar-foreground",
  "sideBar.border": "sidebar-border",
  "sideBarSectionHeader.background": "sidebar",
  "titleBar.activeBackground": "header",
  "titleBar.activeForeground": "foreground",
  "titleBar.border": "border",
  "statusBar.background": "header",
  "statusBar.foreground": "muted-foreground",
  "statusBar.border": "border",
  "panel.background": "background",
  "panel.border": "border",
  "input.background": "card",
  "input.foreground": "foreground",
  "input.border": "input",
  "dropdown.background": "popover",
  "dropdown.border": "border",
  "button.background": "primary",
  "button.foreground": "primary-foreground",
  "button.secondaryBackground": "secondary",
  "button.secondaryForeground": "secondary-foreground",
  "focusBorder": "ring",
  "textLink.foreground": "brand",
  "badge.background": "brand",
  "badge.foreground": "brand-foreground",
  "list.activeSelectionBackground": "accent",
  "list.activeSelectionForeground": "accent-foreground",
  "list.inactiveSelectionBackground": "secondary",
  "list.hoverBackground": "secondary",
  "errorForeground": "destructive",
  "terminal.background": "terminal-background",
  "terminal.foreground": "terminal-foreground",
};
for (const c of ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"]) {
  const name = c.charAt(0).toUpperCase() + c.slice(1);
  COLORS[`terminal.ansi${name}`] = `terminal-${c}`;
  COLORS[`terminal.ansiBright${name}`] = `terminal-bright-${c}`;
}

/** The owner's theme: the conversation's `_scooter/theme.json`, as its owner. */
export async function fetchOwnerTheme(selfUrl: string, conversationId: string, tokenPath: string): Promise<ServiceTheme> {
  const url = `${selfUrl.replace(/\/$/, "")}/c/${encodeURIComponent(conversationId)}/_scooter/theme.json`;
  const token = readFileSync(tokenPath, "utf8").trim();
  const res = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  return (await res.json()) as ServiceTheme;
}

/** The settings that make VS Code's default themes look like `theme`. */
export function themeSettings(theme: ServiceTheme): Record<string, unknown> {
  const customizations: Record<string, Record<string, string>> = {};
  for (const [a, tokens] of Object.entries(theme.variants) as [Appearance, Tokens][]) {
    const colors: Record<string, string> = {};
    for (const [id, token] of Object.entries(COLORS)) if (tokens[token]) colors[id] = tokens[token];
    customizations[`[${VSCODE_THEME[a]}]`] = colors;
  }
  const pinned = theme.fixed ?? (theme.mode === "system" ? undefined : theme.mode);
  return {
    "workbench.colorCustomizations": customizations,
    "window.autoDetectColorScheme": !pinned,
    "workbench.preferredLightColorTheme": VSCODE_THEME[theme.fixed ?? "light"],
    "workbench.preferredDarkColorTheme": VSCODE_THEME[theme.fixed ?? "dark"],
    "workbench.colorTheme": VSCODE_THEME[pinned ?? "light"],
  };
}

/** Merges themeSettings into settings.json; leaves JSONC and other colours alone. */
export function applyTheme(path: string, theme: ServiceTheme, warn: (msg: string) => void = console.error): "written" | "skipped" {
  const raw = existsSync(path) ? readFileSync(path, "utf8") : "";
  let current: Record<string, unknown>;
  try {
    const parsed: unknown = raw.trim() === "" ? {} : JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
    current = parsed as Record<string, unknown>;
  } catch {
    warn(`${path} is not plain JSON; not applying the Scooter theme`);
    return "skipped";
  }
  const next = themeSettings(theme);
  const existing = current["workbench.colorCustomizations"];
  if (typeof existing === "object" && existing !== null && !Array.isArray(existing)) {
    next["workbench.colorCustomizations"] = { ...existing, ...(next["workbench.colorCustomizations"] as object) };
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ ...current, ...next }, null, 2) + "\n");
  return "written";
}
