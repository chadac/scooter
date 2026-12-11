#!/usr/bin/env node
// Usage: flake-merge-reports.mjs <out.json> <in.json>...
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** One Playwright JSON report holding every input's suites and errors. */
export function mergeReports(reports) {
  const merged = { config: reports[0]?.config ?? {}, suites: [], errors: [], stats: {} };
  const counts = ["expected", "unexpected", "flaky", "skipped"];
  for (const k of counts) merged.stats[k] = 0;
  merged.stats.duration = 0;
  for (const r of reports) {
    merged.suites.push(...(r.suites ?? []));
    merged.errors.push(...(r.errors ?? []));
    for (const k of [...counts, "duration"]) merged.stats[k] += r.stats?.[k] ?? 0;
  }
  return merged;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [out, ...inputs] = process.argv.slice(2);
  // A missing report leaves that repetition out; the run count shows it.
  const present = inputs.filter((f) => existsSync(f) || console.error(`no report: ${f}`));
  const reports = present.map((f) => JSON.parse(readFileSync(f, "utf8")));
  writeFileSync(out, JSON.stringify(mergeReports(reports)));
}
