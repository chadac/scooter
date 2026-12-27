#!/usr/bin/env node
// flake-focus-report.mjs — turn a Playwright JSON report from a `flake focus` CI
// run into the markdown verdict section posted on the PR (see the `flake-focus` /
// `flake-focus-full` jobs in .github/workflows/ci.yml). The exit status alone
// cannot say whether the targeted test passed, failed or ever ran, so the
// `flake-test:` pattern is resolved against the report and the verdict names
// `not-run` explicitly, which the caller turns into a job failure.
//
// Usage:
//   node scripts/flake-focus-report.mjs <report.json> --pattern <p> [options]
//     --pattern <p>      the PR's `flake-test:` line (a playwright -g pattern)
//     --target fast|full
//     --mode targeted|contention
//     --runner playwright|vitest  names the filter and target in the comment
//     --specs "<a> <b>"  the `flake-specs:` files, when mode=contention
//     --run-url <url>    link back to the workflow run
//     --suggest-full     add the full-target nudge on green
//     --baseline <f>     the control run's report (same test, same budget, on the base)
//     --baseline-ref <r> how to name that base in the comment, e.g. `main@abc1234`
//     --history <f>      a nightly e2e-full report (repeatable); --history-label <l> names it
//     --repro-url <u> --repro-sha <s> --repro-hooks "<h …>"  the repro script both sides ran
//     --knobs "<K=v …>"  the validated built-in knobs both sides ran with
//     --reproduction     the flake-repro workflow's verdict: one side, no control
//     --ref <r>          with --reproduction, the ref it ran on, e.g. `main@abc1234`
//
// With $GITHUB_OUTPUT set it also writes `verdict`/`runs`/`failed`/`matched` and
// `control`/`base_runs`/`base_failed` there.

import { readFileSync, appendFileSync } from "node:fs";

/** Mirror playwright's `-g` (a case-insensitive regex), falling back to a literal substring match for a malformed pattern. */
export function patternToRegExp(pattern) {
  const delimited = /^\/(.*)\/([a-z]*)$/.exec(pattern);
  try {
    return delimited
      ? new RegExp(delimited[1], delimited[2].includes("i") ? delimited[2] : delimited[2] + "i")
      : new RegExp(pattern, "i");
  } catch {
    return new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
  }
}

const FAILED = new Set(["failed", "timedOut", "interrupted"]);

// Errors from a stack that stopped answering, not from a test.
const PLATFORM_LOST = /\b(ECONNREFUSED|ECONNRESET|socket hang up)\b|net::ERR_CONNECTION_(REFUSED|RESET)/;

/**
 * Flatten the report's nested suites into one record per test title; --repeat-each=N
 * emits N sibling `specs` entries with the same title, so aggregating by title is
 * what yields "ran 20×, failed 3".
 */
export function collectSpecs(report) {
  const byTitle = new Map();
  const walk = (suite, titles, file) => {
    const path = suite.title ? [...titles, suite.title] : titles;
    const f = suite.file || file;
    for (const spec of suite.specs || []) {
      const fullTitle = [...path, spec.title || ""].filter(Boolean).join(" › ");
      // Count results, not tests: with retries one repetition can carry several.
      const runs = (spec.tests || [])
        .flatMap((t) => t.results || [])
        .filter((r) => r.status !== "skipped");
      const rec = byTitle.get(fullTitle) ?? {
        file: spec.file || f || "",
        title: spec.title || "",
        fullTitle,
        kind: spec.kind || "e2e",
        runs: 0,
        passed: 0,
        failed: 0,
        errors: [],
      };
      rec.runs += runs.length;
      rec.passed += runs.filter((r) => r.status === "passed").length;
      for (const r of runs.filter((r) => FAILED.has(r.status))) {
        rec.failed += 1;
        rec.errors.push(errorText(r));
      }
      byTitle.set(fullTitle, rec);
    }
    for (const child of suite.suites || []) walk(child, path, f);
  };
  for (const suite of report.suites || []) walk(suite, [], suite.file);
  return [...byTitle.values()];
}

