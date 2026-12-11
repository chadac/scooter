/** The theme web services read from `_scooter/theme.json` and `.css`. */

import { describe, it, expect } from "vitest";
import { createServer, request, type Server } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import builtinTokens from "../../src/theme/builtin-tokens.json" with { type: "json" };
import builtinThemeIds from "../../src/theme/builtin-themes.json" with { type: "json" };
import { parseTheme } from "../../src/theme/themes.js";
import { loadServiceTheme, resolveServiceTheme, serveServiceTheme, serviceThemeCss, type ServiceTheme } from "../../src/theme/serviceTheme.js";
import { createMemoryUserThemeStore } from "../../src/theme/userThemeStore.js";

const ocean = parseTheme("ocean", {
  name: "Ocean",
  variants: [
    { appearance: "light", tokens: { background: "#eef6ff" } },
    { appearance: "dark", tokens: { background: "#001020", "terminal-red": "#ff5555" } },
  ],
});
const night = parseTheme("night", { name: "Night", variants: [{ appearance: "dark", tokens: { foreground: "#ddeeff" } }] });

describe("resolveServiceTheme", () => {
  it("has tokens for every built-in theme", () => {
    expect(Object.keys(builtinTokens)).toEqual(builtinThemeIds);
  });

  it("gives the built-in in system mode when nothing is chosen", () => {
    const t = resolveServiceTheme([], "scooter", undefined);
    expect(t).toMatchObject({ themeId: "scooter", mode: "system" });
    expect(t.fixed).toBeUndefined();
    expect(t.variants.light?.background).toBe(builtinTokens.scooter.light.background);
    expect(t.variants.dark?.background).toBe(builtinTokens.scooter.dark.background);
  });

  it("defaults the terminal's surface and ink to the page's", () => {
    const dark = resolveServiceTheme([], "scooter", undefined).variants.dark!;
    expect(dark["terminal-background"]).toBe(dark.background);
    expect(dark["terminal-foreground"]).toBe(dark.foreground);
    expect(dark["terminal-red"]).toBe(builtinTokens.scooter.dark["terminal-red"]);
  });

  it("lays a deployment theme over the built-in's tokens", () => {
    const t = resolveServiceTheme([ocean], "scooter", { themeId: "ocean", mode: "dark" });
    expect(t).toMatchObject({ themeId: "ocean", mode: "dark" });
    expect(t.variants.dark).toMatchObject({ background: "#001020", "terminal-background": "#001020", "terminal-red": "#ff5555" });
    expect(t.variants.dark?.foreground).toBe(builtinTokens.scooter.dark.foreground);
  });

  it("pins a single-variant theme's appearance", () => {
    expect(resolveServiceTheme([night], "scooter", { themeId: "night", mode: "light" })).toMatchObject({ fixed: "dark" });
    const wpd = resolveServiceTheme([], "scooter", { themeId: "warm-paper-dark", mode: "system" });
    expect(wpd.fixed).toBe("dark");
    expect(Object.keys(wpd.variants)).toEqual(["dark"]);
  });

  it("falls back to the deployment default, then the built-in, for an unknown pick", () => {
    expect(resolveServiceTheme([ocean], "ocean", { themeId: "gone", mode: "light" }).themeId).toBe("ocean");
    expect(resolveServiceTheme([], "gone", { themeId: "gone", mode: "light" }).themeId).toBe("scooter");
  });
});

describe("serviceThemeCss", () => {
  const theme = resolveServiceTheme([], "scooter", undefined);

  it("switches on prefers-color-scheme in system mode", () => {
    const css = serviceThemeCss(theme);
    expect(css).toContain(`:root{color-scheme:light;--scooter-background:${builtinTokens.scooter.light.background};`);
    expect(css).toContain(`@media (prefers-color-scheme: dark){:root{color-scheme:dark;--scooter-background:${builtinTokens.scooter.dark.background};`);
  });

  it("emits only the chosen or pinned appearance otherwise", () => {
    const dark = serviceThemeCss({ ...theme, mode: "dark" });
    expect(dark).not.toContain("@media");
    expect(dark).toContain("color-scheme:dark;");
    const pinned = serviceThemeCss(resolveServiceTheme([night], "scooter", { themeId: "night", mode: "light" }));
    expect(pinned).toContain("--scooter-foreground:#ddeeff;");
    expect(pinned).not.toContain("color-scheme:light");
  });
});

describe("loadServiceTheme", () => {
  const dir = mkdtempSync(join(tmpdir(), "service-theme-"));
  writeFileSync(join(dir, "ocean.json"), JSON.stringify({ name: "Ocean", variants: ocean.variants }));
  writeFileSync(join(dir, "default"), "ocean\n");
  const warn = () => {};

  it("uses the viewer's own choice", async () => {
    const userThemes = createMemoryUserThemeStore();
    await userThemes.set("alice", { themeId: "warm-paper-dark", mode: "light" });
    const t = await loadServiceTheme({ themesDir: dir, userThemes, warn }, { id: "alice", anonymous: false });
    expect(t).toMatchObject({ themeId: "warm-paper-dark", mode: "light", fixed: "dark" });
  });

  it("gives anonymous viewers, and viewers with no choice, the deployment default", async () => {
    const userThemes = createMemoryUserThemeStore();
    await userThemes.set("anonymous", { themeId: "scooter", mode: "dark" });
    for (const user of [{ id: "anonymous", anonymous: true }, { id: "bob", anonymous: false }, undefined]) {
      expect(await loadServiceTheme({ themesDir: dir, userThemes, warn }, user)).toMatchObject({ themeId: "ocean", mode: "system" });
    }
  });
});

describe("serveServiceTheme", () => {
  const theme = resolveServiceTheme([], "scooter", { mode: "dark" });

  async function get(path: string, headers: Record<string, string> = {}, method = "GET") {
    const server: Server = createServer((req, res) => {
      void serveServiceTheme(req, res, path, async () => theme as ServiceTheme).then((done) => done || res.writeHead(418).end());
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    try {
      return await new Promise<{ status: number; type: string; etag: string; cache: string; body: string }>((resolve, reject) => {
        request({ host: "127.0.0.1", port, path: "/", method, headers }, (res) => {
          let body = "";
          res.on("data", (c) => (body += c));
          res.on("end", () =>
            resolve({
              status: res.statusCode ?? 0,
              type: String(res.headers["content-type"]),
              etag: String(res.headers.etag),
              cache: String(res.headers["cache-control"]),
              body,
            }),
          );
        })
          .on("error", reject)
          .end();
      });
    } finally {
      server.close();
    }
  }

  it("serves theme.json and theme.css, revalidated each load", async () => {
    const json = await get("/theme.json");
    expect(json).toMatchObject({ status: 200, type: "application/json", cache: "private, no-cache" });
    expect(JSON.parse(json.body)).toEqual(theme);
    const css = await get("/theme.css");
    expect(css.type).toBe("text/css; charset=utf-8");
    expect(css.body).toBe(serviceThemeCss(theme));
  });

  it("answers a matching If-None-Match with 304", async () => {
    const { etag } = await get("/theme.json");
    expect((await get("/theme.json", { "if-none-match": etag })).status).toBe(304);
  });

  it("leaves other paths and methods alone", async () => {
    expect((await get("/acp")).status).toBe(418);
    expect((await get("/theme.json", {}, "POST")).status).toBe(418);
  });
});
