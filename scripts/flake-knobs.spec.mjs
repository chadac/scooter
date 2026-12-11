import { createRequire } from "node:module";

import { describe, expect, it } from "vitest";

import { mergeReports } from "./flake-merge-reports.mjs";
import { renderMarkdown, summarize } from "./flake-focus-report.mjs";

const { parseNetwork } = createRequire(import.meta.url)("./flake-knobs.cjs");

describe("parseNetwork", () => {
  it("reads latency and throughput into CDP conditions", () => {
    expect(parseNetwork("latency=200ms,down=1mbps,up=512kbps")).toEqual({
      offline: false,
      latency: 200,
      downloadThroughput: 125_000,
      uploadThroughput: 64_000,
    });
  });

  it("leaves unset throughput unthrottled", () => {
    expect(parseNetwork("latency=1s")).toMatchObject({ latency: 1000, downloadThroughput: -1 });
  });

  it("is off when empty, and refuses a wrong unit", () => {
    expect(parseNetwork("")).toBeNull();
    expect(() => parseNetwork("latency=1mbps")).toThrow(/wrong unit/);
    expect(() => parseNetwork("down=200ms")).toThrow(/wrong unit/);
  });
});

const spec = (status) => ({
  title: "THREE messages sent mid-run",
  file: "queue.spec.ts",
  tests: [{ results: [{ status, errors: status === "failed" ? [{ message: "boom" }] : [] }] }],
});
const report = (status) => ({
  suites: [{ title: "queue.spec.ts", file: "queue.spec.ts", specs: [spec(status)] }],
  stats: { expected: status === "passed" ? 1 : 0, unexpected: status === "failed" ? 1 : 0, duration: 10 },
});

describe("mergeReports", () => {
  it("counts every cold repetition as a run of the test", () => {
    const merged = mergeReports([report("passed"), report("failed"), report("passed")]);
    expect(merged.stats).toMatchObject({ expected: 2, unexpected: 1, duration: 30 });
    const s = summarize(merged, "THREE messages");
    expect(s.matched.reduce((n, m) => n + m.runs, 0)).toBe(3);
    expect(s.matched.reduce((n, m) => n + m.failed, 0)).toBe(1);
  });
});

describe("the knobs footer", () => {
  it("names the knobs as PR-body keys", () => {
    const body = renderMarkdown(summarize(report("passed"), "THREE messages"), {
      pattern: "THREE messages",
      knobs: "FLAKE_CPU_THROTTLE=20 FLAKE_STRESS=cpu=90",
    });
    expect(body).toContain("`flake-cpu-throttle: 20`, `flake-stress: cpu=90`");
  });
});
