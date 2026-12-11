// Covers .github/scripts/flake-focus-merge.sh, run as the verdict jobs run it.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("../.github/scripts/flake-focus-merge.sh", import.meta.url));

const report = (passed, failed) => ({
  suites: [{ title: "a.spec.ts", specs: Array.from({ length: passed + failed }, (_, i) => ({
    title: "t",
    tests: [{ results: [{ status: i < failed ? "failed" : "passed" }] }],
  })) }],
  errors: [],
  stats: { expected: passed, unexpected: failed },
});

/** Lay out shard artifact dirs, run the merge; returns {ok, log, dir, outputs}. */
function merge(shards, expected) {
  const dir = mkdtempSync(join(tmpdir(), "flake-merge-"));
  for (const [i, files] of shards.entries()) {
    const d = join(dir, "shards", `reports-${i + 1}`);
    mkdirSync(d, { recursive: true });
    for (const [name, body] of Object.entries(files)) writeFileSync(join(d, name), JSON.stringify(body));
  }
  const out = join(dir, "out");
  writeFileSync(out, "");
  let ok = true;
  let log = "";
  try {
    log = execFileSync("bash", [script, "shards", String(expected)], {
      cwd: dir,
      env: { ...process.env, GITHUB_OUTPUT: out, RUNNER_TEMP: dir },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    ok = false;
    log = `${err.stdout ?? ""}${err.stderr ?? ""}`;
  }
  const outputs = Object.fromEntries(
    readFileSync(out, "utf8").split("\n").filter(Boolean).map((l) => l.split(/=(.*)/s).slice(0, 2)),
  );
  return { ok, log, dir, outputs };
}

const read = (dir, f) => JSON.parse(readFileSync(join(dir, f), "utf8"));

describe("flake-focus-merge.sh", () => {
  it("sums every shard's runs on each side", () => {
    const { ok, dir, outputs } = merge(
      [
        { "flake-report.json": report(20, 0), "flake-baseline.json": report(18, 2) },
        { "flake-report.json": report(20, 0), "flake-baseline.json": report(19, 1) },
      ],
      2,
    );
    expect(ok).toBe(true);
    expect(outputs.reported).toBe("2");
    expect(read(dir, "flake-report.json").stats.expected).toBe(40);
    expect(read(dir, "flake-baseline.json").stats.unexpected).toBe(3);
  });

  it("warns when a shard left no report, and counts the rest", () => {
    const { ok, log, outputs } = merge([{ "flake-report.json": report(5, 0) }], 3);
    expect(ok).toBe(true);
    expect(log).toContain("only 1 of 3 flake shards");
    expect(outputs.reported).toBe("1");
  });

  // No file, so the report says "no report" rather than "never ran".
  it("writes nothing when no shard reported", () => {
    const { ok, dir } = merge([], 2);
    expect(ok).toBe(true);
    expect(existsSync(join(dir, "flake-report.json"))).toBe(false);
    expect(existsSync(join(dir, "flake-baseline.json"))).toBe(false);
  });

  it("hands one repro meta to verify when every shard ran the same script", () => {
    const meta = { id: 1, url: "u", sha: "abc" };
    const { ok, outputs } = merge(
      [
        { "flake-report.json": report(1, 0), "flake-repro-meta.json": meta },
        { "flake-report.json": report(1, 0), "flake-repro-meta.json": meta },
      ],
      2,
    );
    expect(ok).toBe(true);
    expect(JSON.parse(readFileSync(join(outputs.repro_dir, "meta.json"), "utf8")).sha).toBe("abc");
  });

  it("fails when the shards ran different repro scripts", () => {
    const { ok, log } = merge(
      [
        { "flake-report.json": report(1, 0), "flake-repro-meta.json": { sha: "abc" } },
        { "flake-report.json": report(1, 0), "flake-repro-meta.json": { sha: "def" } },
      ],
      2,
    );
    expect(ok).toBe(false);
    expect(log).toContain("different versions of the repro script");
  });
});
