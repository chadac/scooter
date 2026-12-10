#!/usr/bin/env node
// Merge one vitest JSON report per repetition into the Playwright JSON shape that
// scripts/flake-focus-report.mjs reads.
// Usage: node scripts/vitest-flake-report.mjs <run-1.json> [<run-2.json> …] > report.json

import { readFileSync } from "node:fs";
import { relative } from "node:path";

const STATUS = { passed: "passed", failed: "failed" };

/** One Playwright-shaped report from many vitest reports, one spec per test per repetition. */
export function toPlaywrightReport(reports, cwd = process.cwd()) {
  const files = new Map();
  const suiteFor = (name) => {
    const file = name.startsWith("/") ? relative(cwd, name) : name;
    if (!files.has(file))
      files.set(file, { title: "", file, specs: [], suites: [] });
    return files.get(file);
  };
  for (const report of reports) {
    for (const result of report.testResults || []) {
      const suite = suiteFor(result.name || "");
      for (const a of result.assertionResults || []) {
        suite.specs.push({
          title: [...(a.ancestorTitles || []), a.title]
            .filter(Boolean)
            .join(" › "),
          kind: "unit",
          tests: [
            {
              results: [
                {
                  status: STATUS[a.status] ?? "skipped",
                  errors: (a.failureMessages || []).map((message) => ({
                    message,
                  })),
                },
              ],
            },
          ],
        });
      }
      // A file that failed outside any test (an import error, an error after the
      // tests) is a failure too, and must not read as a clean repetition.
      if (result.status === "failed" && result.message) {
        suite.specs.push({
          title: "(file-level error)",
          kind: "unit",
          tests: [
            {
              results: [
                { status: "failed", errors: [{ message: result.message }] },
              ],
            },
          ],
        });
      }
    }
  }
  return { suites: [...files.values()] };
}

function main(paths) {
  const reports = [];
  for (const p of paths) {
    try {
      reports.push(JSON.parse(readFileSync(p, "utf8")));
    } catch (err) {
      // A repetition that died before writing its report is skipped, not fatal:
      // the verdict counts the runs that did report.
      console.error(`skipping unreadable vitest report ${p}: ${err.message}`);
    }
  }
  process.stdout.write(JSON.stringify(toPlaywrightReport(reports)));
}

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`)
  main(process.argv.slice(2));