function errorText(result) {
  const raw =
    result.error?.message ||
    (result.errors || []).map((e) => e.message).find(Boolean) ||
    `(${result.status} with no error message)`;
  // Strip ANSI so the excerpt renders in a GitHub code fence.
  const clean = raw.replace(/\u001b\[[0-9;]*m/g, "").trim();
  const head = clean.split("\n").slice(0, 4).join("\n");
  return head.length > 600 ? head.slice(0, 600) + "…" : head;
}

/**
 * Resolve the pattern against the report; verdict is `not-run` (the pattern matched
 * no executed test, which the caller fails the job on), `platform-lost` (every
 * failure was the stack refusing connections), `reproduced` (at least one
 * repetition failed) or `fixed` (every repetition passed).
 */
export function summarize(report, pattern) {
  const re = patternToRegExp(pattern);
  const specs = collectSpecs(report);
  // A repro script's test hook stands in for the flaky test.
  const matched = specs.filter((s) => s.kind === "script" || re.test(s.fullTitle) || re.test(s.title));
  const executed = matched.filter((s) => s.runs > 0);
  const runs = executed.reduce((n, s) => n + s.runs, 0);
  const failed = executed.reduce((n, s) => n + s.failed, 0);
  return {
    pattern,
    matched: executed,
    // A matched test that was entirely skipped proves nothing either, so keep it visible.
    matchedButSkipped: matched.filter((s) => s.runs === 0).length,
    executedSpecs: specs.filter((s) => s.runs > 0).length,
    // Failures of other tests get their own section, since they say nothing about the flake.
    others: specs.filter((s) => !matched.includes(s) && s.failed > 0),
    runs,
    failed,
    verdict:
      runs === 0
        ? "not-run"
        : failed === 0
          ? "fixed"
          : executed.every((s) => s.errors.every((e) => PLATFORM_LOST.test(e)))
            ? "platform-lost"
            : "reproduced",
  };
}

/**
 * The targeted test's record across a window of recent `e2e-full` runs on the
 * default branch. This is prior evidence, not a control, since a nightly's rate
 * includes full-suite contention; `ran` counts only runs that executed the spec,
 * since a lost shard omits its specs from the merge.
 */
export function summarizeHistory(reports, pattern, labels = []) {
  const re = patternToRegExp(pattern);
  const runs = reports.map((report, i) => {
    const matched = collectSpecs(report).filter(
      (s) => (re.test(s.fullTitle) || re.test(s.title)) && s.runs > 0,
    );
    return {
      label: labels[i] || `−${reports.length - i}`,
      ran: matched.length > 0,
      failed: matched.some((s) => s.failed > 0),
      // A nightly is a sweep (every test ×5), so a night carries a rate, not just a
      // verdict; a one-pass run reports 0/1 or 1/1 and renders as before.
      failedRuns: matched.reduce((n, s) => n + s.failed, 0),
      totalRuns: matched.reduce((n, s) => n + s.runs, 0),
    };
  });
  const executed = runs.filter((r) => r.ran);
  const failedRuns = executed.reduce((n, r) => n + r.failedRuns, 0);
  const totalRuns = executed.reduce((n, r) => n + r.totalRuns, 0);
  return {
    runs,
    ran: executed.length,
    failed: executed.filter((r) => r.failed).length,
    // Repetition-level totals, so the window carries a rate the budget advice can
    // be computed from — not just "it failed on 2 of 5 nights".
    failedRuns,
    totalRuns,
    rate: totalRuns > 0 ? failedRuns / totalRuns : 0,
  };
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * How many repetitions it takes before a clean run is unlikely (p ≤ alpha) at an
 * observed failure rate — i.e. the budget this experiment needed to have power.
 * This is the number the `⚠️ no power` / weak-control verdicts should name, since
 * "raise the budget" without a target is what leaves a PR guessing.
 */
export function repetitionsFor(rate, alpha = 0.05) {
  if (!(rate > 0) || rate >= 1) return null;
  return Math.ceil(Math.log(alpha) / Math.log(1 - rate));
}

/** The PR-description key and cap that set this target's repetition budget (see .github/scripts/flake-focus-pattern.sh). */
export function budgetKnob(target) {
  return target === "full"
    ? { key: "flake-full-repeat", cap: 100, maxShards: 8 }
    : { key: "flake-repeat", cap: 100, maxShards: 8 };
}

/** The PR lines that buy `need` repetitions, or null past cap × maxShards. */
export function budgetLines(target, need) {
  const { key, cap, maxShards } = budgetKnob(target);
  if (need <= cap) return `\`${key}: ${need}\``;
  const shards = Math.ceil(need / cap);
  if (shards > maxShards) return null;
  return `\`${key}: ${Math.ceil(need / shards)}\` and \`flake-shards: ${shards}\``;
}

/**
 * The "raise the budget to N" clause, or the honest admission that N is past the
 * cap — a 1-in-200 flake cannot be cornered by repetitions on a shared fleet.
 */
function budgetAdvice(target, rate, source) {
  const { key, cap, maxShards } = budgetKnob(target);
  const need = repetitionsFor(rate);
  if (!need) return `Raise the budget from the PR description with \`${key}: <n>\` (cap ${cap} per runner, \`flake-shards:\` up to ${maxShards}).`;
  const lines = budgetLines(target, need);
  return lines
    ? `At the ${source} rate of **${pct(rate)}**, a clean run only means something from about **${need} repetitions** up — put ${lines} in the PR description and re-run.`
    : `At the ${source} rate of **${pct(rate)}** it would take about **${need} repetitions** for a clean run to be meaningful, which is past this target's cap of ${cap * maxShards} (${cap} × ${maxShards} shards) — the budget alone cannot settle this one. Reproduce it locally, or argue the fix from the failure's mechanism (trace, logs) instead of from a count.`;
}

/**
 * The control: the same test with the same repetition budget on the PR's base
 * commit, without which "0 failures in 20 runs" is unfalsifiable. kind is `strong`
 * (fired on the base, not here), `inconclusive` (fired on neither), `worse` (failed
 * more here), `weak` (fewer failures here) or `none` (no usable control).
 */
export function compareToBaseline(summary, baseline) {
  if (!baseline || baseline.runs === 0)
    return {
      kind: "none",
      // The base's report says whether the pattern or the control's stack was the problem.
      noneReason: !baseline ? "not-attempted" : baseline.executedSpecs > 0 ? "no-match" : "no-tests",
    };
  const baseRate = baseline.failed / baseline.runs;
  // P(zero failures in `summary.runs` draws) at the base's observed rate; repetitions
  // share a worker, so treat it as an order of magnitude.
  const pAllCleanAtBaseRate = (1 - baseRate) ** summary.runs;
  return {
    kind:
      baseline.failed === 0
        ? "inconclusive"
        : summary.failed > baseline.failed
          ? "worse"
          : summary.failed === 0
            ? "strong"
            : "weak",
    baseRuns: baseline.runs,
    baseFailed: baseline.failed,
    baseRate,
    pAllCleanAtBaseRate,
    // A base that fired rarely (2/20 leaves ~12% odds of 20 clean runs) must not be
    // reported as a behaviour change.
    strength: pAllCleanAtBaseRate <= 0.05 ? "tight" : "loose",
  };
}

const pct = (x) =>
  x >= 0.01 ? `${(x * 100).toFixed(0)}%` : x >= 0.0001 ? `${(x * 100).toFixed(2)}%` : "<0.01%";

/** Footer naming the repro script both sides ran. */
function reproLine(url, sha, hooks) {
  if (!url) return "";
  const names = hooks ? ` (${hooks.split(" ").join(", ")})` : "";
  return ` · repro script [\`${sha}\`](${url})${names}`;
}

/** Footer naming the built-in knobs both sides ran with. */
function knobsLine(knobs) {
  const keys = (knobs || "").split(" ").filter(Boolean).map((kv) => {
    const [k, ...v] = kv.split("=");
    return `\`${k.toLowerCase().replace(/_/g, "-")}: ${v.join("=")}\``;
  });
  return keys.length ? ` · ${keys.join(", ")}` : "";
}

/** Whether this experiment fires often enough to prove a fix. */
export function renderReproduction(summary, opts = {}) {
  const { target = "fast", ref = "main", runUrl = "", reproUrl = "", reproSha = "", reproHooks = "", knobs = "" } = opts;
  if (summary.verdict === "not-run") return renderMarkdown(summary, opts);
  const { cap, maxShards } = budgetKnob(target);
  const L = [];
  if (summary.verdict === "platform-lost") {
    L.push(
      `### ⚠️ flake repro (${target}) — the platform went away on \`${ref}\`, no rate`,
      "",
      `Every failure (${summary.failed}/${summary.runs}) was the stack refusing or dropping connections, so this is no base rate to size a fix PR from. Check the platform state dump, then re-run.`,
      "",
    );
  } else if (summary.verdict === "reproduced") {
    const rate = summary.failed / summary.runs;
    const need = repetitionsFor(rate);
    let advice;
    if (need === null)
      advice = "It failed every repetition, so a fix PR running this same experiment has power at any budget.";
    else if (budgetLines(target, Math.max(need, summary.runs)))
      advice = `A fix PR running this same experiment has power from about **${need} repetitions**: below that, a clean run is more than 5% likely by luck. Put ${budgetLines(target, Math.max(need, summary.runs))} in its description, with the same mode, specs and repro script.`;
    else
      advice = `At this rate a clean run only means something after about **${need} repetitions**, past the cap of ${cap * maxShards} (${cap} × ${maxShards} shards). Widen the window first (a repro \`patch\` that holds the race open, or \`stress\`) until the rate is higher.`;
    L.push(
      `### 🔁 flake repro (${target}) — reproduced on \`${ref}\`: ${summary.failed}/${summary.runs} (${pct(rate)})`,
      "",
      advice,
      "",
    );
  } else {
    L.push(
      `### ⚠️ flake repro (${target}) — did not reproduce on \`${ref}\` in ${plural(summary.runs, "repetition")}`,
      "",
      "**Don't open a fix PR on this experiment**: its control would come back `⚠️ no power`. Change the experiment until it fires: a bigger budget, contention (`flake-specs:`), the full target, or a repro script whose `patch` widens the suspected race. If nothing fires, record the flake in the Unreproduced flakes ledger.",
      "",
    );
  }
  L.push("| test | runs | passed | failed |", "|---|---:|---:|---:|");
  for (const s of summary.matched) L.push(`| \`${s.fullTitle}\` | ${s.runs} | ${s.passed} | ${s.failed} |`);
  const errors = [...new Set(summary.matched.flatMap((s) => s.errors))].slice(0, 3);
  if (errors.length) L.push("", "<details><summary>Failure output</summary>", "", "```", ...errors, "```", "</details>");
  const link = runUrl ? ` · [run log & traces](${runUrl})` : "";
  L.push("", `<sub>${target} target${link}${reproLine(reproUrl, reproSha, reproHooks)}${knobsLine(knobs)}</sub>`, "");
  return L.join("\n");
}

export function renderMarkdown(summary, opts = {}) {
  const {
    target = "fast",
    mode = "targeted",
    runner = "playwright",
    specs = "",
    runUrl = "",
    suggestFull = false,
    baseline = null,
    baselineRef = "",
    history = null,
    historyRef = "main",
    reproUrl = "",
    reproSha = "",
    reproHooks = "",
    knobs = "",
  } = opts;
  const targetLabel =
    runner === "vitest"
      ? "vitest"
      : target === "full"
        ? "full target — real k3d cluster"
        : "fast target — fake stack";
  const control = compareToBaseline(summary, baseline);
  const baseRefLabel = baselineRef ? ` (\`${baselineRef}\`)` : "";
  // Set once the "raise it to N / N is past the cap" clause has been rendered, so
  // the nightly-window warning below points back at it instead of repeating it.
  let sized = false;
  // No marker: this body is one section of the shared comment, tagged by
  // scripts/comment-sections.mjs.
  const L = [];

  if (summary.verdict === "not-run") {
    L.push(`### ⚠️ flake focus (${target}) — the targeted test never ran`, "");
    L.push(
      `\`flake-test: ${summary.pattern}\` matched **no executed test**, so this check proves nothing about the flake — it passed by running ${summary.matchedButSkipped > 0 ? "only skipped tests" : "other tests"}.`,
      "",
    );
    // Repetitions are aggregated by title, so 6 tests ×5 is 6 here.
    L.push(
      `- Distinct tests executed in this run: **${summary.executedSpecs}**, none matching the pattern.`,
    );
    if (summary.matchedButSkipped > 0)
      L.push(`- ${plural(summary.matchedButSkipped, "matching test")} was skipped (target gating? \`test.skip\`?).`);
    L.push(
      `- The pattern is a case-insensitive regex matched against \`file › describe › test\`. Fix the \`flake-test:\` line in the PR description so it names a real title.`,
    );
    if (mode === "contention")
      L.push(
        `- This was a contention run over \`${specs}\` — the flaky test must live in one of those files, or it never runs here.`,
      );
  } else if (summary.verdict === "platform-lost") {
    L.push(
      `### ⚠️ flake focus (${target}) — the platform went away, no verdict`,
      "",
      `\`${summary.pattern}\` failed **${summary.failed} of ${plural(summary.runs, "repetition")}**, every one with the stack refusing or dropping connections, so the experiment never reached the fix. Check the platform state dump in the run (evictions, DiskPressure, a crashed pod), then re-run the failed jobs. This run does not count toward the flake lifecycle.`,
      "",
      `If the flake itself is a platform crash, this heading hides a real reproduction: the dump will show the crash.`,
      "",
    );
  } else if (summary.verdict === "reproduced") {
    L.push(
      `### ❌ flake focus (${target}) — the flake STILL reproduces`,
      "",
      `\`${summary.pattern}\` failed **${summary.failed} of ${plural(summary.runs, "repetition")}**.`,
      "",
    );
  } else if (control.kind === "inconclusive") {
    // Lead with the control's failure rather than a ✅ a reader would take as "fixed".
    L.push(
      `### ⚠️ flake focus (${target}) — clean, but the control did not reproduce either`,
      "",
      `\`${summary.pattern}\` passed **${summary.runs}/${summary.runs}** here — and also passed ${control.baseRuns}/${control.baseRuns} on the base${baseRefLabel}. The flake never fired in this experiment at all, so a clean run is not evidence the fix works.`,
      "",
    );
  } else if (control.kind === "strong") {
    L.push(
      control.strength === "tight"
        ? `### ✅ flake focus (${target}) — fixed: it fires on the base, not here`
        : `### ✅ flake focus (${target}) — clean here, but the control is weak (${control.baseFailed}/${control.baseRuns} on the base)`,
      "",
      `\`${summary.pattern}\` failed **${control.baseFailed}/${control.baseRuns}** on the base${baseRefLabel} and **0/${summary.runs}** on this PR.`,
      "",
    );
  } else {
    L.push(
      `### ✅ flake focus (${target}) — no reproduction in ${plural(summary.runs, "repetition")}`,
      "",
      `\`${summary.pattern}\` passed **${summary.runs}/${summary.runs}**.`,
      "",
    );
  }

  // Only a tight control proves a fix.
  const fixed =
    summary.verdict === "fixed" && control.kind === "strong" && control.strength === "tight";
  if (summary.verdict !== "not-run" && summary.verdict !== "platform-lost" && !fixed)
    L.push(
      `> **Not a fix.** Close this PR, or change the experiment until the control fires. See "The flake lifecycle" in AGENTS.md.`,
      "",
    );

  if (summary.matched.length) {
    L.push("", "| targeted test | runs | passed | failed |", "|---|---:|---:|---:|");
    for (const s of summary.matched)
      L.push(`| \`${s.fullTitle}\` | ${s.runs} | ${s.passed} | ${s.failed} |`);
  }

  if (summary.verdict !== "not-run" && control.kind !== "none") {
    L.push(
      "",
      `#### Control — the same test on the base${baseRefLabel}`,
      "",
      "| | repetitions | failures |",
      "|---|---:|---:|",
      `| base${baseRefLabel} | ${control.baseRuns} | ${control.baseFailed} |`,
      `| this PR | ${summary.runs} | ${summary.failed} |`,
      "",
    );
    if (control.kind === "strong") {
      L.push(
        control.strength === "tight"
          ? `The flake fires on the base at **${pct(control.baseRate)}** and not at all here. If this branch still flaked at that rate, ${plural(summary.runs, "clean run")} in a row would happen only about **${pct(control.pAllCleanAtBaseRate)}** of the time — so this is a real change in behaviour, bounded rather than proven.`
          : `⚠️ **The control is too weak to conclude much.** The base only failed ${control.baseFailed}/${control.baseRuns} (**${pct(control.baseRate)}**), so even if this branch still flaked at exactly that rate, ${plural(summary.runs, "clean run")} in a row would happen about **${pct(control.pAllCleanAtBaseRate)}** of the time — luck explains this result almost as well as a fix does. ${budgetAdvice(target, control.baseRate, "base's")}`,
      );
      // A tight control needs no remedy; a loose one got the sizing clause above.
      if (control.strength === "loose") sized = true;
    } else if (control.kind === "inconclusive") {
      // The remedy differs by target: a full run is already under the label the fast
      // nudge would name, so the budget and the mode are the knobs it has left.
      const { key, cap, maxShards } = budgetKnob(target);
      // With no failures on the base there is no rate here to size a budget from, so
      // borrow the nightly window's when it has one.
      const sizedClause =
        history?.rate > 0 ? ` ${budgetAdvice(target, history.rate, `nightly \`${historyRef}\``)}` : "";
      sized = sizedClause !== "";
      L.push(
        runner === "vitest"
          ? `**The experiment had no power.** The flake did not fire on the base either, so this run cannot distinguish "fixed" from "did not happen to fire". Raise the repetitions with \`${key}: <n>\` (cap ${cap}) and \`flake-shards: <n>\` (up to ${maxShards} runners) in the PR description, or add \`flake-mode: contention\` with more \`flake-specs:\` files so it runs alongside other tests.${sizedClause}`
          : target === "full"
          ? `**The experiment had no power.** The flake did not fire on the base either, so this run cannot distinguish "fixed" from "did not happen to fire". This is already the strongest target there is, so the experiment itself is the knob: raise the repetitions with \`${key}: <n>\` (cap ${cap}) and \`flake-shards: <n>\` (up to ${maxShards} runners) in the PR description, or add \`flake-specs:\` so the test runs under cross-spec contention rather than alone.${sizedClause}`
          : `**The experiment had no power.** The flake did not fire on the base either, so this run cannot distinguish "fixed" from "did not happen to fire". Raise the repetitions with \`${key}: <n>\` (cap ${cap}) and \`flake-shards: <n>\` (up to ${maxShards} runners) in the PR description, add \`flake-specs:\` so it runs under contention, or — if it was seen on the nightly \`e2e-full\` — use the \`e2e-full-flake-check\` label, since the fast stack cannot produce those conditions at all.${sizedClause}`,
      );
      // `flake-specs:` silently buys the smaller contention budget, which is how a
      // PR ends up with less power than the default it thought it was getting.
      if (mode === "contention")
        L.push(
          "",
          `Note: this ran in **contention** mode over \`${specs}\`, whose default budget is deliberately smaller than the targeted one (each repetition is every test in those files). To hammer the single test at the bigger budget while keeping the specs line, add \`flake-mode: targeted\`.`,
        );
    }
    else if (control.kind === "worse")
      L.push(
        `⚠️ It failed **more** here than on the base. At these sample sizes that is not proof of a regression, but this PR has not fixed the flake.`,
      );
    else
      L.push(
        `It still fails here, though less often than on the base — a rate change, not a fix.`,
      );
  } else if (summary.verdict === "fixed" && baseline) {
    // A control was attempted and yielded nothing to compare against.
    L.push(
      "",
      `#### Control — none`,
      "",
      control.noneReason === "no-tests"
        ? `The control run on the base${baseRefLabel} executed **no tests at all** — its stack failed to start, so this is an infrastructure failure, not a verdict. The clean run above stands alone; see the \`control\` step in the job log.`
        : `The same pattern matched no test that ran on the base${baseRefLabel} (renamed in this PR? added by it?), so there is no baseline rate to compare against and the clean run above stands alone.`,
    );
  }

  // Prior evidence from the nightly window: whether the flake is live on main at all.
  if (history && history.ran > 0) {
    // A night that repeated the spec shows its rate; a single pass stays F / ·.
    const cell = (r) => {
      if (!r.ran) return "`–`";
      if (r.totalRuns > 1)
        return r.failed ? `**${r.failedRuns}/${r.totalRuns}**` : `\`0/${r.totalRuns}\``;
      return r.failed ? "**F**" : "`·`";
    };
    const seq = history.runs.map(cell).join(" ");
    L.push(
      "",
      `#### On \`${historyRef}\` recently — ${history.failed}/${history.ran} nightly ${history.ran === 1 ? "run" : "runs"}`,
      "",
      `${seq}  <sub>oldest → newest; a cell is that night's failures over repetitions (\`F\` / \`·\` for a night that ran one pass); \`–\` = the spec did not run (lost shard)</sub>`,
      "",
    );
    // A clean control while the nightly still fails the spec is an unrepresentative
    // control, not a fix.
    if (summary.verdict === "fixed" && history.failed > 0 && (control.kind === "inconclusive" || control.kind === "none"))
      L.push(
        `⚠️ **This flake is live on \`${historyRef}\` but the control did not reproduce it.** That makes the control unrepresentative of the conditions the flake needs, not the flake fixed. Treat the clean run above as *no reproduction under these conditions*, and change the experiment until the control fires too. ${sized ? "The budget that would take is sized above." : budgetAdvice(target, history.rate, `nightly \`${historyRef}\``)}`,
        "",
      );
    else if (history.failed === 0)
      L.push(
        `The spec passed every nightly in this window, so there is no live reproduction on \`${historyRef}\` to fix — check the flake is not already gone, or that \`flake-test:\` names the right test.`,
        "",
      );
  }

  const failing = summary.matched.filter((s) => s.errors.length);
  if (failing.length) {
    L.push("", "<details><summary>Failure output</summary>", "");
    for (const s of failing) {
      L.push(`**\`${s.fullTitle}\`** — ${plural(s.errors.length, "failed repetition")}`, "", "```");
      // One excerpt per distinct error, so a different error among identical timeouts
      // is visible.
      for (const e of [...new Set(s.errors)].slice(0, 3)) L.push(e, "");
      L.push("```", "");
    }
    L.push("</details>");
  }

  if (summary.others.length) {
    L.push(
      "",
      `<details><summary>⚠️ ${plural(summary.others.length, "other test")} also failed — not the targeted flake</summary>`,
      "",
    );
    for (const s of summary.others.slice(0, 20))
      L.push(`- \`${s.fullTitle}\` — ${plural(s.failed, "failure")}`);
    L.push("", "</details>");
  }

  L.push("", "<sub>");
  L.push(
    `Mode: **${mode === "contention" ? `contention (\`${specs}\`)` : runner === "vitest" ? `targeted (\`-t\` in \`${specs}\`)` : "targeted (`-g`)"}** · ${targetLabel}${runUrl ? ` · [run log & traces](${runUrl})` : ""}${reproLine(reproUrl, reproSha, reproHooks)}${knobsLine(knobs)}`,
  );
  if (summary.verdict === "fixed") {
    L.push(
      `<br>“No reproduction in ${plural(summary.runs, "run")}” is not proof of a fix — it bounds how often the flake can still fire.`,
    );
    if (suggestFull)
      L.push(
        `<br>⚠️ This ran the FAST target, which has no workspace pods — no cold boots, no node CPU saturation, no provisioning contention, i.e. none of the machinery most nightly \`e2e-full\` flakes live in. If the flake was seen there, a green run here shows no <em>regression</em>; add the <code>e2e-full-flake-check</code> label for evidence it is fixed.`,
      );
  }
  L.push("</sub>", "");
  return L.join("\n");
}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--suggest-full") out.suggestFull = true;
    else if (a === "--reproduction") out.reproduction = true;
    // Repeatable: the nightly window is several runs, so these accumulate.
    else if (a === "--history" || a === "--history-label") {
      const k = a === "--history" ? "history" : "historyLabel";
      (out[k] ??= []).push(argv[++i]);
    } else if (a.startsWith("--")) out[a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = argv[++i];
    else out._.push(a);
  }
  return out;
}

