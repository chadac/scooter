/** The mcpservers.server card's shape check, which sends anything else to the plain card. */

import { describe, expect, it } from "vitest";

import { proposedOf, shown } from "./ProposalCard.js";

const add = { action: "add", name: "fs", summary: "Reads files.", command: "npx -y @x/fs", installed_command: null, changes: [] };

describe("proposedOf", () => {
  it("reads an add", () => {
    expect(proposedOf(add)).toEqual({
      action: "add", name: "fs", summary: "Reads files.", command: "npx -y @x/fs", installedCommand: null, changes: [],
    });
  });
  it("reads a change's diff", () => {
    const changes = [{ field: "spec", before: "@x/fs@1", after: "@x/fs@2" }];
    expect(proposedOf({ ...add, action: "change", installed_command: "npx -y @x/fs@1", changes })?.changes).toEqual(changes);
  });
  it("reads a removal", () => {
    expect(proposedOf({ ...add, action: "remove", command: null, installed_command: "npx -y @x/fs" })?.action).toBe("remove");
  });
  it.each([
    null, {}, { ...add, action: "nuke" }, { ...add, name: "" }, { ...add, summary: 1 },
    { ...add, command: null }, { ...add, action: "remove", command: null },
  ])("refuses %j", (d) => {
    expect(proposedOf(d)).toBeNull();
  });
});

describe("shown", () => {
  it("joins args and names an empty list", () => {
    expect(shown(["--a", "b"])).toBe("--a b");
    expect(shown([])).toBe("(none)");
    expect(shown("npm")).toBe("npm");
  });
});
