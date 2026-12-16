/**
 * The agent and the workspace are separate choices: a fake agent in a cluster still gets
 * a real workspace, while out of a cluster it implies a fake one.
 */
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

describe("fakeWorkspace is independent of the fake AGENT", () => {
  it("IN-CLUSTER: the fake agent runs against a REAL workspace", () => {
    // The k3d platform's configuration.
    process.env.GOOSE_BIN = "fake";
    process.env.KUBERNETES_SERVICE_HOST = "10.43.0.1";
    expect(configFromEnv().fakeWorkspace).toBe(false);
  });

  it("OUT of a cluster: the fake agent still implies a fake workspace", () => {
    // The local e2e stack has no k8s at all.
    process.env.GOOSE_BIN = "fake";
    expect(configFromEnv().fakeWorkspace).toBe(true);
  });

  it("FAKE_WORKSPACE=1 forces a fake workspace anywhere, cluster or not", () => {
    process.env.FAKE_WORKSPACE = "1";
    process.env.KUBERNETES_SERVICE_HOST = "10.43.0.1";
    expect(configFromEnv().fakeWorkspace).toBe(true);
  });

  it("a REAL agent in a cluster gets a real workspace", () => {
    process.env.KUBERNETES_SERVICE_HOST = "10.43.0.1";
    expect(configFromEnv().fakeWorkspace).toBe(false);
  });
});
