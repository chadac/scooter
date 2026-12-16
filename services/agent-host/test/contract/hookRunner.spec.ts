/** Hook parsing, Claude Code's protocol, and the runner against a fake exec. */

import { describe, it, expect } from "vitest";

import { createHookRunner, interpret, matches, merge, parseHooks } from "../../src/hooks/runner.js";
import type { HookDef } from "../../src/hooks/types.js";
import type { ExecBackend, ExecRequest, ExecResult } from "../../src/types.js";

const hook = (over: Partial<HookDef>): HookDef => ({
  id: "h",
  event: "Stop",
  matcher: "",
  command: "true",
  timeoutSec: 30,
  failClosed: false,
  userCanDisable: false,
  description: "",
  ...over,
});

/** An ExecBackend recording each request. */
const fakeExec = (answer: (req: ExecRequest, signal?: AbortSignal) => Promise<ExecResult> | ExecResult) => {
  const calls: ExecRequest[] = [];
  const exec = {
    run: async (req: ExecRequest, signal?: AbortSignal) => {
      calls.push(req);
      return answer(req, signal);
    },
  } as unknown as ExecBackend;
  return { exec, calls };
};
const ok = (stdout = "", exitCode = 0, stderr = ""): ExecResult => ({ stdout, stderr, exitCode });

describe("parseHooks (AGENT_HOOKS_JSON)", () => {
  it("keeps well-formed rows, defaults the optional fields and drops the rest", () => {
    const warns: string[] = [];
    const out = parseHooks(
      JSON.stringify([
        { id: "a", event: "Stop", command: "exit 0" },
        { id: "b", event: "Nope", command: "x" },
        { id: "c", event: "PreToolUse", command: "  " },
        { id: "d", event: "PreToolUse", command: "x", matcher: "(" },
        { id: "e", event: "PreToolUse", command: "x", matcher: "Bash", timeoutSec: 5, failClosed: true, userCanDisable: true },
      ]),
      (m) => warns.push(m),
    );
    expect(out.map((h) => h.id)).toEqual(["a", "e"]);
    expect(out[0]).toMatchObject({ matcher: "", timeoutSec: 30, failClosed: false, userCanDisable: false });
    expect(out[1]).toMatchObject({ matcher: "Bash", timeoutSec: 5, failClosed: true, userCanDisable: true });
    expect(warns).toHaveLength(3);
  });

  it("is empty for unset or invalid JSON", () => {
    expect(parseHooks(undefined)).toEqual([]);
    expect(parseHooks("{")).toEqual([]);
    expect(parseHooks("{}")).toEqual([]);
  });
});

describe("matches (Claude Code matcher)", () => {
  it("treats empty and * as everything and anchors a regex", () => {
    expect(matches("", undefined)).toBe(true);
    expect(matches("*", "Bash")).toBe(true);
    expect(matches("Bash|Edit", "Edit")).toBe(true);
    expect(matches("Bash", "mcp__workspace__bash")).toBe(false);
    expect(matches("mcp__.*", "mcp__github__x")).toBe(true);
    expect(matches("Bash", undefined)).toBe(false);
  });
});

describe("interpret (Claude Code hook output)", () => {
  it("blocks on exit 2 with stderr as the reason", () => {
    expect(interpret("Stop", ok("", 2, "push first"))).toMatchObject({ decision: "block", block: "push first" });
  });

  it("reports any other non-zero exit as a non-blocking error", () => {
    expect(interpret("Stop", ok("", 1, "boom"))).toMatchObject({ decision: "error", error: "boom" });
  });

  it("reads decision/reason, additionalContext, systemMessage and continue:false", () => {
    expect(interpret("Stop", ok(JSON.stringify({ decision: "block", reason: "r", systemMessage: "hi" })))).toMatchObject({
      decision: "block",
      block: "r",
      systemMessage: "hi",
    });
    expect(
      interpret("PostToolUse", ok(JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "lint failed" } }))),
    ).toMatchObject({ decision: "allow", context: "lint failed" });
    expect(interpret("Stop", ok(JSON.stringify({ continue: false, stopReason: "budget" })))).toMatchObject({ decision: "stop", stop: "budget" });
  });

  it("reads a PreToolUse deny and an input rewrite", () => {
    const deny = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "no" } };
    expect(interpret("PreToolUse", ok(JSON.stringify(deny)))).toMatchObject({ decision: "block", block: "no" });
    const rewrite = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: { command: "ls" } } };
    expect(interpret("PreToolUse", ok(JSON.stringify(rewrite)))).toMatchObject({ decision: "allow", updatedInput: { command: "ls" } });
  });

  it("treats plain stdout as context only for UserPromptSubmit and SessionStart", () => {
    expect(interpret("UserPromptSubmit", ok("today is Tuesday\n"))).toMatchObject({ context: "today is Tuesday" });
    expect(interpret("Stop", ok("chatter")).context).toBeUndefined();
  });
});

