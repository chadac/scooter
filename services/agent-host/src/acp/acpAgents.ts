// Extra ACP agents beside the floor, declared in ACP_AGENTS_JSON.

import { execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { promisify } from "node:util";

import type { ModelCatalog } from "../agent/models.js";
import { writeSkillsTo, type Skill } from "../agent/skills.js";
import type { AcpClient } from "./client.js";
import type { AcpProvider, RunContext } from "./provider.js";

const run = promisify(execFile);

export interface CommandSpec {
  command: string;
  args: string[];
}

export interface AcpAgentSpec extends CommandSpec {
  name: string;
  env: Record<string, string>;
  /** The catalog tag its models carry. */
  modelTag: string;
  home?: AgentHomeSpec;
  /** Run before each spawn; a non-zero exit refuses the session. */
  preflight?: CommandSpec;
}

/** Inline content, or a path such as a mounted Secret. */
export type FileSource = { content: string } | { path: string };

/** The agent's state directory, one per conversation. */
export interface AgentHomeSpec {
  /** The variable naming the home, e.g. HERMES_HOME. */
  env: string;
  /** Written before each spawn, by home-relative path. */
  files: Record<string, FileSource>;
  /** Overrides `files` outside the owner's private conversations. */
  sharedFiles: Record<string, FileSource>;
  /** Files kept per owner in the database. */
  userFiles: string[];
  /** Splits a user file into entries, so concurrent edits merge. */
  entryDelimiter?: string;
  /** Where the system prompt is written. */
  promptFile?: string;
  /** Where the conversation's skills are written. */
  skillsDir?: string;
}

/** Throws on a malformed declaration, failing startup. */
export function acpAgentsFromEnv(env: NodeJS.ProcessEnv = process.env): AcpAgentSpec[] {
  const raw = env.ACP_AGENTS_JSON?.trim();
  if (!raw) return [];
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  return Object.entries(parsed).map(([name, v]) => parseSpec(name, v as Record<string, unknown>));
}

function parseSpec(name: string, v: Record<string, unknown>): AcpAgentSpec {
  const fail = (what: string): never => {
    throw new Error(`ACP_AGENTS_JSON: agent "${name}" ${what}`);
  };
  if (!/^[a-z][a-z0-9-]*$/.test(name)) fail("has an invalid name");
  const command = str(v.command) ?? fail("has no command");
  const modelTag = str(v.modelTag) ?? fail("has no modelTag");
  const h = v.home as Record<string, unknown> | undefined;
  const home: AgentHomeSpec | undefined = h
    ? {
        env: str(h.env) ?? fail("has a home with no env"),
        files: relMap(h.files, fail),
        sharedFiles: relMap(h.sharedFiles, fail),
        userFiles: strList(h.userFiles).map((p) => relPath(p, fail)),
        entryDelimiter: str(h.entryDelimiter),
        promptFile: h.promptFile === undefined ? undefined : relPath(String(h.promptFile), fail),
        skillsDir: h.skillsDir === undefined ? undefined : relPath(String(h.skillsDir), fail),
      }
    : undefined;
  const p = v.preflight as Record<string, unknown> | undefined;
  return {
    name,
    command,
    args: strList(v.args),
    env: Object.fromEntries(Object.entries((v.env ?? {}) as Record<string, unknown>).map(([k, x]) => [k, String(x)])),
    modelTag,
    home,
    preflight: p ? { command: str(p.command) ?? fail("has a preflight with no command"), args: strList(p.args) } : undefined,
  };
}

const str = (x: unknown): string | undefined => (typeof x === "string" && x ? x : undefined);
const strList = (x: unknown): string[] => (Array.isArray(x) ? x.map(String) : []);

function relPath(p: string, fail: (what: string) => never): string {
  const n = normalize(p);
  if (!p || isAbsolute(n) || n.startsWith("..")) fail(`has a home path outside the home: ${p}`);
  return n;
}

function relMap(x: unknown, fail: (what: string) => never): Record<string, FileSource> {
  return Object.fromEntries(
    Object.entries((x ?? {}) as Record<string, { content?: unknown; path?: unknown }>).map(([k, s]) => {
      if (typeof s?.content === "string") return [relPath(k, fail), { content: s.content }];
      if (typeof s?.path === "string" && s.path) return [relPath(k, fail), { path: s.path }];
      return fail(`has a home file with neither content nor path: ${k}`);
    }),
  );
}
/** Whether the pick, else the catalog default, is this agent's. */
export function servesModel(spec: Pick<AcpAgentSpec, "modelTag">, catalog: ModelCatalog, model: string | undefined): boolean {
  const id = model ?? catalog.defaultId;
  // Untagged models belong to the floor.
  return !!id && !!catalog.models.find((m) => m.id === id)?.providers.includes(spec.modelTag);
}

export function acpAgentProvider(
  spec: AcpAgentSpec,
  deps: { catalog: ModelCatalog; createClient: (ctx: RunContext) => Promise<AcpClient> },
): AcpProvider {
  return {
    id: `acp-${spec.name}`,
    kind: "acp",
    modelTag: spec.modelTag,
    // Above BYO: only this agent can serve its models.
    priority: 20,
    eligible: (ctx) => servesModel(spec, deps.catalog, ctx.model),
    createClient: deps.createClient,
  };
}

export interface StoredUserFile {
  content: string;
  version: number;
}

export interface AgentMemoryStore {
  load(owner: string, agent: string): Promise<Map<string, StoredUserFile>>;
  /** Compare-and-set on `expected` (0 = absent); false on a lost race. */
  save(owner: string, agent: string, path: string, content: string, expected: number): Promise<boolean>;
}

export type LoadedUserFiles = Map<string, StoredUserFile>;

/** Fill the home before a spawn, returning the loaded user files. */
export async function prepareAgentHome(
  home: AgentHomeSpec,
  dir: string,
  input: {
    shared: boolean;
    prompt: string;
    skillsDir: string;
    personal: readonly Skill[];
    memory?: { store: AgentMemoryStore; owner: string; agent: string };
  },
): Promise<LoadedUserFiles> {
  mkdirSync(dir, { recursive: true });
  const files = input.shared ? { ...home.files, ...home.sharedFiles } : home.files;
  for (const [rel, src] of Object.entries(files)) {
    const dest = join(dir, rel);
    mkdirSync(dirname(dest), { recursive: true });
    if ("path" in src) copyFileSync(src.path, dest);
    else writeFileSync(dest, src.content, "utf8");
  }
  if (home.promptFile) writeAt(dir, home.promptFile, input.prompt);
  if (home.skillsDir) writeSkillsTo(join(dir, home.skillsDir), input.skillsDir, input.personal);
  const loaded: LoadedUserFiles = input.memory
    ? await input.memory.store.load(input.memory.owner, input.memory.agent)
    : new Map();
  for (const rel of home.userFiles) writeAt(dir, rel, loaded.get(rel)?.content ?? "");
  return loaded;
}

/** Save changed user files, merging with any concurrent edit. */
export async function syncUserFiles(
  home: AgentHomeSpec,
  dir: string,
  loaded: LoadedUserFiles,
  memory: { store: AgentMemoryStore; owner: string; agent: string },
): Promise<void> {
  for (const rel of home.userFiles) {
    const path = join(dir, rel);
    const local = existsSync(path) ? readFileSync(path, "utf8") : "";
    let base = loaded.get(rel) ?? { content: "", version: 0 };
    if (local === base.content) continue;
    let content = local;
    // Each lost race means another writer landed, so it converges.
    for (let attempt = 0; attempt < 5; attempt++) {
      if (await memory.store.save(memory.owner, memory.agent, rel, content, base.version)) {
        loaded.set(rel, { content, version: base.version + 1 });
        break;
      }
      const theirs = (await memory.store.load(memory.owner, memory.agent)).get(rel) ?? { content: "", version: 0 };
      content = mergeEntries(loaded.get(rel)?.content ?? "", local, theirs.content, home.entryDelimiter);
      base = theirs;
    }
  }
}

/** Three-way entry merge; without a delimiter, ours wins. */
export function mergeEntries(base: string, ours: string, theirs: string, delimiter?: string): string {
  if (!delimiter) return ours;
  const split = (s: string) => s.split(delimiter).map((e) => e.trim()).filter(Boolean);
  const baseSet = new Set(split(base));
  const oursSet = new Set(split(ours));
  const kept = split(theirs).filter((e) => oursSet.has(e) || !baseSet.has(e));
  const added = [...oursSet].filter((e) => !baseSet.has(e) && !kept.includes(e));
  return [...kept, ...added].join(delimiter);
}

function writeAt(dir: string, rel: string, content: string): void {
  const dest = join(dir, rel);
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, content, "utf8");
}

/** Throws with the check's output when it refuses. */
export async function runPreflight(spec: AcpAgentSpec, env: NodeJS.ProcessEnv): Promise<void> {
  if (!spec.preflight) return;
  try {
    await run(spec.preflight.command, spec.preflight.args, { env, timeout: 60_000 });
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    const detail = `${e.stderr ?? ""}${e.stdout ?? ""}`.trim() || e.message;
    throw new Error(`${spec.name} preflight refused the session: ${detail}`);
  }
}
