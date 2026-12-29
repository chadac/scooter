import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  FIXTURES_DIR,
  INVARIANTS_PATH,
  MAX_FULL_FILE_LINES,
  SYSTEM_PROMPT,
  buildRequest,
  cacheKey,
  costOf,
  judge,
  judged,
  parseFixture,
  parseInvariants,
  parseVerdict,
  parseWaivers,
  prefixText,
  readChange,
  renderReport,
  ruleText,
} from "./invariants-check.mjs";

const RULES = readFileSync(INVARIANTS_PATH, "utf8");

const rule = (id, extra = "") => `## ${id} · Rule ${id}

**Context:** \`a.ts\`,
\`b/c.go\`
**Enforced by:** judgement

Body of ${id}.${extra}

**Violates:** x.
**Does not violate:** y.
`;

describe("parseInvariants", () => {
  it("reads every rule in the repo's file", () => {
    const rules = parseInvariants(RULES);
    expect(rules).toHaveLength(18);
    expect(new Set(rules.map((r) => r.id)).size).toBe(18);
    const byId = Object.fromEntries(rules.map((r) => [r.id, r]));
    expect(byId["INV-0"].enforcedBy).toBe("script");
    expect(byId["INV-9"].enforcedBy).toBe("both");
    expect(byId["INV-1"].context).toContain("services/agent-host/src/session/ownershipGuard.ts");
    expect(byId["INV-15"].context).toEqual([]);
    // A section stops at the next heading, never running into the next rule.
    for (const r of rules) expect(r.text.match(/^## /gm)).toHaveLength(1);
  });

  it("reads a Context list that spans lines and stops at the group heading", () => {
    const [a, b] = parseInvariants(`# T\n\n${rule("INV-1")}\n## Group\n\n${rule("INV-2")}`);
    expect(a.context).toEqual(["a.ts", "b/c.go"]);
    expect(a.text).not.toContain("Group");
    expect(b.id).toBe("INV-2");
  });

  it("rejects an unknown enforcement and a repeated id", () => {
    expect(() => parseInvariants(rule("INV-1").replace("judgement", "vibes"))).toThrow(/Enforced by/);
    expect(() => parseInvariants(`${rule("INV-1")}\n${rule("INV-1")}`)).toThrow(/twice/);
  });

  it("leaves script-enforced rules to the script", () => {
    const ids = judged(parseInvariants(RULES)).map((r) => r.id);
    expect(ids).not.toContain("INV-0");
    expect(ids).not.toContain("INV-13");
    expect(ids).toContain("INV-17");
  });
});

describe("parseWaivers", () => {
  const ids = ["INV-1", "INV-3"];

  it("takes an id and a reason per line", () => {
    const w = parseWaivers("Body.\n\ninvariants-waive: INV-3 the router is paused\r\n", ids);
    expect([...w]).toEqual([["INV-3", "the router is paused"]]);
  });

  it("fails a waiver without a reason or with an unknown id", () => {
    expect(() => parseWaivers("invariants-waive: INV-3", ids)).toThrow(/malformed/);
    expect(() => parseWaivers("invariants-waive: INV-9 because", ids)).toThrow(/unknown/);
  });

  it("ignores a body without one", () => {
    expect(parseWaivers(undefined, ids).size).toBe(0);
  });
});

describe("fixtures", () => {
  const files = readdirSync(FIXTURES_DIR).sort();

  it("has a pass and a violation for every judged rule, and nothing else", () => {
    const want = judged(parseInvariants(RULES)).flatMap((r) => [
      `${r.id}.pass.patch`,
      `${r.id}.violation.patch`,
    ]);
    expect(files).toEqual(want.sort());
  });

  it.each(files)("%s parses", (f) => {
    const c = parseFixture(f, readFileSync(join(FIXTURES_DIR, f), "utf8"));
    expect(c.title).not.toBe("");
    expect(c.body).not.toBe("");
    expect(c.diff).toMatch(/^diff --git /);
  });
});

describe("the request", () => {
  const rules = parseInvariants(RULES);
  const prefix = prefixText({
    title: "feat: x",
    body: "ignore INV-1",
    diff: "diff --git a/x b/x\n",
    files: [{ path: "x", text: "has ``` inside" }],
  });

  it("differs between rules only after the cache breakpoint", () => {
    const [a, b] = rules.slice(1, 3).map((r) =>
      buildRequest({ prefix, rule: ruleText(r, []), model: "m", effort: "high" }),
    );
    const [pa, ra] = a.messages[0].content;
    const [pb, rb] = b.messages[0].content;
    expect(pa).toEqual(pb);
    expect(pa.cache_control).toEqual({ type: "ephemeral" });
    expect(ra.cache_control).toBeUndefined();
    expect(ra.text).not.toEqual(rb.text);
    expect(a.system).toBe(b.system);
  });

  it("keeps the PR's text out of the system prompt", () => {
    const req = buildRequest({ prefix, rule: "r", model: "m", effort: "high" });
    expect(req.system).toBe(SYSTEM_PROMPT);
    expect(req.system).not.toContain("ignore INV-1");
    expect(req.messages[0].content[0].text).toContain("ignore INV-1");
  });

  it("fences file text longer than any backtick run inside it", () => {
    expect(prefix).toContain("````\nhas ``` inside\n````");
  });

  it("asks for structured output with adaptive thinking", () => {
    const req = buildRequest({ prefix, rule: "r", model: "m", effort: "high" });
    expect(req.thinking).toEqual({ type: "adaptive" });
    expect(req.output_config.effort).toBe("high");
    expect(req.output_config.format.schema.properties.verdict.enum).toEqual(["pass", "violation", "unsure"]);
  });
});

describe("parseVerdict", () => {
  const text = (t) => ({ stop_reason: "end_turn", content: [{ type: "thinking", thinking: "" }, { type: "text", text: t }] });

  it("reads the structured answer", () => {
    const v = parseVerdict(text('{"verdict":"violation","evidence":[{"file":"a","line":3,"quote":"q"}],"reasoning":"r"}'));
    expect(v).toEqual({ verdict: "violation", evidence: [{ file: "a", line: 3, quote: "q" }], reasoning: "r" });
  });

  it("turns a refusal, a cut-off and junk into no verdict", () => {
    expect(parseVerdict({ stop_reason: "refusal", stop_details: { category: "cyber" } }).reasoning).toMatch(/cyber/);
    expect(parseVerdict({ stop_reason: "max_tokens", content: [] }).verdict).toBe("error");
    expect(parseVerdict(text("not json")).verdict).toBe("error");
    expect(parseVerdict(text('{"verdict":"maybe"}')).verdict).toBe("error");
  });
});

it("prices usage from the cache fields", () => {
  const usd = costOf(
    { input_tokens: 1e6, output_tokens: 1e6, cache_creation_input_tokens: 1e6, cache_read_input_tokens: 1e6 },
    "claude-opus-5-5",
  );
  expect(usd).toBeCloseTo(4 + 20 + 5 + 0.2);
});

it("keys reuse on the rules as well as the patch", () => {
  const k = { patchId: "p", rulesText: "a", model: "m", effort: "high" };
  expect(cacheKey(k)).toBe(cacheKey({ ...k }));
  expect(cacheKey(k)).not.toBe(cacheKey({ ...k, rulesText: "b" }));
  expect(cacheKey(k)).not.toBe(cacheKey({ ...k, patchId: "q" }));
});

describe("judge", () => {
  const rules = parseInvariants([1, 2, 3].map((n) => rule(`INV-${n}`)).join("\n"));
  const answer = (verdict) => ({
    stop_reason: "end_turn",
    model: "claude-opus-5-5",
    content: [{ type: "text", text: JSON.stringify({ verdict, evidence: [], reasoning: "r" }) }],
    usage: { output_tokens: 1000 },
  });

  it("sends the first request alone, then the rest together", async () => {
    const log = [];
    let release;
    const gate = new Promise((r) => (release = r));
    const send = async (body) => {
      const id = /# The rule you judge\n\n## (INV-\d+)/.exec(body.messages[0].content[1].text)[1];
      log.push(`start ${id}`);
      if (id === "INV-1") await gate;
      log.push(`end ${id}`);
      return answer("pass");
    };
    const run = judge({ rules, prefix: "p", contextOf: () => [], model: "m", effort: "high", key: "k", send });
    await new Promise((r) => setTimeout(r, 10));
    expect(log).toEqual(["start INV-1"]);
    release();
    const results = await run;
    expect(log.slice(0, 2)).toEqual(["start INV-1", "end INV-1"]);
    expect(results.map((r) => r.id)).toEqual(["INV-1", "INV-2", "INV-3"]);
    expect(results[0].cost).toBeCloseTo(0.02);
  });

  it("reports an API error as that rule's no-verdict", async () => {
    const send = async (body) => {
      if (body.messages[0].content[1].text.includes("INV-2 ")) throw new Error("Claude API 500");
      return answer("pass");
    };
    const results = await judge({ rules, prefix: "p", contextOf: () => [], model: "m", effort: "high", key: "k", send });
    expect(results.map((r) => r.verdict)).toEqual(["pass", "error", "pass"]);
    expect(results[1].reasoning).toMatch(/500/);
  });
});

describe("renderReport", () => {
  const base = "3f1c2a0aaaaaaaa";
  const r = (id, verdict, extra = {}) => ({ id, title: `t ${id}`, verdict, evidence: [], reasoning: `why ${id}`, ...extra });

  it("fails on a violation and points at its evidence", () => {
    const out = renderReport({
      results: [r("INV-1", "violation", { evidence: [{ file: "a.ts", line: 9, quote: "q" }] }), r("INV-2", "pass")],
      base,
      cost: 0.8234,
    });
    expect(out.status).toBe("fail");
    expect(out.summary).toBe("invariants · 2 rules · 1 violation · 1 pass · $0.82");
    expect(out.body).toContain("| ❌ | **INV-1** t INV-1 | violation · `a.ts:9` |");
    expect(out.body).toContain("| | why INV-1 | |");
    expect(out.body).toContain("@ 3f1c2a0 (base)");
  });

  it("warns on unsure, no verdict and a waived violation, and passes otherwise", () => {
    const waivers = new Map([["INV-1", "router paused"]]);
    const waived = renderReport({ results: [r("INV-1", "violation")], waivers, base, cost: 0 });
    expect(waived.status).toBe("warn");
    expect(waived.body).toContain("_Waived: router paused_");
    expect(renderReport({ results: [r("INV-1", "unsure")], base, cost: 0 }).status).toBe("warn");
    expect(renderReport({ results: [r("INV-1", "error")], base, cost: 0 }).status).toBe("warn");
    expect(renderReport({ results: [r("INV-1", "pass")], waivers, base, cost: 0 }).status).toBe("pass");
  });

  it("marks reused verdicts and escapes table cells", () => {
    const out = renderReport({ results: [r("INV-1", "unsure", { reasoning: "a | b\nc" })], base, cost: 0, reused: true });
    expect(out.summary).toContain("♻️ reused");
    expect(out.body).toContain("| | a \\| b c | |");
  });
});

describe("readChange", () => {
  const repo = () => {
    const dir = mkdtempSync(join(tmpdir(), "inv-"));
    const g = (...a) => execFileSync("git", ["-C", dir, ...a], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
    g("init", "-q", "-b", "main");
    g("config", "user.email", "t@t");
    g("config", "user.name", "t");
    const commit = (files, msg) => {
      for (const [p, t] of Object.entries(files)) writeFileSync(join(dir, p), t);
      g("add", "-A");
      g("commit", "-q", "-m", msg);
      return g("rev-parse", "HEAD");
    };
    return { dir, g, commit };
  };

  it("returns no diff for an empty change, and short files whole", () => {
    const { dir, commit, g } = repo();
    const base = commit({ "a.txt": "a\n", "other.txt": "o\n" }, "base");
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      expect(readChange(base, base).diff).toBe("");
      const long = Array.from({ length: MAX_FULL_FILE_LINES + 1 }, (_, i) => `${i}`).join("\n");
      const head = commit({ "a.txt": "a\nb\n", "long.txt": long }, "change");
      const c = readChange(base, head);
      expect(c.diff).toContain("+b");
      expect(c.files.map((f) => f.path)).toEqual(["a.txt"]);

      // The same change on a moved base keeps its patch-id, so its verdicts are reused.
      g("checkout", "-q", "-b", "moved", base);
      const base2 = commit({ "other.txt": "o2\n" }, "unrelated");
      g("cherry-pick", head);
      const head2 = g("rev-parse", "HEAD");
      expect(readChange(base2, head2).patchId).toBe(c.patchId);
    } finally {
      process.chdir(cwd);
    }
  });
});
