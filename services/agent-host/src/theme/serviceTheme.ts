/** The viewer's theme at `<prefix>/_scooter/theme.{json,css}` for services. */
import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import type { UserContext } from "../auth/identity.js";
import builtinTokens from "./builtin-tokens.json" with { type: "json" };
import { BUILTIN_THEME_ID, loadDefaultThemeId, loadThemes, type Appearance, type Theme } from "./themes.js";
import type { ThemeMode, UserTheme, UserThemeStore } from "./userThemeStore.js";

type Tokens = Record<string, string>;
type Variants = Partial<Record<Appearance, Tokens>>;

/** Built-in themes' tokens; services/ui tests keep it matching globals.css. */
const BUILTIN: Readonly<Record<string, Variants>> = builtinTokens;

export interface ServiceTheme {
  themeId: string;
  mode: ThemeMode;
  /** The one appearance a single-variant theme has; it overrides `mode`. */
  fixed?: Appearance;
  /** Complete tokens per appearance, built-ins merged in. */
  variants: Variants;
}

/** The theme `choice` names, else the deployment default, else the built-in. */
export function resolveServiceTheme(themes: readonly Theme[], defaultId: string, choice: UserTheme | undefined): ServiceTheme {
  const known = (id: string | undefined) => id !== undefined && (id in BUILTIN || themes.some((t) => t.id === id));
  const themeId = [choice?.themeId, defaultId].find(known) ?? BUILTIN_THEME_ID;
  const variants: Variants = {};
  const custom = themes.find((t) => t.id === themeId);
  if (custom) {
    // Deployment tokens override the built-in's of that appearance.
    for (const v of custom.variants) variants[v.appearance] = withTerminal({ ...BUILTIN[BUILTIN_THEME_ID][v.appearance], ...v.tokens });
  } else {
    for (const [a, tokens] of Object.entries(BUILTIN[themeId]) as [Appearance, Tokens][]) variants[a] = withTerminal({ ...tokens });
  }
  const appearances = Object.keys(variants) as Appearance[];
  return {
    themeId,
    mode: choice?.mode ?? "system",
    ...(appearances.length === 1 ? { fixed: appearances[0] } : {}),
    variants,
  };
}

/** The terminal's own surface and ink, defaulting to the page's. */
function withTerminal(tokens: Tokens): Tokens {
  tokens["terminal-background"] ??= tokens.background;
  tokens["terminal-foreground"] ??= tokens.foreground;
  return tokens;
}

/** `--scooter-*` properties on :root; a `system` choice switches on prefers-color-scheme. */
export function serviceThemeCss(theme: ServiceTheme): string {
  const block = (a: Appearance) => {
    const decls = Object.entries(theme.variants[a] ?? {}).map(([k, v]) => `--scooter-${k}:${v};`);
    return `:root{color-scheme:${a};${decls.join("")}}`;
  };
  const pinned = theme.fixed ?? (theme.mode === "system" ? undefined : theme.mode);
  if (pinned) return `${block(pinned)}\n`;
  return `${block("light")}\n@media (prefers-color-scheme: dark){${block("dark")}}\n`;
}

export interface ServiceThemeDeps {
  /** The scooter.ui.themes mount. */
  themesDir: string;
  /** Absent: every viewer gets the default theme in `system` mode. */
  userThemes?: UserThemeStore;
  warn: (msg: string) => void;
}

/** The theme `user` picked; anonymous viewers get the default. */
export async function loadServiceTheme(deps: ServiceThemeDeps, user: UserContext | undefined): Promise<ServiceTheme> {
  const themes = await loadThemes(deps.themesDir, deps.warn);
  const defaultId = await loadDefaultThemeId(deps.themesDir, themes, deps.warn);
  const choice = user && !user.anonymous ? await deps.userThemes?.get(user.id) : undefined;
  return resolveServiceTheme(themes, defaultId, choice);
}

/** The path segment after `_scooter` that each file is served at. */
const FILES: Record<string, { type: string; render: (t: ServiceTheme) => string }> = {
  "/theme.json": { type: "application/json", render: (t) => JSON.stringify(t) },
  "/theme.css": { type: "text/css; charset=utf-8", render: serviceThemeCss },
};

/** Serves GET/HEAD of theme.json or theme.css; else false. */
export async function serveServiceTheme(
  req: IncomingMessage,
  res: ServerResponse,
  rest: string,
  load: () => Promise<ServiceTheme>,
): Promise<boolean> {
  const file = FILES[rest];
  if (!file || (req.method !== "GET" && req.method !== "HEAD")) return false;
  const body = file.render(await load());
  const etag = `"${createHash("sha256").update(body).digest("base64url").slice(0, 22)}"`;
  // Revalidated each load, so UI changes show on next fetch.
  const headers = { "content-type": file.type, "cache-control": "private, no-cache", etag };
  if (req.headers["if-none-match"] === etag) res.writeHead(304, headers).end();
  else res.writeHead(200, headers).end(req.method === "HEAD" ? undefined : body);
  return true;
}
