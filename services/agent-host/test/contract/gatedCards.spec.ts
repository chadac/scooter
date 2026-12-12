import { describe, it, expect } from "vitest";

import { parseGatedCardKinds } from "../../src/agent/gatedCards.js";

describe("parseGatedCardKinds", () => {
  it("reads a list of kinds, and nothing when unset", () => {
    expect([...parseGatedCardKinds('["settings.show"]')]).toEqual(["settings.show"]);
    expect(parseGatedCardKinds(undefined).size).toBe(0);
  });

  it("throws on anything else, so a gated kind is never let through by a typo", () => {
    expect(() => parseGatedCardKinds("{")).toThrow();
    expect(() => parseGatedCardKinds('{"settings.show": ["sealed"]}')).toThrow(/list/);
  });
});
