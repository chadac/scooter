#!/usr/bin/env node
// check-retired-terms.mjs — fails when a change adds a lowercase "sandbox".
// Compares per-file counts with the base, so older uses still pass.
// Usage: check-retired-terms.mjs [base]  (default $BASE_SHA, then merge-base origin/main)

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

/** Uses that aren't ours to rename, stripped before counting. */
export const ALLOWED = [
  /agent-sandbox/g, // upstream project and image names
  /\bsandbox(es|claims?|templates?|warmpools?)\b(?=["'`/\s,.;:)\]]|$)/g, // CRD resource names
  /\b(sandbox_ref|sandbox_size|last_sandbox|conversations_by_sandbox_ref)\b/g, // DB names kept on purpose
  /\b(nix|build) sandbox\b|nix-(build-)?sandbox\w*|(extra-)?sandbox-(paths|fallback)/g,
  /\bsandbox = (true|false|"relaxed")|settings\.sandbox\b|show sandbox\b|--(no-)?sandbox\b/g,
  /\bsandbox=["{]/g, // HTML iframe attribute
];

/** Released history and this check itself. */
export const SKIPPED = new Set([
  "CHANGELOG.md",
  "scripts/check-retired-terms.mjs",
  "scripts/check-retired-terms.spec.mjs",
]);

const WORD = /sandbox/g;

/** The lines of `text` holding the word once ALLOWED uses are removed. */
export function hits(text) {
  return text.split("\n").flatMap((line, i) => {
    const rest = ALLOWED.reduce((s, re) => s.replace(re, ""), line);
    const n = rest.match(WORD)?.length ?? 0;
    return n ? [{ line: i + 1, text: line.trim(), n }] : [];
  });
}

const count = (text) => hits(text).reduce((a, h) => a + h.n, 0);

/** Changes ({ path, before, after } texts or null) adding the word. */
export function regressions(changes) {
  return changes
    .filter(
      (c) =>
        !SKIPPED.has(c.path) && c.after !== null && !c.after.includes("\0"),
    )
    .map((c) => ({
      ...c,
      added: count(c.after) - (c.before === null ? 0 : count(c.before)),
    }))
    .filter((c) => c.added > 0);
}

const git = (...args) =>
  execFileSync("git", args, {
    encoding: "utf8",
    maxBuffer: 1 << 28,
    stdio: ["ignore", "pipe", "ignore"],
  });
const has = (rev) => {
  try {
    git("cat-file", "-e", `${rev}^{commit}`);
    return true;
  } catch {
    return false;
  }
};

function baseCommit(arg) {
  const want = arg || process.env.BASE_SHA;
  if (!want) {
    try {
      return git("merge-base", "origin/main", "HEAD").trim();
    } catch {
      return null;
    }
  }
  // CI checks out one commit, so fetch the base.
  if (!has(want)) {
    try {
      git("fetch", "--quiet", "--depth=1", "origin", want);
    } catch {
      return null;
    }
  }
  return has(want) ? want : null;
}

function changesSince(base) {
  const rows = git(
    "diff",
    "--name-status",
    "-M",
    "--diff-filter=AMR",
    "-z",
    base,
  ).split("\0");
  const out = [];
  for (let i = 0; i < rows.length - 1;) {
    const status = rows[i++];
    const from = rows[i++];
    const path = status.startsWith("R") ? rows[i++] : from;
    out.push({
      path,
      before: status === "A" ? null : git("show", `${base}:${from}`),
      after: existsSync(path) ? readFileSync(path, "utf8") : null,
    });
  }
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const base = baseCommit(process.argv[2]);
  if (!base) {
    console.log("⏭  retired terms: no base commit to compare against; skipped");
    process.exit(0);
  }
  const bad = regressions(changesSince(base));
  if (!bad.length) {
    console.log("✅ retired terms: no new uses");
    process.exit(0);
  }
  console.log(
    '❌ retired terms: say "workspace" for the per-conversation computer.',
  );
  for (const c of bad) {
    console.log(`  ${c.path}: ${c.added} new`);
    for (const h of hits(c.after))
      console.log(`    ${h.line}: ${h.text.slice(0, 160)}`);
  }
  console.log(
    "  A use that isn't ours (upstream API, Nix's build sandbox) goes in ALLOWED in scripts/check-retired-terms.mjs.",
  );
  process.exit(1);
}
