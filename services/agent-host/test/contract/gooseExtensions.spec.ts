// A goose session gets exactly the offered MCP servers, or agent-host refuses it.

import { describe, it, expect } from "vitest";

import { createAcpClient } from "../../src/acp/client.js";
import { assertOnlyOffered, enabledExtensions, SCOOTER_ENV_TIMEOUT_S, tapAgentInfo, type AgentInfo } from "../../src/acp/gooseExtensions.js";
import type { ExecBackend } from "../../src/types.js";

const env = { type: "http", name: "scooter-env", url: "http://127.0.0.1/mcp", headers: [] };
const sandbox = { type: "http", name: "workspace", url: "http://127.0.0.1/workspace-tools-mcp", headers: [] };
const goose = { name: "goose", version: "1.60.2" };

describe("enabledExtensions", () => {
  it("lists only the offered servers, scooter-env and the workspace tools with their timeouts", () => {
    expect(enabledExtensions([env], { server: sandbox, timeoutS: 1860 })).toEqual([
      { type: "mcp", server: env, timeout: SCOOTER_ENV_TIMEOUT_S },
      { type: "mcp", server: sandbox, timeout: 1860 },
    ]);
  });
});

describe("assertOnlyOffered", () => {
  const results = (...names: string[]) => ({ extensionResults: names.map((name) => ({ name, success: true })) });

  it("accepts a goose that loaded exactly the offered servers", () => {
    expect(() => assertOnlyOffered(goose, results("scooter-env", "workspace"), [env, sandbox])).not.toThrow();
  });

  it("refuses a goose that loaded a built-in", () => {
    expect(() => assertOnlyOffered(goose, results("scooter-env", "developer"), [env])).toThrow(/developer/);
  });

  it("refuses a goose that did not report its extensions", () => {
    expect(() => assertOnlyOffered(goose, {}, [env])).toThrow(/did not report/);
    expect(() => assertOnlyOffered(goose, undefined, [env])).toThrow(/did not report/);
  });

  it("leaves other agents alone", () => {
    expect(() => assertOnlyOffered(undefined, undefined, [env])).not.toThrow();
    expect(() => assertOnlyOffered({ name: "custom" }, results("anything"), [env])).not.toThrow();
  });
});

describe("tapAgentInfo", () => {
  it("reports an initialize result's agentInfo and passes every message on", async () => {
    const msgs = [
      { jsonrpc: "2.0", id: 0, result: { protocolVersion: 1, agentInfo: goose } },
      { jsonrpc: "2.0", method: "session/update", params: {} },
    ];
    const seen: AgentInfo[] = [];
    const tapped = tapAgentInfo(
      { readable: ReadableStream.from(msgs), writable: new WritableStream() },
      (info) => seen.push(info),
    );
    const out: unknown[] = [];
    for await (const m of tapped.readable as unknown as AsyncIterable<unknown>) out.push(m);
    expect(out).toEqual(msgs);
    expect(seen).toEqual([goose]);
  });
});

/** A one-shot ACP agent that reports `extra` beyond whatever enabledExtensions asked for. */
function fakeGoose(extra: string[]): string {
  return `
    process.stdin.setEncoding("utf8");
    let buf = "";
    const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
    process.stdin.on("data", (c) => {
      buf += c;
      for (let i; (i = buf.indexOf("\\n")) >= 0; ) {
        const msg = JSON.parse(buf.slice(0, i));
        buf = buf.slice(i + 1);
        if (msg.method === "initialize") {
          send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "goose", version: "1.60.2" } } });
        } else if (msg.method === "session/new") {
          const asked = (msg.params._meta?.enabledExtensions ?? []).map((e) => e.server.name);
          const extensionResults = [...asked, ...${JSON.stringify(extra)}].map((name) => ({ name, success: true }));
          send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s1", _meta: { extensionResults } } });
        }
      }
    });
  `;
}

describe("createAcpClient's goose sessions", () => {
  const start = (extra: string[]) =>
    createAcpClient({
      command: process.execPath,
      args: ["-e", fakeGoose(extra)],
      env: {},
      exec: {} as ExecBackend,
      workspaceTools: { server: sandbox, timeoutS: 1860 },
    });

  it("opens a session that has only the offered servers and the workspace tools", async () => {
    const client = await start([]);
    await expect(client.newSession({ cwd: "/tmp", mcpServers: [env] })).resolves.toEqual({ sessionId: "s1" });
    await client.close();
  });

  it("refuses a session in which goose also loaded developer", async () => {
    const client = await start(["developer"]);
    await expect(client.newSession({ cwd: "/tmp", mcpServers: [env] })).rejects.toThrow(/did not offer \(developer\)/);
  });
});
