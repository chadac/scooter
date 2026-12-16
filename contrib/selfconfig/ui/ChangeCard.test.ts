/** The selfconfig.change card's shape check and line diff. */

import { describe, expect, it } from "vitest";

import { changeOf, lineDiff } from "./ChangeCard.js";

const skill = { description: "When in acme/app.", body: "Run make check." };

describe("changeOf", () => {
  it("reads an add, an update and a removal", () => {
    expect(changeOf({ op: "put", name: "acme", summary: "s", after: skill, before: null })?.after).toEqual(skill);
    expect(changeOf({ op: "put", name: "acme", summary: "s", after: skill, before: skill })?.before).toEqual(skill);
    expect(changeOf({ op: "remove", name: "acme", summary: "s", after: null, before: skill })?.op).toBe("remove");
  });
  it.each([
    null,
    {},
    { op: "put", name: "a", summary: "s", after: null },
    { op: "remove", name: "a", summary: "s", before: null },
    { op: "put", name: "", summary: "s", after: skill },
  ])("refuses %j", (d) => {
    expect(changeOf(d)).toBeNull();
  });
});

describe("lineDiff", () => {
  it("keeps common lines and marks the rest", () => {
    expect(lineDiff("a\nb\nc", "a\nx\nc")).toEqual([
      { op: " ", text: "a" },
      { op: "-", text: "b" },
      { op: "+", text: "x" },
      { op: " ", text: "c" },
    ]);
  });
  it("handles additions at the end", () => {
    expect(lineDiff("a", "a\nb").map((l) => l.op)).toEqual([" ", "+"]);
  });
});
