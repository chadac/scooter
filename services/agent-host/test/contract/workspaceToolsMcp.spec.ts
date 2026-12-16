// goose's shell and file tools reach only the token's conversation workspace.

import { createServer, type Server } from "node:http";

import { afterEach, describe, expect, it } from "vitest";

import { createWorkspaceToolsEndpoint } from "../../src/agent/workspaceToolsMcp.js";
import { mintConvToken } from "../../src/auth/convToken.js";
import type { ExecBackend, ExecRequest } from "../../src/types.js";

const SECRET = "sandbox-tools-secret";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
});

/** An exec backend that records each spawn and prints `out`. */
function fakeExec(out: string) {
  const spawned: ExecRequest[] = [];
  const exec = {
    spawn(req: ExecRequest) {
      spawned.push(req);
      return {
        id: `t${spawned.length}`,
        onOutput: (cb: (c: string) => void) => queueMicrotask(() => cb(out)),
        waitForExit: async () => {
          await new Promise((r) => setTimeout(r, 0));
          return { exitCode: 0 };
        },
        release: async () => {},
        kill: async () => {},
      };
    },
  } as unknown as ExecBackend;
  return { exec, spawned };
}

async function serve(execs: Record<string, ExecBackend>) {
  const endpoint = createWorkspaceToolsEndpoint({
    baseUrl: "http://127.0.0.1",
    convTokenSecret: SECRET,
    execFor: (id) => execs[id],
  });
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      void endpoint.handle(req, res, JSON.parse(Buffer.concat(chunks).toString() || "{}"));
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}/workspace-tools-mcp`;
}

function rpc(token: string | undefined, method: string, params: unknown) {
  return {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  };
}

describe("the workspace tools endpoint", () => {
  it("lists the shell and file tools", async () => {
    const url = await serve({ "conv-a": fakeExec("").exec });
    const res = await fetch(url, rpc(mintConvToken("conv-a", SECRET), "tools/list", {}));
    const text = await res.text();
    for (const name of ["bash", "read", "write", "edit", "glob", "grep"]) {
      expect(text).toContain(`"name":"${name}"`);
    }
  });

  it("runs bash through the conversation's exec backend", async () => {
    const a = fakeExec("hello from the workspace\n");
    const url = await serve({ "conv-a": a.exec });
    const res = await fetch(
      url,
      rpc(mintConvToken("conv-a", SECRET), "tools/call", { name: "bash", arguments: { command: "hostname" } }),
    );
    expect(await res.text()).toContain("hello from the workspace");
    expect(a.spawned).toEqual([expect.objectContaining({ command: "sh", args: ["-lc", "hostname"] })]);
  });

  it("REFUSES a request with no token", async () => {
    const url = await serve({ "conv-a": fakeExec("").exec });
    const res = await fetch(url, rpc(undefined, "tools/list", {}));
    expect(res.status).toBe(401);
  });

  it("REFUSES a conversation with no live workspace on this pod, touching no other", async () => {
    const a = fakeExec("");
    const url = await serve({ "conv-a": a.exec });
    const res = await fetch(
      url,
      rpc(mintConvToken("conv-b", SECRET), "tools/call", { name: "bash", arguments: { command: "id" } }),
    );
    expect(res.status).toBe(404);
    expect(a.spawned).toEqual([]);
  });
});
