/** Built-in themes: agent-host's ids and tokens match; Warm Paper Dark is AA. */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import builtinThemeIds from "../../agent-host/src/theme/builtin-themes.json";
import builtinTokens from "../../agent-host/src/theme/builtin-tokens.json";
import { BUILTIN_THEMES, WARM_PAPER_DARK } from "./theme.js";

const tokens = WARM_PAPER_DARK.variants[0].tokens;

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [x, y] = [luminance(tokens[a]), luminance(tokens[b])];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

// Hover fills included: text sits on them in menus and the sidebar.
const SURFACES = ["background", "chat", "card", "popover", "header", "sidebar", "secondary", "muted", "accent", "sidebar-accent"];
const TEXT = [
  "foreground",
  "card-foreground",
  "popover-foreground",
  "secondary-foreground",
  "muted-foreground",
  "accent-foreground",
  "sidebar-foreground",
  "sidebar-accent-foreground",
  "brand",
  "status-question",
  "destructive",
  "success",
  "warning",
  // Code highlighting colors tokens with these.
  "chart-1",
  "chart-2",
  "chart-3",
  "chart-4",
  "chart-5",
];

it("ships exactly the themes agent-host and modules/platform.nix reserve", () => {
  expect(BUILTIN_THEMES.map((t) => t.id)).toEqual(builtinThemeIds);
});

describe("agent-host's builtin-tokens.json (what web services get)", () => {
  const css = readFileSync(fileURLToPath(new URL("./globals.css", import.meta.url)), "utf8");
  const block = (re: RegExp) =>
    Object.fromEntries([...(css.match(re)?.[1] ?? "").matchAll(/--([a-z0-9-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]).filter(([k]) => k !== "radius"));
  const light = block(/^:root,\n\.light \{([^}]*)\}/m);
  const dark = { ...light, ...block(/^\.dark \{([^}]*)\}/m) };

  it("matches globals.css", () => {
    expect(Object.keys(light).length).toBeGreaterThan(40);
    expect(builtinTokens.scooter).toEqual({ light, dark });
  });

  it("matches Warm Paper Dark", () => {
    expect(builtinTokens["warm-paper-dark"]).toEqual({ dark: { ...dark, ...tokens } });
  });
});

describe("Warm Paper Dark", () => {
  it("sets every token globals.css's .dark sets, so no Solarized value shows through", () => {
    const css = readFileSync(fileURLToPath(new URL("./globals.css", import.meta.url)), "utf8");
    const dark = css.match(/^\.dark \{([^}]*)\}/m)?.[1] ?? "";
    const names = [...dark.matchAll(/--([a-z0-9-]+):/g)].map((m) => m[1]);
    expect(names.length).toBeGreaterThan(30);
    expect(Object.keys(tokens).sort()).toEqual(names.sort());
  });

  it.each(TEXT.flatMap((fg) => SURFACES.map((bg) => [fg, bg])))("%s on %s clears 4.5:1", (fg, bg) => {
    expect(contrast(fg, bg)).toBeGreaterThanOrEqual(4.5);
  });

  it.each([
    ["primary-foreground", "primary"],
    ["brand-foreground", "brand"],
    ["sidebar-primary-foreground", "sidebar-primary"],
  ])("%s on %s clears 4.5:1", (fg, bg) => {
    expect(contrast(fg, bg)).toBeGreaterThanOrEqual(4.5);
  });

  it.each(["background", "chat", "card", "popover"])("control outlines (input) on %s clear 3:1", (bg) => {
    expect(contrast("input", bg)).toBeGreaterThanOrEqual(3);
  });
});