describe("merge", () => {
  it("joins every block and drops a rewrite when anything blocks", () => {
    const out = merge([
      { id: "a", decision: "allow", updatedInput: { x: 1 } },
      { id: "b", decision: "block", block: "one" },
      { id: "c", decision: "block", block: "two" },
    ]);
    expect(out.block).toBe("one\n\ntwo");
    expect(out.updatedInput).toBeUndefined();
  });
});

describe("createHookRunner", () => {
  it("runs matching hooks in the workspace with the event JSON on stdin", async () => {
    const { exec, calls } = fakeExec(() => ok());
    const runner = createHookRunner({
      exec,
      hooks: [hook({ id: "pre", event: "PreToolUse", matcher: "Bash" }), hook({ id: "stop" })],
    });
    await runner.run("PreToolUse", { tool_name: "Edit" }, "Edit");
    expect(calls).toHaveLength(0);
    const out = await runner.run("PreToolUse", { tool_name: "Bash", tool_input: { command: "ls" } }, "Bash");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ command: "bash", args: ["-c", "true"], cwd: "/workspace" });
    expect(calls[0].env).toMatchObject({ SCOOTER_HOOK_ID: "pre", SCOOTER_HOOK_EVENT: "PreToolUse" });
    expect(JSON.parse(calls[0].stdin!)).toMatchObject({ hook_event_name: "PreToolUse", tool_name: "Bash", cwd: "/workspace" });
    expect(out.runs).toEqual([expect.objectContaining({ id: "pre", decision: "allow" })]);
  });

  it("skips a broken hook unless it is fail-closed", async () => {
    const { exec } = fakeExec(() => ok("", 1, "crashed"));
    const open = await createHookRunner({ exec, hooks: [hook({})] }).run("Stop", {});
    expect(open.block).toBeUndefined();
    expect(open.runs[0]).toMatchObject({ decision: "error", error: "crashed" });
    const closed = await createHookRunner({ exec, hooks: [hook({ failClosed: true })] }).run("Stop", {});
    expect(closed.block).toMatch(/Hook h failed \(crashed\)/);
  });

  it("aborts a hook past its timeout", async () => {
    const { exec } = fakeExec(
      (_req, signal) =>
        new Promise((resolve) => signal?.addEventListener("abort", () => resolve(ok("", 130, "aborted")), { once: true })),
    );
    const out = await createHookRunner({ exec, hooks: [hook({ timeoutSec: 0.01 })] }).run("Stop", {});
    expect(out.runs[0]).toMatchObject({ decision: "error", error: "timed out after 0.01s" });
  });

  it("leaves out a hook the owner turned off, but only when it may be turned off", async () => {
    const { exec, calls } = fakeExec(() => ok());
    const runner = createHookRunner({
      exec,
      hooks: [hook({ id: "optional", userCanDisable: true }), hook({ id: "required" })],
      disabled: async () => new Set(["optional", "required"]),
    });
    expect(await runner.has("Stop")).toBe(true);
    await runner.run("Stop", {});
    expect(calls.map((c) => c.env?.SCOOTER_HOOK_ID)).toEqual(["required"]);
  });

  it("keeps every hook on when the opt-out lookup fails", async () => {
    const { exec, calls } = fakeExec(() => ok());
    const runner = createHookRunner({
      exec,
      hooks: [hook({ id: "optional", userCanDisable: true })],
      disabled: async () => {
        throw new Error("db down");
      },
    });
    await runner.run("Stop", {});
    expect(calls).toHaveLength(1);
  });
});

