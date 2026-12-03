/**
 * Skil  it("identityPrompt names goose's sandbox shell and file tools", () => {
    const p = identityPrompt();
    expect(p).toContain("`bash`");
    expect(p).not.toContain("read_image"); to .goosehints assembly: the agent identity and the markdown skills are
 * assembled into a .goosehints file in the conversation cwd, with frontmatter stripped.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { identityPrompt, loadSkills, assembleHints, writeHints } from "../../src/agent/skills.js";

let root: string;
let skillsDir: string;
let cwd: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "skills-"));
  skillsDir = join(root, "skills");
  cwd = join(root, "cwd");
  mkdirSync(skillsDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("agent skills -> .goosehints", () => {
  it("identityPrompt brands the agent (Scooter by default)", () => {
    expect(identityPrompt()).toContain("You are Scooter");
    expect(identityPrompt({ name: "Ziggy" })).toContain("You are Ziggy");
  });

  it("identityPrompt names goose's sandbox shell and file tools", () => {
    const p = identityPrompt();
    expect(p).toContain("`bash`");
    expect(p).not.toContain("read_image");
  });

  it("identityPrompt warns against scanning the whole filesystem + points at run_background (P2)", () => {
    // /nix/store is huge, so the prompt steers to /workspace-scoped searches and run_background for long jobs.
    const p = identityPrompt();
    expect(p).toContain("/workspace");
    expect(p).toMatch(/nix\/store/);
    expect(p).toContain("run_background");
  });

  it("loadSkills reads *.md, sorted; missing dir -> []", () => {
    writeFileSync(join(skillsDir, "b.md"), "B");
    writeFileSync(join(skillsDir, "a.md"), "A");
    writeFileSync(join(skillsDir, "notes.txt"), "ignored");
    const skills = loadSkills(skillsDir);
    expect(skills.map((s) => s.name)).toEqual(["a", "b"]);
    expect(loadSkills(join(root, "nope"))).toEqual([]);
  });

  it("assembleHints includes identity + each skill body, frontmatter stripped", () => {
    const skills = [
      { name: "repo", text: "---\nname: repo\ntriggers:\n- clone\n---\n\nThe main repo is github.com/acme/app. Clone it with `git clone`." },
    ];
    const hints = assembleHints(skills, { name: "Scooter" });
    expect(hints).toContain("You are Scooter");
    expect(hints).toContain("# Skills");
    expect(hints).toContain("The main repo is github.com/acme/app");
    // Frontmatter must not leak into the prompt.
    expect(hints).not.toContain("triggers:");
  });

  it("writeHints drops a .goosehints in cwd and returns the skill count", () => {
    writeFileSync(join(skillsDir, "project.md"), "---\nname: project\n---\n\nClone github.com/example-org/example-app to get started.");
    const n = writeHints(cwd, skillsDir, { name: "Scooter" });

    expect(n).toBe(1);
    const hints = readFileSync(join(cwd, ".goosehints"), "utf8");
    expect(hints).toContain("You are Scooter");
    expect(hints).toContain("Clone github.com/example-org/example-app");
  });

  it("writeHints with no skills still writes the identity prompt", () => {
    const n = writeHints(cwd, skillsDir, { name: "Scooter" });
    expect(n).toBe(0);
    expect(existsSync(join(cwd, ".goosehints"))).toBe(true);
    expect(readFileSync(join(cwd, ".goosehints"), "utf8")).toContain("You are Scooter");
  });
});
