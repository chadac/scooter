// Pins a goose session's extensions to exactly the MCP servers agent-host offers.

import type { OfferedMcpServer } from "../agent/mcpServerRegistry.js";

type OfferedServer = Pick<OfferedMcpServer, "name">;

/** scooter-env's tool timeout; it must outlast wait_for_notification's 30m cap. */
export const SCOOTER_ENV_TIMEOUT_S = 35 * 60;

/** goose's `_meta.enabledExtensions`: the session's whole extension set, so no built-in loads. */
export function enabledExtensions(
  offered: readonly OfferedServer[],
  workspaceTools?: { server: OfferedServer; timeoutS: number },
): unknown[] {
  return [
    ...offered.map((server) => (server.name === "scooter-env" ? { type: "mcp", server, timeout: SCOOTER_ENV_TIMEOUT_S } : { type: "mcp", server })),
    ...(workspaceTools ? [{ type: "mcp", server: workspaceTools.server, timeout: workspaceTools.timeoutS }] : []),
  ];
}

/** Throws unless goose's newSession `extensionResults` names only offered servers. */
export function assertOnlyOffered(
  agent: AgentInfo | undefined,
  meta: unknown,
  offered: readonly OfferedServer[],
): void {
  if (agent?.name !== "goose") return;
  const results = (meta as { extensionResults?: unknown } | null | undefined)?.extensionResults;
  // Unreported extensions cannot be shown to stay in the workspace.
  if (!Array.isArray(results)) {
    throw new Error("goose did not report its extensions; refusing the session");
  }
  const names = new Set(offered.map((s) => s.name));
  const extra = results
    .map((r) => String((r as { name?: unknown })?.name))
    .filter((n) => !names.has(n));
  if (extra.length) {
    throw new Error(`goose loaded extensions agent-host did not offer (${extra.join(", ")}); refusing the session`);
  }
}

/** The `agentInfo` an ACP agent reports from initialize. */
export interface AgentInfo {
  name?: string;
  version?: string;
}

/** Pass every message through, reporting an initialize result's `agentInfo`. */
export function tapAgentInfo<S extends { readable: ReadableStream<unknown>; writable: WritableStream<unknown> }>(
  stream: S,
  onInfo: (info: AgentInfo) => void,
): S {
  const transform = new TransformStream<unknown, unknown>({
    transform(msg, controller) {
      // The pinned SDK's schema strips agentInfo, so read it off the wire.
      const info = (msg as { result?: { agentInfo?: unknown } } | null)?.result?.agentInfo;
      if (typeof info === "object" && info !== null) onInfo(info as AgentInfo);
      controller.enqueue(msg);
    },
  });
  return { ...stream, readable: stream.readable.pipeThrough(transform) };
}
