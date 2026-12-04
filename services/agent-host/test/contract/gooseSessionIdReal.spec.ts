// The dev shell's goose, the one agent-host ships, under the conversation id.

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createAcpClient, type AcpClient } from "../../src/acp/client.js";
import { gooseSessionDbPath } from "../../src/acp/gooseSessionDb.js";
import type { ExecBackend } from "../../src/types.js";

const CONV = "c0ffee00-1234-4abc-9def-000000000001";

/** A stub OpenAI chat endpoint that also collects OTLP trace bodies. */
function stubServer() {
  const traces: Buffer[] = [];
  const server = http.createServer((req, res) => {
    const body: Buffer[] = [];
    req.on("data", (c: Buffer) => body.push(c));
    req.on("end", () => {
      if (req.url?.startsWith("/v1/traces")) {
        traces.push(Buffer.concat(body));
        res.writeHead(200, { "content-type": "application/x-protobuf" }).end();
        return;
      }
      if (req.url?.includes("chat/completions")) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        const chunk = (d: unknown) => res.write(`data: ${JSON.stringify(d)}\n\n`);
        const base = { id: "x", object: "chat.completion.chunk", created: 1, model: "gpt-4o" };
        chunk({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "hello from stub" }, finish_reason: null }] });
        chunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } });
        res.end("data: [DONE]\n\n");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "gpt-4o" }] }));
    });
  });
  return { server, traces };
}

/** String values of attribute `key` in OTLP protobuf bodies. */
function otlpStringAttrs(bodies: Buffer[], key: string): Set<string> {
  const found = new Set<string>();
  // A message's length-delimited fields, or undefined if not protobuf.
  const fields = (buf: Buffer): Array<{ no: number; bytes: Buffer }> | undefined => {
    const out: Array<{ no: number; bytes: Buffer }> = [];
    let i = 0;
    const varint = () => {
      let v = 0;
      let shift = 0;
      for (;;) {
        if (i >= buf.length || shift > 49) throw new Error("bad varint");
        const b = buf[i++];
        v += (b & 0x7f) * 2 ** shift;
        if (!(b & 0x80)) return v;
        shift += 7;
      }
    };
    try {
      while (i < buf.length) {
        const tag = varint();
        const wire = tag & 7;
        if (wire === 0) varint();
        else if (wire === 1) i += 8;
        else if (wire === 5) i += 4;
        else if (wire === 2) {
          const len = varint();
          if (i + len > buf.length) return undefined;
          out.push({ no: Math.floor(tag / 8), bytes: buf.subarray(i, i + len) });
          i += len;
        } else return undefined;
        if (i > buf.length) return undefined;
      }
      return out;
    } catch {
      return undefined;
    }
  };
  // KeyValue is {1: key, 2: AnyValue{1: string}}; recurse otherwise.
  const walk = (buf: Buffer, depth: number) => {
    const fs = fields(buf);
    if (!fs || depth > 12) return;
    const k = fs.find((f) => f.no === 1)?.bytes.toString("utf8");
    const v = fs.find((f) => f.no === 2);
    if (k === key && v) {
      const s = fields(v.bytes)?.find((f) => f.no === 1);
      if (s) found.add(s.bytes.toString("utf8"));
    }
    for (const f of fs) walk(f.bytes, depth + 1);
  };
  for (const b of bodies) walk(b, 0);
  return found;
}

const noExec = new Proxy({} as ExecBackend, {
  get: () => () => {
    throw new Error("the stub model calls no tools");
  },
});

describe("real goose runs under the conversation id", () => {
  const root = mkdtempSync(join(tmpdir(), "goose-real-"));
  const { server, traces } = stubServer();
  let env: Record<string, string>;
  const clients: AcpClient[] = [];

  beforeAll(async () => {
    // Fails, not skips, when goose is missing.
    execFileSync("goose", ["--version"], { stdio: "ignore" });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    env = {
      GOOSE_PATH_ROOT: root,
      GOOSE_PROVIDER: "openai",
      GOOSE_MODEL: "gpt-4o",
      OPENAI_API_KEY: "sk-test",
      OPENAI_HOST: url,
      GOOSE_DISABLE_KEYRING: "1",
      GOOSE_TELEMETRY_ENABLED: "false",
      OTEL_EXPORTER_OTLP_ENDPOINT: url,
      OTEL_EXPORTER_OTLP_PROTOCOL: "http/protobuf",
      OTEL_TRACES_EXPORTER: "otlp",
      OTEL_METRICS_EXPORTER: "none",
      OTEL_LOGS_EXPORTER: "none",
      OTEL_BSP_SCHEDULE_DELAY: "100",
    };
  });

  afterAll(async () => {
    await Promise.all(clients.map((c) => c.close()));
    server.close();
    rmSync(root, { recursive: true, force: true });
  });

  /** Start a session as the bridge does, then prompt once. */
  async function startAndPrompt(): Promise<string> {
    const client = await createAcpClient({
      command: "goose",
      args: ["acp"],
      env,
      exec: noExec,
      sessionAs: { id: CONV, dbPath: gooseSessionDbPath(env) },
    });
    clients.push(client);
    let text = "";
    client.onSessionUpdate((_sid, u) => {
      if (u.sessionUpdate === "agent_message_chunk" && u.content.type === "text") text += u.content.text;
    });
    const { sessionId } = await client.newSession({ cwd: root, mcpServers: [] });
    expect(sessionId).toBe(CONV);
    const { stopReason } = await client.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] });
    expect(stopReason).toBe("end_turn");
    return text;
  }

  const sessionRows = () => {
    const db = new DatabaseSync(gooseSessionDbPath(env), { readOnly: true });
    try {
      const rows = db.prepare("SELECT id FROM sessions").all() as Array<{ id: string }>;
      const messages = (db.prepare("SELECT count(*) AS n FROM messages WHERE session_id = ?").get(CONV) as { n: number }).n;
      return { ids: rows.map((r) => r.id), messages };
    } finally {
      db.close();
    }
  };

  it("prompts under the conversation id and traces with it", { timeout: 60_000 }, async () => {
    expect(await startAndPrompt()).toBe("hello from stub");
    expect(sessionRows().ids).toEqual([CONV]);

    // Spans arrive once the batch exporter flushes.
    const deadline = Date.now() + 15_000;
    while (otlpStringAttrs(traces, "session.id").size === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    expect([...otlpStringAttrs(traces, "session.id")]).toEqual([CONV]);
    expect([...otlpStringAttrs(traces, "gen_ai.conversation.id")]).toEqual([CONV]);
  });

  it("replaces the conversation's row when the session is rebuilt", { timeout: 60_000 }, async () => {
    const before = sessionRows();
    await clients.pop()!.close();

    expect(await startAndPrompt()).toBe("hello from stub");

    const after = sessionRows();
    expect(after.ids).toEqual([CONV]);
    // The old row's messages went with it.
    expect(after.messages).toBe(before.messages);
  });
});
