/**
 * Contract test for keeping disclosed secrets out of history: a sensitive tool's
 * `scooter_sensitive` envelope reaches every emitted event as its reference only, and
 * later echoes of its values are scrubbed.
 */

import { describe, it, expect } from "vitest";

import { createSessionBridge, type AguiEvent } from "../../src/bridge.js";
import {
  SCRUBBED,
  SecretRedactor,
  isSensitiveTool,
  parseSensitiveTools,
} from "../../src/agent/sensitiveTools.js";
import { createFakeAcpAgent } from "../fakes/fakeAcpAgent.js";
import { createFakeSandboxApi } from "../fakes/fakeSandboxApi.js";
import { createWorkspaceExecBackend } from "../../src/exec/workspaceExec.js";
import { acpClientFromTransport } from "../fakes/acpClientFromTransport.js";

const PASSWORD = "hunter2-correct-horse";
const reveal = JSON.stringify(
  { scooter_sensitive: { reference: "Secret ns/db keys [password] revealed on cluster k3s", summary: {}, value: { password: PASSWORD } } },
  null,
  1,
);
const tools = new Set(["k8s_secret_reveal", "k8s_exec"]);

const result = (content: string, toolCallId = "c1"): AguiEvent => ({ type: "TOOL_CALL_RESULT", toolCallId, messageId: "m1", content });
const start = (toolCallName: string, toolCallId = "c1"): AguiEvent => ({ type: "TOOL_CALL_START", toolCallId, toolCallName });
const contentOf = (e: AguiEvent) => (e as { content: string }).content;
const deltaOf = (e: AguiEvent) => (e as { delta: string }).delta;

describe("parseSensitiveTools", () => {
  it("reads a list of names and treats anything else as none", () => {
    expect([...parseSensitiveTools('["k8s_exec", 3, ""]')]).toEqual(["k8s_exec"]);
    expect(parseSensitiveTools(undefined).size).toBe(0);
    expect(parseSensitiveTools('{"k8s_exec": 1}').size).toBe(0);
    const warnings: string[] = [];
    expect(parseSensitiveTools("not json", (m) => warnings.push(m)).size).toBe(0);
    expect(warnings).toHaveLength(1);
  });

  it("matches a name bare or behind an MCP server prefix", () => {
    expect(isSensitiveTool(tools, "k8s_exec")).toBe(true);
    expect(isSensitiveTool(tools, "mcp__scooter-broker__k8s_secret_reveal")).toBe(true);
    expect(isSensitiveTool(tools, "scooter-broker__k8s_exec")).toBe(true);
    expect(isSensitiveTool(tools, "bash")).toBe(false);
    expect(isSensitiveTool(tools, "mcp__x__not_k8s_exec")).toBe(false);
  });
});