function main(argv) {
  const args = parseArgs(argv);
  const file = args._[0];
  const pattern = args.pattern || "";
  if (!file || !pattern) {
    console.error("usage: flake-focus-report.mjs <report.json> --pattern <p> [--target fast|full] …");
    process.exit(2);
  }

  let summary;
  try {
    summary = summarize(JSON.parse(readFileSync(file, "utf8")), pattern);
  } catch (err) {
    // No readable report means the run died before writing one; say so rather than
    // render a verdict off missing data.
    const body = [
      `### ⚠️ flake focus (${args.target || "fast"}) — no report to summarise`,
      "",
      `The run produced no readable ${args.runner === "vitest" ? "vitest" : "Playwright"} JSON report (\`${err.message}\`), so whether \`${pattern}\` reproduced is unknown. See the job log${args.runUrl ? ` — [run](${args.runUrl})` : ""}.`,
      "",
    ].join("\n");
    process.stdout.write(body);
    writeOutputs({ verdict: "unknown", runs: 0, failed: 0, matched: 0 });
    return;
  }

  // The control is best-effort: it is expected to fail tests, may not have run, and
  // its report may be missing.
  let baseline = null;
  if (args.baseline) {
    try {
      baseline = summarize(JSON.parse(readFileSync(args.baseline, "utf8")), pattern);
    } catch {
      baseline = { runs: 0, failed: 0, matched: [] };
    }
  }

  // The nightly window is best-effort too.
  let history = null;
  if (args.history?.length) {
    const reports = [];
    const labels = [];
    for (const [i, f] of args.history.entries()) {
      try {
        reports.push(JSON.parse(readFileSync(f, "utf8")));
        labels.push(args.historyLabel?.[i] ?? "");
      } catch {
        // Skip this run rather than the window.
      }
    }
    if (reports.length) history = summarizeHistory(reports, pattern, labels);
  }

  const control = compareToBaseline(summary, baseline);
  const render = args.reproduction ? renderReproduction : renderMarkdown;
  process.stdout.write(render(summary, { ...args, baseline, history }));
  writeOutputs({
    verdict: summary.verdict,
    runs: summary.runs,
    failed: summary.failed,
    matched: summary.matched.length,
    control: control.kind,
    base_failed: control.baseFailed ?? 0,
    base_runs: control.baseRuns ?? 0,
    history_runs: history?.ran ?? 0,
    history_failed: history?.failed ?? 0,
  });
}

function writeOutputs(outputs) {
  if (!process.env.GITHUB_OUTPUT) return;
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    Object.entries(outputs)
      .map(([k, v]) => `${k}=${v}\n`)
      .join(""),
  );
}

// Run only as a CLI, so the spec can import the pure functions above.
if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) main(process.argv.slice(2));
