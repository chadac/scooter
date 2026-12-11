import { describe, expect, it } from "vitest";
import { appearanceOf, themeUrl, type ServiceTheme } from "./appearance";

const both = { light: { background: "#fff" }, dark: { background: "#000" } };
const t = (over: Partial<ServiceTheme>): ServiceTheme => ({ themeId: "x", mode: "system", variants: both, ...over });

describe("appearanceOf", () => {
  it("follows the OS in system mode", () => {
    expect(appearanceOf(t({}), true)).toBe("dark");
    expect(appearanceOf(t({}), false)).toBe("light");
  });
  it("keeps an explicit mode whatever the OS says", () => {
    expect(appearanceOf(t({ mode: "light" }), true)).toBe("light");
    expect(appearanceOf(t({ mode: "dark" }), false)).toBe("dark");
  });
  it("shows a one-variant theme's only appearance", () => {
    expect(appearanceOf(t({ mode: "light", fixed: "dark", variants: { dark: both.dark } }), false)).toBe("dark");
  });
  it("uses the OS when there is no theme", () => {
    expect(appearanceOf(null, true)).toBe("dark");
  });
});

it("finds _scooter beside the service on either host", () => {
  expect(themeUrl("/c/abc/files")).toBe("/c/abc/_scooter/theme.json");
  expect(themeUrl("/files")).toBe("/_scooter/theme.json");
});