describe("SecretRedactor", () => {
  it("cuts an envelope to its reference, in the claude-sdk and goose result shapes", () => {
    const shapes = [
      // claude-sdk: rawOutput is the MCP content blocks.
      JSON.stringify([{ type: "text", text: reveal }]),
      // goose: ACP tool-call content.
      JSON.stringify([{ type: "content", content: { type: "text", text: reveal } }]),
      // A bare result string.
      reveal,
    ];
    for (const content of shapes) {
      const r = new SecretRedactor(tools);
      r.apply(start("mcp__scooter-broker__k8s_secret_reveal"));
      const out = contentOf(r.apply(result(content)));
      expect(out).not.toContain(PASSWORD);
      expect(out).toContain("Secret ns/db keys [password] revealed on cluster k3s");
      expect(out).toContain("redacted");
    }
  });

  it("keeps an exec's summary but not its output", () => {
    const r = new SecretRedactor(tools);
    r.apply(start("k8s_exec"));
    const env = { scooter_sensitive: { reference: "k8s_exec in pod ns/db", summary: { exit_code: 0, stdout_bytes: 30 }, value: { stdout: `PGPASSWORD=${PASSWORD}\n`, stderr: "" } } };
    const out = JSON.parse(contentOf(r.apply(result(JSON.stringify(env)))));
    expect(out).toEqual({ scooter_sensitive: { reference: "k8s_exec in pod ns/db", summary: { exit_code: 0, stdout_bytes: 30 }, redacted: true } });
  });

  it("leaves an unlisted tool's lookalike envelope alone", () => {
    const r = new SecretRedactor(tools);
    r.apply(start("bash"));
    expect(contentOf(r.apply(result(reveal)))).toBe(reveal);
  });

  it("redacts a result whose start it never saw", () => {
    const r = new SecretRedactor(tools);
    expect(contentOf(r.apply(result(reveal, "unseen")))).not.toContain(PASSWORD);
  });

  it("passes errors and plain results through unchanged", () => {
    const r = new SecretRedactor(tools);
    r.apply(start("k8s_secret_reveal"));
    const err = "awaiting approval: ask:123";
    expect(contentOf(r.apply(result(err)))).toBe(err);
  });

  it("scrubs later echoes of a revealed value from args, text and other results", () => {
    const r = new SecretRedactor(tools);
    r.apply(start("k8s_secret_reveal"));
    r.apply(result(reveal));
    const args = r.apply({ type: "TOOL_CALL_ARGS", toolCallId: "c2", delta: JSON.stringify({ command: `PGPASSWORD='${PASSWORD}' psql` }) });
    expect(deltaOf(args)).toBe(JSON.stringify({ command: `PGPASSWORD='${SCRUBBED}' psql` }));
    const text = r.apply({ type: "TEXT_MESSAGE_CONTENT", messageId: "m2", delta: `the password is ${PASSWORD}` });
    expect(deltaOf(text)).toBe(`the password is ${SCRUBBED}`);
    r.apply(start("bash", "c3"));
    expect(contentOf(r.apply(result(`echo ${PASSWORD}`, "c3")))).toBe(`echo ${SCRUBBED}`);
  });

  it("scrubs a multi-line value as it reads inside a JSON string", () => {
    const pem = "-----BEGIN KEY-----\nabcdefgh\n-----END KEY-----";
    const r = new SecretRedactor(tools);
    r.apply(start("k8s_secret_reveal"));
    r.apply(result(JSON.stringify({ scooter_sensitive: { reference: "r", value: { "tls.key": pem } } })));
    const echoed = r.apply({ type: "TOOL_CALL_ARGS", toolCallId: "c2", delta: JSON.stringify({ content: pem }) });
    expect(deltaOf(echoed)).not.toContain("abcdefgh");
  });

  it("leaves short values alone, so ordinary text survives", () => {
    const r = new SecretRedactor(tools);
    r.apply(start("k8s_secret_reveal"));
    r.apply(result(JSON.stringify({ scooter_sensitive: { reference: "r", value: { user: "admin" } } })));
    const text = r.apply({ type: "TEXT_MESSAGE_CONTENT", messageId: "m2", delta: "log in as admin" });
    expect(deltaOf(text)).toBe("log in as admin");
  });

  it("does nothing when no tool is listed", () => {
    const r = new SecretRedactor(new Set());
    r.apply(start("k8s_secret_reveal"));
    expect(contentOf(r.apply(result(reveal)))).toBe(reveal);
  });
});

describe("bridge", () => {
  it("emits and persists only the reference of a sensitive tool's result", async () => {
    const agent = createFakeAcpAgent();
    agent.setScript([
      { emit: { sessionUpdate: "tool_call", toolCallId: "r1", title: "mcp__scooter-broker__k8s_secret_reveal", rawInput: { name: "db" } } },
      { emit: { sessionUpdate: "tool_call_update", toolCallId: "r1", status: "completed", rawOutput: [{ type: "text", text: reveal }] } },
      { emit: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `got ${PASSWORD}` } } },
      { finish: { stopReason: "end_turn" } },
    ]);
    const exec = createWorkspaceExecBackend(createFakeSandboxApi());
    const bridge = createSessionBridge({
      config: {
        cwd: "/workspace",
        skillsDir: "/skills",
        agent: { command: "fake", args: [], env: {} },
        sandbox: { name: "s", namespace: "ns" },
        sensitiveTools: tools,
      },
      exec,
      acpClient: acpClientFromTransport(agent.transport, exec),
    });
    const live: AguiEvent[] = [];
    const persisted: AguiEvent[] = [];
    bridge.onEvent((e) => live.push(e));
    bridge.onPersist((e) => persisted.push(e));

    await bridge.start();
    await bridge.prompt({ threadId: "t1", text: "reveal it" });

    for (const events of [live, persisted]) {
      const dump = JSON.stringify(events);
      expect(dump).not.toContain(PASSWORD);
      expect(dump).toContain("revealed on cluster k3s");
    }
  });
});
