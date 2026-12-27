// Runs flake-label-check.sh as the tier job does.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const script = fileURLToPath(
  new URL("../.github/scripts/flake-label-check.sh", import.meta.url),
);

function run(labels, body) {
  try {
    const log = execFileSync("bash", [script], {
      env: { ...process.env, LABELS: labels, PR_BODY: body },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, log };
  } catch (err) {
    return { ok: false, log: `${err.stdout ?? ""}${err.stderr ?? ""}` };
  }
}

describe("flake-label-check", () => {
  it("fails a flake-test: line with no flake label", () => {
    const r = run("full-ci", "Fixes a flake.\r\n\r\nflake-test: after answering\r\n");
    expect(r.ok).toBe(false);
    expect(r.log).toContain("neither flake label");
  });

  it("passes with either flake label", () => {
    expect(run("flake-check", "flake-test: x").ok).toBe(true);
    expect(run("e2e-full,e2e-full-flake-check", "flake-test: x").ok).toBe(true);
  });

  it("does not take a longer label for a flake label", () => {
    expect(run("flake-check-x,e2e-full", "flake-test: x").ok).toBe(false);
  });

  it("ignores a flake-test: line inside a code fence", () => {
    const body = "Docs for the knobs:\n\n```\nflake-test: an example\n```\n";
    expect(run("", body).ok).toBe(true);
  });

  it("passes a PR with no flake-test: line", () => {
    expect(run("", "A hardening change; see the ledger row.").ok).toBe(true);
  });
});
