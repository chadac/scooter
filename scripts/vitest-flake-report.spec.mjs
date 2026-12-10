import { describe, expect, it } from "vitest";

import { summarize } from "./flake-focus-report.mjs";
import { toPlaywrightReport } from "./vitest-flake-report.mjs";

/** One vitest JSON report: a file with one test per [title, status]. */
const vitestRun = (
  tests,
  file = "/repo/services/x/test/a.spec.ts",
  extra = {},
) => ({
  testResults: [
    {
      name: file,
      status: tests.some(([, s]) => s === "failed") ? "failed" : "passed",
      assertionResults: tests.map(([title, status]) => ({
        ancestorTitles: ["suite"],
        title,
        status,
        failureMessages:
          status === "failed" ? ["Error: ENOTEMPTY: directory not empty"] : [],
      })),
      ...extra,
    },
  ],
});

describe("toPlaywrightReport", () => {
  it("counts each repetition of a test as one run, with its failures", () => {
    const runs = [
      vitestRun([
        ["the flake", "passed"],
        ["other", "skipped"],
      ]),
      vitestRun([
        ["the flake", "failed"],
        ["other", "skipped"],
      ]),
      vitestRun([
        ["the flake", "passed"],
        ["other", "skipped"],
      ]),
    ];
    const s = summarize(toPlaywrightReport(runs, "/repo"), "the flake");
    expect(s).toMatchObject({ runs: 3, failed: 1, verdict: "reproduced" });
    expect(s.matched[0]).toMatchObject({
      file: "services/x/test/a.spec.ts",
      fullTitle: "suite › the flake",
    });
    expect(s.matched[0].errors[0]).toContain("ENOTEMPTY");
  });

  it("reports `not-run` when the filter matched nothing that ran", () => {
    expect(
      summarize(
        toPlaywrightReport([vitestRun([["other", "skipped"]])]),
        "the flake",
      ).verdict,
    ).toBe("not-run");
  });

  it("keeps a file-level error visible as a failure", () => {
    const run = vitestRun([], "/repo/a.spec.ts", {
      status: "failed",
      message: "Cannot find module",
    });
    const s = summarize(toPlaywrightReport([run], "/repo"), "nothing");
    expect(s.others[0]).toMatchObject({
      title: "(file-level error)",
      failed: 1,
    });
  });
});
