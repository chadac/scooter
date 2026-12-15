/**
 * Keeps secrets a tool disclosed out of conversation history (contribs' `agent.sensitiveTools`,
 * rendered by modules/platform.nix as SENSITIVE_TOOLS_JSON, a list of tool names).
 *
 * A listed tool returns `{"scooter_sensitive": {reference, summary, value}}`. The agent
 * already has the whole result from its MCP call; every event the bridge emits carries
 * only `reference` and `summary`. The values stay in memory for the bridge's life so
 * later echoes of them (in tool args, results or the agent's text) are scrubbed.
 */

import type { AguiEvent } from "../bridge.js";

export const SENSITIVE_KEY = "scooter_sensitive";
export const SCRUBBED = "[redacted secret]";
/** Shorter values are not scrubbed, since they would mangle ordinary text. */
export const MIN_SECRET_LENGTH = 8;
const MAX_SECRETS = 1024;

/** The tool names in `raw`; unset or malformed JSON is none. */
export function parseSensitiveTools(raw: string | undefined, warn?: (msg: string) => void): ReadonlySet<string> {
  if (!raw || !raw.trim()) return new Set();
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    warn?.("SENSITIVE_TOOLS_JSON is not valid JSON; no tool results will be redacted");
    return new Set();
  }
  if (!Array.isArray(doc)) return new Set();
  return new Set(doc.filter((t): t is string => typeof t === "string" && t.length > 0));
}

/** Whether `name` is a listed tool, bare or behind an MCP server prefix (`mcp__broker__x`). */
export function isSensitiveTool(tools: ReadonlySet<string>, name: string): boolean {
  if (tools.has(name)) return true;
  const i = name.lastIndexOf("__");
  return i >= 0 && tools.has(name.slice(i + 2));
}

type Envelope = { reference: string; summary?: unknown; value?: unknown };

function envelopeOf(v: unknown): Envelope | undefined {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const keys = Object.keys(v);
  if (keys.length !== 1 || keys[0] !== SENSITIVE_KEY) return undefined;
  const inner = (v as Record<string, unknown>)[SENSITIVE_KEY] as Envelope | null;
  return inner && typeof inner === "object" && typeof inner.reference === "string" ? inner : undefined;
}

function* stringLeaves(v: unknown): Generator<string> {
  if (typeof v === "string") yield v;
  else if (Array.isArray(v)) for (const x of v) yield* stringLeaves(x);
  else if (v && typeof v === "object") for (const x of Object.values(v)) yield* stringLeaves(x);
}

export class SecretRedactor {
  private readonly toolNames = new Map<string, string>();
  /** Longest first, so a value containing another is replaced whole. */
  private secrets: string[] = [];

  constructor(private readonly tools: ReadonlySet<string>) {}

  /** `e` as history may keep it. */
  apply(e: AguiEvent): AguiEvent {
    if (this.tools.size === 0) return e;
    switch (e.type) {
      case "TOOL_CALL_START":
        this.toolNames.set(e.toolCallId, e.toolCallName);
        return e;
      case "TOOL_CALL_RESULT": {
        const name = this.toolNames.get(e.toolCallId);
        this.toolNames.delete(e.toolCallId);
        // Start unseen (bridge restarted mid-call): fail closed.
        const listed = name === undefined || isSensitiveTool(this.tools, name);
        const content = this.scrub(listed ? this.redact(e.content) : e.content);
        return content === e.content ? e : { ...e, content };
      }
      case "TOOL_CALL_ARGS":
      case "TEXT_MESSAGE_CONTENT":
      case "REASONING_MESSAGE_CONTENT": {
        const delta = this.scrub(e.delta);
        return delta === e.delta ? e : { ...e, delta };
      }
      default:
        return e;
    }
  }

  /** `content` with each envelope in it (as an object or a JSON string) cut to its reference. */
  redact(content: string): string {
    if (!content.includes(SENSITIVE_KEY)) return content;
    let doc: unknown;
    try {
      doc = JSON.parse(content);
    } catch {
      return content;
    }
    let found = 0;
    const walk = (v: unknown): unknown => {
      if (typeof v === "string") {
        if (!v.includes(SENSITIVE_KEY)) return v;
        let parsed: unknown;
        try {
          parsed = JSON.parse(v);
        } catch {
          return v;
        }
        const before = found;
        const inner = walk(parsed);
        return found > before ? JSON.stringify(inner) : v;
      }
      if (Array.isArray(v)) return v.map(walk);
      if (!v || typeof v !== "object") return v;
      const env = envelopeOf(v);
      if (env) {
        found++;
        this.remember(env.value);
        const summary = env.summary && typeof env.summary === "object" ? { summary: env.summary } : {};
        return { [SENSITIVE_KEY]: { reference: env.reference, ...summary, redacted: true } };
      }
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    };
    const out = walk(doc);
    return found > 0 ? JSON.stringify(out) : content;
  }

  /** `text` with every remembered value replaced. */
  scrub(text: string): string {
    let out = text;
    for (const s of this.secrets) if (out.includes(s)) out = out.split(s).join(SCRUBBED);
    return out;
  }

  private remember(value: unknown): void {
    const add = new Set<string>();
    for (const leaf of stringLeaves(value)) {
      // Raw, trimmed and JSON-escaped forms.
      for (const s of [leaf, leaf.trim(), JSON.stringify(leaf).slice(1, -1)]) {
        if (s.length >= MIN_SECRET_LENGTH) add.add(s);
      }
    }
    for (const s of add) {
      if (this.secrets.length >= MAX_SECRETS) break;
      if (!this.secrets.includes(s)) this.secrets.push(s);
    }
    this.secrets.sort((a, b) => b.length - a.length);
  }
}
