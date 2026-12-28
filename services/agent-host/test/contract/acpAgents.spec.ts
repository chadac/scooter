// Extra ACP agents: config, provider, home, memory and sessions.

import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, it, expect } from "vitest";

import {
  acpAgentProvider,
  acpAgentsFromEnv,
  mergeEntries,
  prepareAgentHome,
  runPreflight,
  servesModel,
  syncUserFiles,
  type AgentHomeSpec,
  type AgentMemoryStore,
  type StoredUserFile,
} from "../../src/acp/acpAgents.js";
import { createAcpClient } from "../../src/acp/client.js";
import type { ModelCatalog } from "../../src/agent/models.js";
import type { ExecBackend } from "../../src/types.js";

const model = (id: string, providers: string[], isDefault = false) => ({
  id,
  hint: "",
  default: isDefault,
  providers,
  defaultFor: [],
  priority: 0,
  priorities: {},
});
const catalog: ModelCatalog = {
  models: [model("bedrock-sonnet", ["goose"], true), model("openrouter:x", ["hermes"]), model("any", [])],
  defaultId: "bedrock-sonnet",
};

describe("acpAgentsFromEnv", () => {
  it("reads nothing when unset", () => {
    expect(acpAgentsFromEnv({})).toEqual([]);
  });

  it("parses an agent with a home and a preflight", () => {
    const [spec] = acpAgentsFromEnv({
      ACP_AGENTS_JSON: JSON.stringify({
        hermes: {
          command: "hermes",
          args: ["acp"],
          modelTag: "hermes",
          home: {
            env: "HERMES_HOME",
            files: { "config.yaml": { content: "{}" }, ".env": { path: "/run/env" } },
            userFiles: ["memories/MEMORY.md"],
            promptFile: "SOUL.md",
          },
          preflight: { command: "sh", args: ["-c", "true"] },
        },
      }),
    });
    expect(spec).toMatchObject({
      name: "hermes",
      command: "hermes",
      args: ["acp"],
      env: {},
      modelTag: "hermes",
      home: {
        env: "HERMES_HOME",
        files: { "config.yaml": { content: "{}" }, ".env": { path: "/run/env" } },
        sharedFiles: {},
        userFiles: ["memories/MEMORY.md"],
        promptFile: "SOUL.md",
      },
      preflight: { command: "sh", args: ["-c", "true"] },
    });
  });

  it("refuses a home path that escapes the home", () => {
    const env = (files: unknown) => ({
      ACP_AGENTS_JSON: JSON.stringify({ a: { command: "a", modelTag: "a", home: { env: "H", files } } }),
    });
    expect(() => acpAgentsFromEnv(env({ "../x": { content: "" } }))).toThrow(/outside the home/);
    expect(() => acpAgentsFromEnv(env({ "/etc/x": { content: "" } }))).toThrow(/outside the home/);
    expect(() => acpAgentsFromEnv(env({ x: {} }))).toThrow(/neither content nor path/);
  });

  it("refuses an agent with no command or tag", () => {
    expect(() => acpAgentsFromEnv({ ACP_AGENTS_JSON: '{"a":{"modelTag":"a"}}' })).toThrow(/no command/);
    expect(() => acpAgentsFromEnv({ ACP_AGENTS_JSON: '{"a":{"command":"a"}}' })).toThrow(/no modelTag/);
  });
});

describe("servesModel / acpAgentProvider", () => {
  const spec = { modelTag: "hermes" };

  it("serves only models tagged for it, never untagged ones", () => {
    expect(servesModel(spec, catalog, "openrouter:x")).toBe(true);
    expect(servesModel(spec, catalog, "bedrock-sonnet")).toBe(false);
    expect(servesModel(spec, catalog, "any")).toBe(false);
  });

  it("serves a conversation with no pick when the catalog default is tagged for it", () => {
    expect(servesModel(spec, catalog, undefined)).toBe(false);
    expect(servesModel(spec, { ...catalog, defaultId: "openrouter:x" }, undefined)).toBe(true);
  });

  it("outranks the floor and BYO", () => {
    const p = acpAgentProvider(
      { name: "hermes", command: "hermes", args: [], env: {}, modelTag: "hermes" },
      { catalog, createClient: async () => ({}) as never },
    );
    expect(p).toMatchObject({ id: "acp-hermes", kind: "acp", modelTag: "hermes" });
    expect(p.priority).toBeGreaterThan(10);
    expect(p.eligible({ conversationId: "c" as never, model: "openrouter:x" })).toBe(true);
  });
});

/** An in-memory store with the Postgres store's compare-and-set. */
function memStore(): AgentMemoryStore & { rows: Map<string, StoredUserFile> } {
  const rows = new Map<string, StoredUserFile>();
  return {
    rows,
    async load() {
      return new Map([...rows].map(([k, v]) => [k, { ...v }]));
    },
    async save(_o, _a, path, content, expected) {
      if ((rows.get(path)?.version ?? 0) !== expected) return false;
      rows.set(path, { content, version: expected + 1 });
      return true;
    },
  };
}

const home: AgentHomeSpec = {
  env: "HERMES_HOME",
  files: { "config.yaml": { content: "memory: on" } },
  sharedFiles: { "config.yaml": { content: "memory: off" } },
  userFiles: ["memories/MEMORY.md"],
  entryDelimiter: "\n§\n",
  promptFile: "SOUL.md",
  skillsDir: "skills/scooter",
};

