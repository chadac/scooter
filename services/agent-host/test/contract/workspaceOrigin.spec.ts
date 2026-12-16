import { describe, expect, it } from "vitest";

import {
  workspaceLabel,
  workspaceOrigin,
  workspaceOriginsFromEnv,
  servicePrefix,
  serviceUrl,
} from "../../src/proxy/workspaceOrigin.js";

const ID = "5A515E73-860b-49ba-bc3f-6ff8d5fda5ff";
const ORIGINS = { domain: "scooter.example.com", scheme: "https" };

describe("workspace origins", () => {
  it("reads WORKSPACE_DOMAIN with PUBLIC_URL's scheme, and is off without it", () => {
    expect(workspaceOriginsFromEnv({})).toBeUndefined();
    expect(workspaceOriginsFromEnv({ WORKSPACE_DOMAIN: "Scooter.Example.com." })).toEqual(ORIGINS);
    expect(workspaceOriginsFromEnv({ WORKSPACE_DOMAIN: "localtest.me", PUBLIC_URL: "http://localtest.me:8080" }))
      .toEqual({ domain: "localtest.me", scheme: "http" });
  });

  it("labels a conversation by the first 8 hex characters of its id, lowercased", () => {
    expect(workspaceLabel(ID)).toBe("5a515e73");
    expect(workspaceLabel("conv-1")).toBeUndefined();
    expect(workspaceLabel("5a515e7")).toBeUndefined();
  });

  it("builds the service URL on the conversation's own origin", () => {
    expect(workspaceOrigin(ID, ORIGINS)).toBe("https://5a515e73.scooter.example.com");
    expect(serviceUrl(ID, "marimo", ORIGINS)).toBe("https://5a515e73.scooter.example.com/marimo/");
    expect(servicePrefix(ID, ORIGINS)).toBe("");
  });

  it("falls back to the main-host path when off, or when the id can't be a label", () => {
    expect(serviceUrl(ID, "marimo", undefined)).toBe(`/c/${ID}/marimo/`);
    expect(servicePrefix(ID, undefined)).toBe(`/c/${ID}`);
    expect(serviceUrl("conv-1", "files", ORIGINS)).toBe("/c/conv-1/files/");
  });
});
