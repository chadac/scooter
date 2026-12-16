/**
 * Tier 1 contract test for provider-split prompts and .claude/skills materialisation.
 * The two providers get different prompts (no goose tool names leak into the SDK's, no
 * system-reminder sentence leaks into goose's), and the SDK gets a .claude/skills tree
 * of SKILL.md symlinks carrying a non-empty description, the field it matches on.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync, existsSync, lstatSync, readlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  skillPayloads,
  identityCore,
  gooseAddendum,
  sdkAddendum,
  goosePrompt,
  sdkPrompt,
  loadSkills,
  writeSkillDir,
  parseFrontmatter,
} from "../../src/agent/skills.js";

let root: string;
let skillsDir: string;
let cwd: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "skilldir-"));
  skillsDir = join(root, "skills");
  cwd = join(root, "cwd");
  mkdirSync(skillsDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** A skill file with frontmatter, as the ConfigMap ships them. */
function writeSkill(name: string, front: string, body: string): void {
  writeFileSync(join(skillsDir, `${name}.md`), `---\n${front}\n---\n\n${body}\n`, "utf8");
}

describe("provider-split prompts", () => {
  it("identityCore brands the agent and names NO provider-specific tool", () => {
    const p = identityCore({ name: "Scooter" });
    expect(p).toContain("Scooter");
    // The leak this split exists to prevent.
    for (const tool of ["run_background"]) {
      expect(p).not.toContain(tool);
    }
  });

  it("identityCore keeps the guardrails that apply to BOTH providers", () => {
    const p = identityCore();
    expect(p).toContain("/workspace");
    expect(p).toMatch(/<title>/);
  });

  it("gooseAddendum carries the goose-only tool caveats", () => {
    const a = gooseAddendum();
    expect(a).toContain("`bash`");
    expect(a).toContain("run_background");
  });

  it("sdkAddendum explains system reminders (a custom prompt replaces the preset)", () => {
    const a = sdkAddendum();
    expect(a.toLowerCase()).toContain("system reminder");
    // It must say reminders come from the application, not the user.
    expect(a.toLowerCase()).toMatch(/not .*messages from the user|application/);
  });

  it("goosePrompt = core + goose addendum, and carries no SDK text", () => {
    const p = goosePrompt();
    expect(p).toContain("run_background");
    expect(p.toLowerCase()).not.toContain("system reminder");
  });

  it("sdkPrompt = core + SDK addendum, and carries no goose tool names", () => {
    const p = sdkPrompt();
    expect(p.toLowerCase()).toContain("system reminder");
    for (const tool of ["run_background"]) {
      expect(p).not.toContain(tool);
    }
  });

  it("sdkPrompt asks for user-facing remarks wrapped in <message>", () => {
    expect(sdkPrompt()).toContain("<message></message>");
  });

  it("sdkPrompt carries NO skill bodies — the SDK discovers them itself", () => {
    writeSkill("scooter-github", "name: scooter-github\ndescription: use the broker for GitHub", "UNIQUE_BODY_MARKER");
    expect(sdkPrompt()).not.toContain("UNIQUE_BODY_MARKER");
  });
});

