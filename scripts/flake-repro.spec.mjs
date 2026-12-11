import { describe, expect, it } from "vitest";
import { commentId, parseHooks, testHookReport, untrustedReason } from "./flake-repro.mjs";
import { summarize } from "./flake-focus-report.mjs";

const REPO = "chadac-me/scooter";

describe("commentId", () => {
  it("accepts PR and issue comment URLs on this repo", () => {
    expect(commentId(`https://github.com/${REPO}/pull/1498#issuecomment-123`, REPO)).toBe("123");
    expect(commentId(`https://github.com/${REPO}/issues/7#issuecomment-9`, REPO)).toBe("9");
  });

  it("rejects other repos and non-comment URLs", () => {
    expect(commentId("https://github.com/evil/scooter/pull/1#issuecomment-1", REPO)).toBeNull();
    expect(commentId(`https://github.com/${REPO}/pull/1`, REPO)).toBeNull();
    expect(commentId(`https://github.com/${REPO}/pull/1#issuecomment-1; rm -rf /`, REPO)).toBeNull();
  });
});

describe("parseHooks", () => {
  it("splits each tagged block and ignores everything else", () => {
    const body = [
      "Widens the race:",
      "```flake-repro patch",
      "--- a/x",
      "+++ b/x",
      "```",
      "```bash",
      "echo not a hook",
      "```",
      "````flake-repro test",
      "```",
      "curl -f localhost",
      "````",
    ].join("\n");
    expect(parseHooks(body)).toEqual({ patch: "--- a/x\n+++ b/x\n", test: "```\ncurl -f localhost\n" });
  });

  it("refuses an unknown hook, a repeated one and an unclosed one", () => {
    expect(() => parseHooks("```flake-repro teardown\nx\n```")).toThrow(/unknown hook/);
    expect(() => parseHooks("```flake-repro setup\na\n```\n```flake-repro setup\nb\n```")).toThrow(/twice/);
    expect(() => parseHooks("```flake-repro stress\nyes")).toThrow(/no closing fence/);
  });
});

describe("untrustedReason", () => {
  const by = (login, association) => ({ user: { login }, author_association: association });

  it("trusts maintainers, the PR author and the scooter app", () => {
    expect(untrustedReason(by("chadac", "OWNER"))).toBeNull();
    expect(untrustedReason(by("someone", "CONTRIBUTOR"), "someone")).toBeNull();
    expect(untrustedReason(by("scooter-chadac-me[bot]", "NONE"))).toBeNull();
  });

  it("refuses anyone else, including on a dispatch with no PR author", () => {
    expect(untrustedReason(by("drive-by", "NONE"), "someone")).toMatch(/drive-by/);
    expect(untrustedReason(by("drive-by", "CONTRIBUTOR"))).toMatch(/neither/);
  });
});

describe("testHookReport", () => {
  it("counts every repetition as the targeted test, whatever flake-test says", () => {
    const report = testHookReport([{ ok: true }, { ok: false, tail: "exit 1" }, { ok: true }]);
    const s = summarize(report, "a title the hook never prints");
    expect(s.verdict).toBe("reproduced");
    expect(s.runs).toBe(3);
    expect(s.failed).toBe(1);
  });
});
