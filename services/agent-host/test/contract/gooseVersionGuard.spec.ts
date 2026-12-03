// goose >= 1.57 runs developer tools on agent-host; it must be refused.
import { describe, it, expect } from "vitest";

import { assertToolsRouteToSandbox, tapAgentInfo, type AgentInfo } from "../../src/acp/gooseVersionGuard.js";
import { createAcpClient } from "../../src/acp/client.js";
import type { ExecBackend } from "../../src/types.js";

describe("assertToolsRouteToSandbox", () => {
  it.each(["1.55.0", "1.56.9", "v1.56.0", "1.9.0"])("accepts goose %s", (version) => {
    expect(() => assertToolsRouteToSandbox({ name: "goose", version })).not.toThrow();
  });

  it.each(["1.57.0", "1.60.2", "2.0.0", "1.57.0-rc1"])("refuses goose %s", (version) => {
    expect(() => assertToolsRouteToSandbox({ name: "goose", version })).toThrow(/not in the sandbox/);
  });

  it("refuses a goose with no parseable version", () => {
    expect(() => assertToolsRouteToSandbox({ name: "goose" })).toThrow(/unknown version/);
    expect(() => assertToolsRouteToSandbox({ name: "goose", version: "dev" })).toThrow();
  });

  it("leaves other agents alone", () => {
    expect(() => assertToolsRouteToSandbox(undefined)).not.toThrow();
    expect(() => assertToolsRouteToSandbox({ name: "claude-code", version: "9.0.0" })).not.toThrow();
  });
});

describe("tapAgentInfo", () => {
  it("reports an initialize result's agentInfo and passes every message on", async () => {
    const msgs = [
      { jsonrpc: "2.0", id: 0, result: { protocolVersion: 1, agentInfo: { name: "goose", version: "1.60.2" } } },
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
    expect(seen).toEqual([{ name: "goose", version: "1.60.2" }]);
  });
});

/** A one-shot ACP agent that answers initialize as the given goose version. */
function fakeGooseScript(version: string): string {
  return `
    process.stdin.setEncoding("utf8");
    let buf = "";
    process.stdin.on("data", (c) => {
      buf += c;
      for (let i; (i = buf.indexOf("\\n")) >= 0; ) {
        const msg = JSON.parse(buf.slice(0, i));
        buf = buf.slice(i + 1);
        if (msg.method === "initialize") {
          const result = { protocolVersion: 1, agentInfo: { name: "goose", version: ${JSON.stringify(version)} } };
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
        }
      }
    });
  `;
}

describe("createAcpClient refuses an unrouted goose", () => {
  const exec = {} as ExecBackend;

  it("rejects goose 1.60.2 and stops the child", async () => {
    const started = createAcpClient({ command: process.execPath, args: ["-e", fakeGooseScript("1.60.2")], env: {}, exec });
    await expect(started).rejects.toThrow(/goose 1\.60\.2 runs its developer tools on agent-host/);
  });

  it("accepts goose 1.55.0", async () => {
    const client = await createAcpClient({ command: process.execPath, args: ["-e", fakeGooseScript("1.55.0")], env: {}, exec });
    await client.close();
  });
});
