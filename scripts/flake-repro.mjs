#!/usr/bin/env node
// Usage: flake-repro.mjs fetch <url> <dir> | verify <dir> | test-loop <dir> <n> <out>

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, existsSync, appendFileSync } from "node:fs";
import { join } from "node:path";

export const HOOKS = ["patch", "setup", "stress", "test"];

// The bot that posts the nightly's repro scripts.
const TRUSTED_BOTS = ["scooter-chadac-me[bot]"];
const TRUSTED_ASSOCIATIONS = ["OWNER", "MEMBER", "COLLABORATOR"];

/** The comment id from a comment URL on this repo, or null. */
export function commentId(url, repo) {
  const esc = repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = new RegExp(`^https://github\\.com/${esc}/(?:pull|issues)/\\d+#issuecomment-(\\d+)$`).exec(
    url.trim(),
  );
  return m ? m[1] : null;
}

/** Hook blocks in a comment; throws on unknown or repeated. */
export function parseHooks(body) {
  const hooks = {};
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  for (let i = 0; i < lines.length; i++) {
    // Up to 3 spaces of indent and 3+ backticks, as CommonMark allows.
    const open = /^ {0,3}(`{3,})\s*flake-repro\s+(\S+)\s*$/.exec(lines[i]);
    if (!open) continue;
    const [, fence, hook] = open;
    if (!HOOKS.includes(hook)) throw new Error(`unknown hook \`${hook}\` (use ${HOOKS.join(", ")})`);
    if (hook in hooks) throw new Error(`hook \`${hook}\` appears twice`);
    const close = new RegExp(`^ {0,3}${fence}\`*\\s*$`);
    const body = [];
    for (i++; i < lines.length && !close.test(lines[i]); i++) body.push(lines[i]);
    if (i >= lines.length) throw new Error(`hook \`${hook}\` has no closing fence`);
    hooks[hook] = body.join("\n") + "\n";
  }
  return hooks;
}

/** Why this author may not supply a script, else null. */
export function untrustedReason(comment, prAuthor = "") {
  const login = comment.user?.login ?? "";
  if (TRUSTED_ASSOCIATIONS.includes(comment.author_association)) return null;
  if (TRUSTED_BOTS.includes(login)) return null;
  if (prAuthor && login === prAuthor) return null;
  return `@${login} (${comment.author_association}) is neither the PR author nor a maintainer`;
}

export const digest = (body) => createHash("sha256").update(body).digest("hex").slice(0, 12);

async function getComment(id) {
  const res = await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}/issues/comments/${id}`, {
    headers: {
      accept: "application/vnd.github+json",
      ...(process.env.GH_TOKEN ? { authorization: `Bearer ${process.env.GH_TOKEN}` } : {}),
    },
  });
  if (!res.ok) throw new Error(`GET comment ${id}: HTTP ${res.status}`);
  return res.json();
}

const fail = (msg) => {
  console.log(`::error::flake-repro: ${msg}`);
  process.exit(1);
};

function output(values) {
  if (!process.env.GITHUB_OUTPUT) return;
  appendFileSync(process.env.GITHUB_OUTPUT, Object.entries(values).map(([k, v]) => `${k}=${v}\n`).join(""));
}

async function cmdFetch(url, dir) {
  const repo = process.env.GITHUB_REPOSITORY ?? "";
  const id = commentId(url, repo);
  if (!id) fail(`\`${url}\` is not a comment URL on ${repo} (…/pull/N#issuecomment-ID)`);
  const comment = await getComment(id);
  const why = untrustedReason(comment, process.env.PR_AUTHOR ?? "");
  if (why) fail(`ignoring the repro comment: ${why}.`);
  let hooks;
  try {
    hooks = parseHooks(comment.body ?? "");
  } catch (err) {
    fail(`${url}: ${err.message}`);
  }
  if (!Object.keys(hooks).length) fail(`${url} has no \`\`\`flake-repro <hook> blocks`);
  mkdirSync(dir, { recursive: true });
  for (const [hook, text] of Object.entries(hooks)) writeFileSync(join(dir, hook), text);
  const sha = digest(comment.body);
  writeFileSync(join(dir, "meta.json"), JSON.stringify({ id, url, sha, author: comment.user.login }));
  const names = Object.keys(hooks).join(" ");
  console.log(`flake-repro: ${names} from @${comment.user.login}, sha ${sha}`);
  output({ hooks: names, sha, dir });
}

// An edit mid-run means the sides ran different experiments.
async function cmdVerify(dir) {
  const metaFile = join(dir, "meta.json");
  if (!existsSync(metaFile)) return;
  const meta = JSON.parse(readFileSync(metaFile, "utf8"));
  const now = digest((await getComment(meta.id)).body ?? "");
  if (now !== meta.sha) fail(`${meta.url} was edited during the run (sha ${meta.sha} → ${now}); re-run.`);
}

/** Playwright-shaped report: one spec per test-hook repetition. */
export function testHookReport(results) {
  return {
    suites: [
      {
        title: "",
        file: "flake-repro",
        specs: results.map((r) => ({
          title: "test hook",
          kind: "script",
          tests: [{ results: [{ status: r.ok ? "passed" : "failed", errors: r.ok ? [] : [{ message: r.tail }] }] }],
        })),
        suites: [],
      },
    ],
  };
}

function cmdTestLoop(dir, n, out) {
  const results = [];
  for (let i = 1; i <= Number(n); i++) {
    console.log(`::group::test hook ${i}/${n}`);
    const r = spawnSync("bash", ["-euo", "pipefail", join(dir, "test")], {
      encoding: "utf8",
      env: { ...process.env, FLAKE_REPETITION: String(i) },
      maxBuffer: 64 * 1024 * 1024,
    });
    process.stdout.write(r.stdout ?? "");
    process.stdout.write(r.stderr ?? "");
    const tail = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim().split("\n").slice(-4).join("\n");
    results.push({ ok: r.status === 0, tail: `exit ${r.status ?? r.signal}\n${tail}` });
    console.log("::endgroup::");
  }
  writeFileSync(out, JSON.stringify(testHookReport(results)));
  process.exit(results.every((r) => r.ok) ? 0 : 1);
}

async function main([cmd, ...args]) {
  if (cmd === "fetch") return cmdFetch(args[0] ?? "", args[1]);
  if (cmd === "verify") return cmdVerify(args[0]);
  if (cmd === "test-loop") return cmdTestLoop(args[0], args[1], args[2]);
  console.error("usage: flake-repro.mjs fetch <url> <dir> | verify <dir> | test-loop <dir> <n> <out>");
  process.exit(2);
}

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) await main(process.argv.slice(2));