describe("prepareAgentHome / syncUserFiles", () => {
  const setup = async (shared: boolean, store = memStore()) => {
    const dir = mkdtempSync(join(tmpdir(), "agent-home-"));
    const skills = mkdtempSync(join(tmpdir(), "skills-"));
    writeFileSync(join(skills, "hello.md"), "---\ndescription: Say hi.\n---\nHi.\n");
    const memory = { store, owner: "alice", agent: "hermes" };
    const loaded = await prepareAgentHome(home, dir, { shared, prompt: "You are Scooter.", skillsDir: skills, personal: [], memory });
    return { dir, store, memory, loaded };
  };

  it("writes the config, prompt, skills and the owner's memory", async () => {
    const store = memStore();
    store.rows.set("memories/MEMORY.md", { content: "likes tea", version: 3 });
    const { dir } = await setup(false, store);
    expect(readFileSync(join(dir, "config.yaml"), "utf8")).toBe("memory: on");
    expect(readFileSync(join(dir, "SOUL.md"), "utf8")).toBe("You are Scooter.");
    expect(readFileSync(join(dir, "skills/scooter/hello/SKILL.md"), "utf8")).toContain("Say hi.");
    expect(readFileSync(join(dir, "memories/MEMORY.md"), "utf8")).toBe("likes tea");
  });

  it("uses the shared overrides outside the owner's private conversations", async () => {
    const { dir } = await setup(true);
    expect(readFileSync(join(dir, "config.yaml"), "utf8")).toBe("memory: off");
  });

  it("saves what the agent changed, and nothing when it changed nothing", async () => {
    const { dir, store, memory, loaded } = await setup(false);
    await syncUserFiles(home, dir, loaded, memory);
    expect(store.rows.size).toBe(0);
    writeFileSync(join(dir, "memories/MEMORY.md"), "likes tea");
    await syncUserFiles(home, dir, loaded, memory);
    expect(store.rows.get("memories/MEMORY.md")).toEqual({ content: "likes tea", version: 1 });
  });

  it("merges with another conversation's concurrent edit", async () => {
    const store = memStore();
    store.rows.set("memories/MEMORY.md", { content: "a\n§\nb", version: 1 });
    const { dir, memory, loaded } = await setup(false, store);
    // Elsewhere "c" is added; here "a" is dropped, "d" added.
    store.rows.set("memories/MEMORY.md", { content: "a\n§\nb\n§\nc", version: 2 });
    writeFileSync(join(dir, "memories/MEMORY.md"), "b\n§\nd");
    await syncUserFiles(home, dir, loaded, memory);
    expect(store.rows.get("memories/MEMORY.md")).toEqual({ content: "b\n§\nc\n§\nd", version: 3 });
  });
});

describe("mergeEntries", () => {
  it("keeps ours whole without a delimiter", () => {
    expect(mergeEntries("a", "b", "c")).toBe("b");
  });
});

describe("runPreflight", () => {
  const spec = (script: string) => ({
    name: "x",
    command: "x",
    args: [],
    env: {},
    modelTag: "x",
    preflight: { command: "sh", args: ["-c", script] },
  });

  it("passes on a zero exit and refuses with the check's output otherwise", async () => {
    await expect(runPreflight(spec("exit 0"), process.env)).resolves.toBeUndefined();
    await expect(runPreflight(spec("echo terminal is on >&2; exit 1"), process.env)).rejects.toThrow(
      /x preflight refused the session: terminal is on/,
    );
  });
});

/** Echoes what session/new and set_model asked for. */
const fakeAgent = `
  process.stdin.setEncoding("utf8");
  let buf = "";
  const asked = [];
  const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
  process.stdin.on("data", (c) => {
    buf += c;
    for (let i; (i = buf.indexOf("\\n")) >= 0; ) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
      else if (msg.method === "session/new") {
        asked.push({ servers: msg.params.mcpServers.map((s) => s.name), meta: msg.params._meta ?? null });
        send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "h1" } });
      } else if (msg.method === "session/set_model") {
        asked.push({ model: msg.params.modelId });
        send({ jsonrpc: "2.0", id: msg.id, result: {} });
      } else if (msg.method === "session/prompt") {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "h1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(asked) } } } });
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      }
    }
  });
`;

describe("createAcpClient's plain sessions", () => {
  it("offers the servers and the workspace tools in mcpServers, then sets the model", async () => {
    const http = (name: string) => ({ type: "http", name, url: "http://127.0.0.1/mcp", headers: [] });
    const client = await createAcpClient({
      command: process.execPath,
      args: ["-e", fakeAgent],
      env: {},
      exec: {} as ExecBackend,
      workspaceTools: { server: http("workspace") as never, timeoutS: 1860 },
      flavor: "plain",
    });
    const said: string[] = [];
    client.onSessionUpdate((_s, u) => {
      if (u.sessionUpdate === "agent_message_chunk" && u.content.type === "text") said.push(u.content.text);
    });
    await expect(client.newSession({ cwd: "/tmp", mcpServers: [http("scooter-env")], model: "openrouter:x" })).resolves.toEqual({
      sessionId: "h1",
    });
    await client.prompt({ sessionId: "h1", prompt: [{ type: "text", text: "hi" }] });
    expect(JSON.parse(said.join(""))).toEqual([{ servers: ["scooter-env", "workspace"], meta: null }, { model: "openrouter:x" }]);
    await client.close();
  });
});
