#!/usr/bin/env node
// ci-scope.mjs — narrows the full tier's contrib tests to the contribs a change touches.
//
// A change whose every file belongs to some contrib (its contrib/<name>/ tree, an e2e
// spec it owns, or its nixos-tests/contrib-<name>.nix) is scoped: the e2e and nixosTest
// jobs run only the tests of those contribs, of the contribs they use, and of the
// contribs that use them. Any other file in the change runs everything.
//
// A contrib uses another when its tree names it: `scooter_contrib_<x>` (Python),
// `scooterContrib.<x>` / `contribs.<x>` (Nix) or a `contrib/<x>/` path. An e2e spec is a
// contrib's when its first line is `// contribs: <name> [<name>…]`; an unmarked spec
// belongs to the platform and runs only in an unscoped run.
//
// The same ownership decides INV-17 (.github/docs/INVARIANTS.md): a change is a
// contrib change or a core change, never both. The files that register a contrib
// (REGISTRATION below) count as neither.
//
// Usage:
//   ci-scope.mjs scope            # writes contribs=<names, space-separated> to $GITHUB_OUTPUT;
//                                 # empty means unscoped. env: GH_TOKEN, GITHUB_REPOSITORY,
//                                 # BASE_SHA, HEAD_SHA (unset: unscoped)
//   ci-scope.mjs specs <name>…    # prints the e2e specs those contribs own, space-separated
//   ci-scope.mjs split            # exit 1 when the change mixes contrib and core files;
//                                 # env as `scope`, else the local branch against origin/main

import { execFileSync } from "node:child_process";
import { appendFileSync, readdirSync, readFileSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";

const E2E_DIR = "test/e2e";

/** The contribs: directories under contrib/ holding a contrib.nix. */
export function contribNames(root = ".") {
  const dir = join(root, "contrib");
  return readdirSync(dir)
    .filter((n) => existsSync(join(dir, n, "contrib.nix")))
    .sort();
}

const REF =
  /scooter_contrib_([a-z0-9_]+)|scooterContrib\.([a-z0-9_-]+)|contribs\.([a-z0-9_-]+)|contrib\/([a-z0-9_-]+)\//g;

/** The contribs in `names` that `text` refers to. */
export function refsIn(text, names) {
  const known = new Set(names);
  const out = new Set();
  for (const m of text.matchAll(REF)) {
    const raw = m[1] ?? m[2] ?? m[3] ?? m[4];
    // Python modules spell a dash as an underscore.
    for (const n of [raw, raw.replaceAll("_", "-")]) if (known.has(n)) out.add(n);
  }
  return out;
}

function* filesUnder(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* filesUnder(p);
    else if (e.isFile()) yield p;
  }
}

/** Each contrib's uses: name -> Set of the other contribs its tree refers to. */
export function contribGraph(root = ".", names = contribNames(root)) {
  const graph = new Map();
  for (const name of names) {
    const uses = new Set();
    for (const f of filesUnder(join(root, "contrib", name))) {
      // Skip binaries and lockfiles; a reference lives in source.
      if (statSync(f).size > 512 * 1024) continue;
      for (const r of refsIn(readFileSync(f, "utf8"), names)) uses.add(r);
    }
    uses.delete(name);
    graph.set(name, uses);
  }
  return graph;
}

/** The contribs a spec's first line claims, or [] for a platform spec. */
export function specContribs(text) {
  const m = /^\/\/ contribs:([^\n]*)/.exec(text);
  return m ? m[1].trim().split(/\s+/).filter(Boolean) : [];
}

/** spec file (repo-relative) -> its contribs, for every spec that claims any. */
export function specOwners(root = ".") {
  const owners = new Map();
  for (const f of readdirSync(join(root, E2E_DIR)).sort()) {
    if (!f.endsWith(".spec.ts")) continue;
    const path = `${E2E_DIR}/${f}`;
    const claimed = specContribs(readFileSync(join(root, path), "utf8"));
    if (claimed.length) owners.set(path, claimed);
  }
  return owners;
}

/** The contribs a changed path belongs to, or null when it is the platform's. */
export function ownersOf(path, names, owners) {
  const known = new Set(names);
  const c = /^contrib\/([^/]+)\//.exec(path);
  if (c) return known.has(c[1]) ? [c[1]] : null;
  const t = /^nixos-tests\/contrib-([^/]+)\.nix$/.exec(path);
  if (t) return known.has(t[1]) ? [t[1]] : null;
  return owners.get(path) ?? null;
}

/** Every node reachable from `start` along `edges`. */
function reach(start, edges) {
  const seen = new Set(start);
  const todo = [...start];
  while (todo.length) {
    for (const next of edges.get(todo.pop()) ?? []) {
      if (!seen.has(next)) {
        seen.add(next);
        todo.push(next);
      }
    }
  }
  return seen;
}