describe("frontmatter -> description", () => {
  it("parses description and triggers", () => {
    const fm = parseFrontmatter("---\nname: x\ndescription: do a thing\ntriggers:\n- gh pr\n- open a pr\n---\n\nbody\n");
    expect(fm.description).toBe("do a thing");
    expect(fm.triggers).toEqual(["gh pr", "open a pr"]);
  });

  it("prefers an explicit description", () => {
    writeSkill("a", "name: a\ndescription: the explicit one\ntriggers:\n- t1", "body");
    expect(loadSkills(skillsDir)[0].description).toBe("the explicit one");
  });

  it("uses the skill's own prose over its triggers", () => {
    // Triggers are a keyword list, while prose states when the skill applies.
    writeSkill("b", "name: b\ntriggers:\n- gh pr create\n- open a pull request", "# Topic\n\nApplies when doing a specific thing.");
    const d = loadSkills(skillsDir)[0].description;
    expect(d).toContain("Applies when doing a specific thing");
    expect(d).not.toContain("gh pr create");
  });

  it("falls back to the first prose line when both are absent", () => {
    writeSkill("c", "name: c", "# Heading\n\nThe first real sentence.\n\nmore");
    expect(loadSkills(skillsDir)[0].description).toContain("The first real sentence");
  });

  it("is NEVER empty — the SDK drops a skill with no description", () => {
    writeFileSync(join(skillsDir, "d.md"), "", "utf8");
    const d = loadSkills(skillsDir)[0].description;
    expect(d.length).toBeGreaterThan(0);
  });
});

