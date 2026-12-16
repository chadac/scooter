/** The skills.source card's shape check and source links. */

import { describe, expect, it } from "vitest";

import { sourceChangeOf, sourceUrl } from "./SourceCard.js";

describe("sourceChangeOf", () => {
  it("reads an add, a change and a removal", () => {
    const base = { kind: "github", spec: "anthropics/skills", summary: "s" };
    expect(sourceChangeOf({ ...base, op: "put", skills: [], before: null })?.before).toBeNull();
    expect(sourceChangeOf({ ...base, op: "put", skills: ["pdf"], before: [] })?.skills).toEqual(["pdf"]);
    expect(sourceChangeOf({ ...base, op: "remove", skills: [], before: ["pdf"] })?.op).toBe("remove");
  });
  it.each([
    null,
    {},
    { op: "put", kind: "github", spec: "", summary: "s", skills: [] },
    { op: "put", kind: "github", spec: "a/b", summary: "s", skills: [1] },
    { op: "remove", kind: "github", spec: "a/b", summary: "s", skills: [], before: null },
  ])("refuses %j", (d) => {
    expect(sourceChangeOf(d)).toBeNull();
  });
});

describe("sourceUrl", () => {
  it.each([
    ["github", "anthropics/skills", "https://github.com/anthropics/skills"],
    ["github", "anthropics/skills/skills@main", "https://github.com/anthropics/skills/tree/main/skills"],
    ["github", "https://github.com/a/b/", "https://github.com/a/b"],
    ["skills.sh", "vercel-labs/agent-skills", "https://skills.sh/vercel-labs/agent-skills"],
    ["skills.sh", "@scope/pkg#tag", null],
  ])("%s %s", (kind, spec, url) => {
    expect(sourceUrl(kind, spec)).toBe(url);
  });
});