/** The contribs whose tests cover `files`, sorted, or null to run everything. */
export function scope(files, names, graph, owners) {
  if (!files.length) return null;
  const touched = new Set();
  for (const f of files) {
    const o = ownersOf(f, names, owners);
    if (!o) return null;
    for (const n of o) touched.add(n);
  }
  const usedBy = new Map(names.map((n) => [n, new Set()]));
  for (const [n, uses] of graph) for (const u of uses) usedBy.get(u)?.add(n);
  return [...new Set([...reach(touched, graph), ...reach(touched, usedBy)])].sort();
}

/** The e2e specs any of `contribs` owns, sorted. */
export function specsFor(contribs, owners) {
  const want = new Set(contribs);
  return [...owners]
    .filter(([, claimed]) => claimed.some((n) => want.has(n)))
    .map(([path]) => path)
    .sort();
}

/** Files that register a contrib; a contrib change may touch them without becoming core. */
export const REGISTRATION = [/^contrib\/all-modules\.nix$/, /^examples\//, /^\.github\/deployment\//, /^docs\//];

/** INV-17: the contrib and core files of a change when it has both, else null. */
export function split(files, names, owners) {
  const contrib = [];
  const core = [];
  for (const f of files) {
    if (REGISTRATION.some((re) => re.test(f))) continue;
    (ownersOf(f, names, owners) ? contrib : core).push(f);
  }
  return contrib.length && core.length ? { contrib, core } : null;
}

/** The failure a mixed change prints: both halves, and what to do. */
export function renderSplit({ contrib, core }) {
  const list = (files) => files.map((f) => `    ${f}`).join("\n");
  return [
    "INV-17: a PR is a contrib PR or a core PR, never both. This change has both:",
    "  contrib files:",
    list(contrib),
    "  core files:",
    list(core),
    "A contrib PR may also touch the files that register a contrib (contrib/all-modules.nix,",
    "examples/, .github/deployment/, docs/). Land the core change in its own PR first,",
    "motivated in platform terms; see .github/docs/INVARIANTS.md (INV-17).",
  ].join("\n");
}

// ——— the impure half ———————————————————————————————————————————————

/** The compare API lists at most this many files; a longer change runs everything. */
const COMPARE_FILE_CAP = 300;

/** Files changed between BASE_SHA and HEAD_SHA, or null when unknown or truncated. */
async function changedFiles(repo, token) {
  const { BASE_SHA: base, HEAD_SHA: head } = process.env;
  if (!base || !head) return null;
  const res = await fetch(
    `https://api.github.com/repos/${repo}/compare/${base}...${head}`,
    {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
      },
    },
  );
  if (!res.ok) throw new Error(`GitHub compare: ${res.status} ${await res.text()}`);
  const files = (await res.json()).files ?? [];
  if (files.length >= COMPARE_FILE_CAP) return null;
  // A rename moves the old path too.
  return files.flatMap((f) =>
    f.previous_filename ? [f.filename, f.previous_filename] : [f.filename],
  );
}

/** Files the working tree changes since the branch left origin/main, or null without a base. */
function localChangedFiles() {
  const git = (...args) =>
    execFileSync("git", args, { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  try {
    const base = git("merge-base", "origin/main", "HEAD");
    // --no-renames lists a rename's old path too, as the compare API does.
    return git("diff", "--name-only", "--no-renames", base).split("\n").filter(Boolean);
  } catch {
    return null;
  }
}

async function main([cmd, ...args]) {
  const owners = specOwners();
  if (cmd === "specs") {
    process.stdout.write(specsFor(args, owners).join(" "));
    return;
  }
  if (cmd !== "scope" && cmd !== "split")
    throw new Error(`usage: ci-scope.mjs scope | split | specs <name>…`);
  const names = contribNames();
  if (cmd === "split") {
    const files =
      (await changedFiles(process.env.GITHUB_REPOSITORY, process.env.GH_TOKEN)) ??
      localChangedFiles();
    if (!files) {
      console.log("check-pr-split: no base to compare against (or too many files); skipped");
      return;
    }
    const mixed = split(files, names, owners);
    if (mixed) {
      console.error(renderSplit(mixed));
      process.exitCode = 1;
      return;
    }
    console.log(`check-pr-split: ${files.length} changed file(s), not a contrib/core mix`);
    return;
  }
  const files = await changedFiles(process.env.GITHUB_REPOSITORY, process.env.GH_TOKEN);
  const scoped = files && scope(files, names, contribGraph(".", names), owners);
  console.log(
    scoped
      ? `contrib-only change: testing ${scoped.join(" ")}`
      : "the change reaches past the contribs: testing everything",
  );
  if (process.env.GITHUB_OUTPUT)
    appendFileSync(process.env.GITHUB_OUTPUT, `contribs=${(scoped ?? []).join(" ")}\n`);
}

// Run only as a CLI, so the spec can import the pure functions above.
if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`)
  main(process.argv.slice(2)).catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
