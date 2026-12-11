import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { applyTheme, themeSettings, type ServiceTheme } from "../src/theme.js";

const both: ServiceTheme = {
  themeId: "scooter",
  mode: "system",
  variants: {
    light: { background: "#faf8f3", "terminal-red": "#b3261e" },
    dark: { background: "#002b36", "terminal-red": "#dc322f" },
  },
};

describe("themeSettings", () => {
  it("overrides both default themes and follows the OS in system mode", () => {
    const s = themeSettings(both);
    expect(s["window.autoDetectColorScheme"]).toBe(true);
    expect(s["workbench.colorCustomizations"]).toEqual({
      "[Default Light Modern]": { "editor.background": "#faf8f3", "tab.activeBackground": "#faf8f3", "panel.background": "#faf8f3", "terminal.ansiRed": "#b3261e" },
      "[Default Dark Modern]": { "editor.background": "#002b36", "tab.activeBackground": "#002b36", "panel.background": "#002b36", "terminal.ansiRed": "#dc322f" },
    });
  });

  it("pins an explicit mode", () => {
    const s = themeSettings({ ...both, mode: "dark" });
    expect(s["window.autoDetectColorScheme"]).toBe(false);
    expect(s["workbench.colorTheme"]).toBe("Default Dark Modern");
  });

  it("pins a one-variant theme to its appearance whatever the mode", () => {
    const s = themeSettings({ themeId: "wpd", mode: "light", fixed: "dark", variants: { dark: both.variants.dark } });
    expect(s["window.autoDetectColorScheme"]).toBe(false);
    expect(s["workbench.colorTheme"]).toBe("Default Dark Modern");
    expect(Object.keys(s["workbench.colorCustomizations"] as object)).toEqual(["[Default Dark Modern]"]);
  });
});

describe("applyTheme", () => {
  const file = (body?: string) => {
    const f = join(mkdtempSync(join(tmpdir(), "vsc-theme-")), "User", "settings.json");
    if (body !== undefined) {
      applyTheme(f, both); // creates the directory
      writeFileSync(f, body);
    }
    return f;
  };

  it("creates the file", () => {
    const f = file();
    expect(applyTheme(f, both)).toBe("written");
    expect(JSON.parse(readFileSync(f, "utf8"))["workbench.colorTheme"]).toBe("Default Light Modern");
  });

  it("keeps the user's other settings and colour overrides", () => {
    const f = file(JSON.stringify({ "editor.fontSize": 15, "workbench.colorCustomizations": { "[Monokai]": { "editor.background": "#000" } } }));
    applyTheme(f, both);
    const s = JSON.parse(readFileSync(f, "utf8"));
    expect(s["editor.fontSize"]).toBe(15);
    expect(Object.keys(s["workbench.colorCustomizations"])).toEqual(["[Monokai]", "[Default Light Modern]", "[Default Dark Modern]"]);
  });

  it("leaves JSON with comments alone", () => {
    const body = '{\n  // mine\n  "editor.fontSize": 15\n}\n';
    const f = file(body);
    const warnings: string[] = [];
    expect(applyTheme(f, both, (m) => warnings.push(m))).toBe("skipped");
    expect(readFileSync(f, "utf8")).toBe(body);
    expect(warnings).toHaveLength(1);
  });
});