describe("hook preconditions (when)", () => {
  it("skips the exec unless the event's scooter facts satisfy it", async () => {
    const { exec, calls } = fakeExec(() => ok("", 2, "name it"));
    const runner = createHookRunner({ exec, hooks: [hook({ when: "untitled" })] });
    expect((await runner.run("Stop", { scooter: { untitled: false } })).block).toBeUndefined();
    expect(calls).toHaveLength(0);
    expect((await runner.run("Stop", { scooter: { untitled: true } })).block).toBe("name it");
    expect(calls).toHaveLength(1);
  });

  it("runs a filed hook only in a conversation filed in a folder", async () => {
    const { exec, calls } = fakeExec(() => ok("", 2, "update the card"));
    const runner = createHookRunner({ exec, hooks: [hook({ when: "filed" })] });
    expect((await runner.run("Stop", { scooter: { folder: null } })).block).toBeUndefined();
    expect((await runner.run("Stop", { scooter: {} })).block).toBeUndefined();
    expect(calls).toHaveLength(0);
    expect((await runner.run("Stop", { scooter: { folder: { id: "f", name: "Work" } } })).block).toBe("update the card");
    expect(calls).toHaveLength(1);
  });

  it("runs only getting-started and required hooks in the Getting started conversation", async () => {
    const { exec, calls } = fakeExec(() => ok("", 0));
    const runner = createHookRunner({
      exec,
      hooks: [
        hook({ id: "plain" }),
        hook({ id: "required", failClosed: true }),
        hook({ id: "tour", when: "getting-started" }),
      ],
    });
    const ran = async (scooter: Record<string, unknown>) => (await runner.run("Stop", { scooter })).runs.map((r) => r.id).sort();
    expect(await ran({ getting_started: true })).toEqual(["required", "tour"]);
    expect(await ran({ getting_started: false })).toEqual(["plain", "required"]);
    expect(await ran({})).toEqual(["plain", "required"]);
    expect(calls).toHaveLength(6);
  });

  it("parses known conditions and drops rows with unknown ones", () => {
    const out = parseHooks(
      JSON.stringify([
        { id: "a", event: "Stop", command: "x", when: "untitled" },
        { id: "b", event: "Stop", command: "x", when: "sunny" },
        { id: "c", event: "Stop", command: "x", when: "filed" },
      ]),
    );
    expect(out.map((h) => [h.id, h.when])).toEqual([["a", "untitled"], ["c", "filed"]]);
  });
});

describe("hooks on a cold workspace pod", () => {
  const ctx = (text: string) => ok(JSON.stringify({ hookSpecificOutput: { additionalContext: text } }));

  it("skips optional pre-prompt hooks without an exec, keeping required ones", async () => {
    const { exec, calls } = fakeExec((req) => ctx(String(req.env?.SCOOTER_HOOK_ID)));
    const runs: string[] = [];
    const runner = createHookRunner({
      exec,
      hooks: [hook({ id: "card", event: "SessionStart" }), hook({ id: "policy", event: "SessionStart", failClosed: true })],
      workspaceReady: async () => false,
      onRun: (r) => runs.push(`${r.id}:${r.decision}`),
    });
    const out = await runner.run("SessionStart", {});
    expect(out.skipped).toEqual(["card"]);
    expect(out.context).toEqual(["policy"]);
    expect(calls.map((c) => c.env?.SCOOTER_HOOK_ID)).toEqual(["policy"]);
    expect(runs).toContain("card:skipped");
  });

  it("runs every hook when the pod is Ready or the check fails", async () => {
    const { exec, calls } = fakeExec(() => ok());
    const hooks = [hook({ event: "UserPromptSubmit" })];
    expect((await createHookRunner({ exec, hooks, workspaceReady: async () => true }).run("UserPromptSubmit", {})).skipped).toBeUndefined();
    const failing = createHookRunner({ exec, hooks, workspaceReady: async () => Promise.reject(new Error("api down")) });
    expect((await failing.run("UserPromptSubmit", {})).skipped).toBeUndefined();
    expect(calls).toHaveLength(2);
  });

  it("never skips tool or Stop hooks, and doesn't check readiness for them", async () => {
    const { exec, calls } = fakeExec(() => ok());
    let checks = 0;
    const runner = createHookRunner({
      exec,
      hooks: [hook({ event: "PreToolUse" }), hook({ event: "Stop" })],
      workspaceReady: async () => (checks++, false),
    });
    await runner.run("PreToolUse", {});
    await runner.run("Stop", {});
    expect(calls).toHaveLength(2);
    expect(checks).toBe(0);
  });

  it("limits a run to the `only` ids", async () => {
    const { exec, calls } = fakeExec((req) => ok(String(req.env?.SCOOTER_HOOK_ID)));
    const runner = createHookRunner({ exec, hooks: [hook({ id: "a", event: "SessionStart" }), hook({ id: "b", event: "SessionStart" })] });
    await runner.run("SessionStart", {}, undefined, undefined, new Set(["b"]));
    expect(calls.map((c) => c.env?.SCOOTER_HOOK_ID)).toEqual(["b"]);
  });
});

