/**
 * ensureGooseConfig fails loudly on a real deployment: goose keeps its session db
 * under $HOME, so an unset or unwritable $HOME is a broken deployment.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ensureGooseConfig } from "../../src/agent/gooseConfig.js";

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "goose-home-"));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("ensureGooseConfig", () => {
  it("writes a config disabling developer under $HOME/.config/goose", () => {
    ensureGooseConfig(home, { fatal: true });
    const yaml = readFileSync(join(home, ".config", "goose", "config.yaml"), "utf8");
    expect(yaml).toContain("  developer:\n    enabled: false");
    expect(yaml).toContain("  extensionmanager:\n    enabled: false");
    expect(yaml).not.toContain("enabled: true");
  });

  it("THROWS on a real deployment (fatal) when the config dir cannot be written", () => {
    // A file at $HOME/.config makes the write of .config/goose fail with ENOTDIR.
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, ".config"), "not a dir", "utf8");
    expect(() => ensureGooseConfig(home, { fatal: true })).toThrow();
  });

  it("THROWS on a real deployment when home is missing (goose has nowhere for its session db)", () => {
    expect(() => ensureGooseConfig(undefined, { fatal: true })).toThrow(/HOME/i);
  });

  it("does NOT throw on a fake/dev workspace (best-effort) even when the write fails", () => {
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, ".config"), "not a dir", "utf8");
    expect(() => ensureGooseConfig(home, { fatal: false })).not.toThrow();
    // A missing home is a no-op when non-fatal.
    expect(() => ensureGooseConfig(undefined, { fatal: false })).not.toThrow();
  });
});
