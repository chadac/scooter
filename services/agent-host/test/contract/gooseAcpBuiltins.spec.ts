// goose runs with no built-ins: its shell and file tools come from the workspace MCP.
import { describe, it, expect, beforeEach, afterEach } from "vitest";

import { configFromEnv } from "../../src/index.js";

const KEYS = ["GOOSE_BIN", "FAKE_WORKSPACE", "KUBERNETES_SERVICE_HOST"] as const;
let saved: Record<string, string | undefined>;

beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
});
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("real goose is launched without built-ins", () => {
  it("runs plain `goose acp`", () => {
    process.env.KUBERNETES_SERVICE_HOST = "10.43.0.1";
    const { agent } = configFromEnv();
    expect(agent.args).toEqual(["acp"]);
  });

  it("keeps a custom GOOSE_BIN", () => {
    process.env.KUBERNETES_SERVICE_HOST = "10.43.0.1";
    process.env.GOOSE_BIN = "/nix/store/xxx/bin/goose";
    const { agent } = configFromEnv();
    expect(agent.command).toBe("/nix/store/xxx/bin/goose");
    expect(agent.args).not.toContain("--with-builtin");
  });
});