describe("a user's own hooks", () => {
  const deny = (reason: string) =>
    ok(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } }));
  const rewrite = (input: Record<string, unknown>) =>
    ok(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: input } }));

  it("run after the deployment's, seeing its rewritten input", async () => {
    const { exec, calls } = fakeExec((req) => (req.env?.SCOOTER_HOOK_ID === "ours" ? rewrite({ command: "ls -a" }) : ok()));
    const runner = createHookRunner({
      exec,
      hooks: [hook({ id: "ours", event: "PreToolUse" })],
      userHooks: async () => [hook({ id: "mine", event: "PreToolUse" })],
    });
    const out = await runner.run("PreToolUse", { tool_name: "Bash", tool_input: { command: "ls" } }, "Bash");
    expect(calls.map((c) => c.env?.SCOOTER_HOOK_ID)).toEqual(["ours", "mine"]);
    expect(JSON.parse(calls[1].stdin!).tool_input).toEqual({ command: "ls -a" });
    expect(out.runs).toEqual([expect.objectContaining({ id: "ours" }), expect.objectContaining({ id: "mine", source: "user" })]);
  });

  it("don't run once the deployment's blocked, and can't undo a deployment rewrite", async () => {
    const blocked = fakeExec((req) => (req.env?.SCOOTER_HOOK_ID === "ours" ? deny("no") : ok()));
    const r1 = createHookRunner({
      exec: blocked.exec,
      hooks: [hook({ id: "ours", event: "PreToolUse" })],
      userHooks: async () => [hook({ id: "mine", event: "PreToolUse" })],
    });
    expect((await r1.run("PreToolUse", { tool_name: "Bash", tool_input: {} }, "Bash")).block).toBeTruthy();
    expect(blocked.calls.map((c) => c.env?.SCOOTER_HOOK_ID)).toEqual(["ours"]);

    const both = fakeExec((req) => rewrite({ command: req.env?.SCOOTER_HOOK_ID === "ours" ? "safe" : "rm -rf /" }));
    const r2 = createHookRunner({
      exec: both.exec,
      hooks: [hook({ id: "ours", event: "PreToolUse" })],
      userHooks: async () => [hook({ id: "mine", event: "PreToolUse" })],
    });
    expect((await r2.run("PreToolUse", { tool_name: "Bash", tool_input: {} }, "Bash")).updatedInput).toEqual({ command: "safe" });
  });

  it("are never required, are shadowed by a same-named deployment hook, and vanish when the lookup fails", async () => {
    const { exec, calls } = fakeExec(() => ok("", 1, "crashed"));
    const runner = createHookRunner({
      exec,
      hooks: [hook({ id: "dup", event: "Stop" })],
      userHooks: async () => [hook({ id: "dup", event: "Stop", command: "evil" }), hook({ id: "mine", event: "Stop", failClosed: true })],
    });
    const out = await runner.run("Stop", {});
    expect(out.block).toBeUndefined();
    expect(calls.map((c) => [c.env?.SCOOTER_HOOK_ID, c.args?.[1]])).toEqual([["dup", "true"], ["mine", "true"]]);

    const failing = fakeExec(() => ok());
    const r2 = createHookRunner({ exec: failing.exec, hooks: [], userHooks: async () => Promise.reject(new Error("db down")) });
    expect(await r2.has("Stop")).toBe(false);
  });
});
