// Refuses a goose that would run developer tools on agent-host.

/** The `agentInfo` an ACP agent reports from initialize. */
export interface AgentInfo {
  name?: string;
  version?: string;
}

/** The first goose release that runs developer tools locally. */
const FIRST_UNROUTED_GOOSE = [1, 57, 0] as const;

/** Throws when the agent is a goose whose developer tools bypass the sandbox. */
export function assertToolsRouteToSandbox(info: AgentInfo | null | undefined): void {
  if (info?.name !== "goose") return;
  const v = info.version === undefined ? undefined : parseVersion(info.version);
  // An unknown version cannot be shown safe.
  if (!v || atLeast(v, FIRST_UNROUTED_GOOSE)) {
    throw new Error(
      `goose ${info.version ?? "(unknown version)"} runs its developer tools on agent-host, ` +
        `not in the sandbox; refusing to start it. Run goose < ${FIRST_UNROUTED_GOOSE.join(".")}.`,
    );
  }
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

function parseVersion(version: string): number[] | undefined {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
}

function atLeast(v: number[], min: readonly number[]): boolean {
  for (let i = 0; i < min.length; i++) {
    if (v[i] !== min[i]) return v[i] > min[i];
  }
  return true;
}