describe("writeSkillDir", () => {
  it("creates .claude/skills/<name>/SKILL.md per skill and returns the count", () => {
    writeSkill("scooter-github", "name: scooter-github\ndescription: gh via broker", "GH BODY");
    writeSkill("scooter-aws", "name: scooter-aws\ndescription: aws via broker", "AWS BODY");
    expect(writeSkillDir(cwd, skillsDir)).toBe(2);
    for (const n of ["scooter-github", "scooter-aws"]) {
      expect(existsSync(join(cwd, ".claude", "skills", n, "SKILL.md"))).toBe(true);
    }
  });

  it("writes a REAL file, not a symlink — the SDK parses frontmatter from it", () => {
    writeSkill("x", "name: x\ndescription: d", "BODY");
    writeSkillDir(cwd, skillsDir);
    const p = join(cwd, ".claude", "skills", "x", "SKILL.md");
    expect(lstatSync(p).isSymbolicLink()).toBe(false);
    expect(readFileSync(p, "utf8")).toContain("BODY");
  });

  it("THE BUG: the description is PROSE, not a trigger keyword dump", () => {
    // A keyword list reads as a topic label, so prefer the skill's own opening sentence saying when it applies.
    writeSkill(
      "scooter-github",
      "name: scooter-github\ntriggers:\n- gh pr create\n- open a pull request",
      "# GitHub from a Scooter sandbox\n\n**Applies when** you are trying to use the `gh` CLI. It is not relevant to ordinary git work.\n\n## Details\n\nUse agent-broker.",
    );
    writeSkillDir(cwd, skillsDir);
    const t = readFileSync(join(cwd, ".claude", "skills", "scooter-github", "SKILL.md"), "utf8");
    const desc = t.split("\n").find((l) => l.startsWith("description:"))!;
    expect(desc).toContain("GitHub from a Scooter sandbox");
    // the skill's own when-to-use sentence, not the trigger list
    expect(desc).toContain("Applies when");
    expect(desc).not.toContain("task involves");
    // markdown emphasis stripped: the description is YAML, not markdown
    expect(desc).not.toContain("**");
    expect(desc).not.toContain("`");
  });

  it("falls back to triggers only when the skill has no usable prose", () => {
    writeSkill("x", "name: x\ntriggers:\n- alpha\n- beta", "# Heading Only");
    writeSkillDir(cwd, skillsDir);
    const t = readFileSync(join(cwd, ".claude", "skills", "x", "SKILL.md"), "utf8");
    const desc = t.split("\n").find((l) => l.startsWith("description:"))!;
    expect(desc).toContain("Heading Only");
    expect(desc).toContain("alpha");
  });

  it("the description is ONE line — a stray newline breaks the YAML", () => {
    writeSkill("x", "name: x\ntriggers:\n- a\n- b", "# Multi\nline\n\nbody");
    writeSkillDir(cwd, skillsDir);
    const t = readFileSync(join(cwd, ".claude", "skills", "x", "SKILL.md"), "utf8");
    // frontmatter holds exactly name + description, no wrapped lines
    expect(t.split("---")[1].trim().split("\n")).toHaveLength(2);
  });

  it("the SKILL.md keeps its frontmatter — the SDK reads description from it", () => {
    writeSkill("x", "name: x\ndescription: the description", "BODY");
    writeSkillDir(cwd, skillsDir);
    const t = readFileSync(join(cwd, ".claude", "skills", "x", "SKILL.md"), "utf8");
    expect(t).toMatch(/^---/);
    expect(t).toContain("description:");
  });

  it("REGRESSION: a source with no description still gets a non-empty one", () => {
    writeSkill(
      "scooter-github",
      "name: scooter-github\ntype: knowledge\ntriggers:\n- gh pr create",
      "# GitHub from a Scooter sandbox\n\nApplies when you use the gh CLI.",
    );
    writeSkillDir(cwd, skillsDir);
    const t = readFileSync(join(cwd, ".claude", "skills", "scooter-github", "SKILL.md"), "utf8");
    const desc = t.split("\n").find((l) => l.startsWith("description:"))!;
    expect(desc).toContain("GitHub from a Scooter sandbox");
    expect(desc).toContain("Applies when you use the gh CLI");
    expect(t).toContain("Applies when you use the gh CLI.");
  });

  it("REGRESSION: an empty-frontmatter source still gets a description", () => {
    writeFileSync(join(skillsDir, "bare.md"), "just a body, no frontmatter\n", "utf8");
    writeSkillDir(cwd, skillsDir);
    const t = readFileSync(join(cwd, ".claude", "skills", "bare", "SKILL.md"), "utf8");
    expect(t).toMatch(/^---/);
    expect(t).toContain("description:");
    expect(t).toContain("just a body");
  });

  it("is idempotent — a second call on the same cwd does not throw", () => {
    writeSkill("x", "name: x\ndescription: d", "BODY");
    expect(writeSkillDir(cwd, skillsDir)).toBe(1);
    expect(writeSkillDir(cwd, skillsDir)).toBe(1);
  });

  it("missing skills dir -> 0, no throw", () => {
    expect(writeSkillDir(cwd, join(root, "nope"))).toBe(0);
  });
});
describe("skillPayloads — what a BYO container receives", () => {
  it("carries the RENDERED SKILL.md, not a path into a pod it cannot read", () => {
    writeSkill(
      "scooter-github",
      "name: scooter-github\ntriggers:\n- gh pr create",
      "# GitHub from a Scooter sandbox\n\nApplies when you use the gh CLI.\n\nUse agent-broker.",
    );
    const [p] = skillPayloads(skillsDir);
    expect(p.name).toBe("scooter-github");
    // frontmatter the container's SDK will parse
    expect(p.content).toMatch(/^---/);
    expect(p.content).toContain("description:");
    expect(p.content).toContain("Applies when you use the gh CLI");
    // and the body, since the container has no other way to get it
    expect(p.content).toContain("Use agent-broker.");
  });

  it("includes every skill in the dir", () => {
    writeSkill("a", "name: a\ndescription: d", "A");
    writeSkill("b", "name: b\ndescription: d", "B");
    expect(skillPayloads(skillsDir).map((p) => p.name).sort()).toEqual(["a", "b"]);
  });

  it("an empty dir yields nothing to send", () => {
    expect(skillPayloads(skillsDir)).toEqual([]);
  });
});


describe("writeSkillDir — rewriting for a newer set", () => {
  it("drops a skill that left the set, so a deploy can retire one", () => {
    writeSkill("keep", "description: k", "K");
    writeSkill("gone", "description: g", "G");
    writeSkillDir(cwd, skillsDir);
    rmSync(join(skillsDir, "gone.md"));
    writeSkillDir(cwd, skillsDir);
    expect(existsSync(join(cwd, ".claude", "skills", "keep", "SKILL.md"))).toBe(true);
    expect(existsSync(join(cwd, ".claude", "skills", "gone"))).toBe(false);
  });
});
