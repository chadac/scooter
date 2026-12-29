/**
 * The show_workspace_resources / set_workspace_resources MCP tools, which let the agent
 * see and right-size its own workspace. These are pure handlers registered by
 * mcpServer.ts; validation lives here, and the wiring's setResources writes the
 * broker size spec, which the broker applies on the next workspace restart.
 */

import type { ToolResult } from "./mcpServer.js";
import { validateResources, InvalidResourceError, type WorkspaceResources } from "../session/resources.js";
import type { WorkspaceSizePreset } from "../session/resources.js";
import type { PendingRestart, WorkspaceRestartResult, WebActivity } from "../session/manager.js";
import { formatError, logger } from "../log.js";
import { workspaceLine, type WorkspaceToolsWiring } from "./workspaceTools.js";

const log = logger("resourceTools");

/** What the resource tools need from the agent-host. */
export interface WorkspaceResourceToolsWiring {
  /** This conversation's stored size spec from the broker, `{}` when nothing is stored. */
  currentResources(conversationId: string): WorkspaceResources | Promise<WorkspaceResources>;
  /** Write a preset name or raw resources to the broker, which applies it on the next workspace restart; rejects if the write fails. */
  setResources(conversationId: string, resources: WorkspaceResources | { size: string }): Promise<boolean>;
  /** The named workspace size presets and the default preset name, from the broker. */
  availableSizes?(): Promise<{ sizes: Record<string, WorkspaceSizePreset>; default: string | null }>;
  /** Restarts onto the current image and size; enables restart_workspace. */
  restartWorkspace?(conversationId: string): Promise<WorkspaceRestartResult>;
  /** Stops the pod, keeping the turn alive; enables stop_workspace. */
  stopWorkspace?(conversationId: string): Promise<{ deferred: boolean; pending?: PendingRestart }>;
  /** Latest web-service traffic; enables the stop/restart in-use guard. */
  webActivity?(conversationId: string): Promise<WebActivity | undefined>;
  /** Shows the user a note in the conversation. */
  notifyUser?(conversationId: string, text: string): void;
  /** Waits for a Ready pod; undefined when Ready, else why not. Enables wait_for_workspace. */
  waitForWorkspace?(conversationId: string, timeoutMs: number): Promise<string | undefined>;
  /** Lets the agent grow /workspace; enables expand_workspace. */
  workspace?: WorkspaceToolsWiring;
}

/** The set_workspace_resources tool input, either a preset name (size) or flat raw resources where an omitted dimension keeps its current value. */
export interface SetWorkspaceResourcesArgs {
  size?: string;
  requestCpu?: string;
  requestMemory?: string;
  requestGpu?: number;
  limitCpu?: string;
  limitMemory?: string;
  limitGpu?: number;
}

/** Render one side of a resources block as "cpu=…, memory=…, gpu=…", or "(default)" when nothing is set. */
function sideLine(q: { cpu?: string; memory?: string; gpu?: number } | undefined): string {
  const parts = [
    q?.cpu !== undefined ? `cpu=${q.cpu}` : null,
    q?.memory !== undefined ? `memory=${q.memory}` : null,
    q?.gpu !== undefined ? `gpu=${q.gpu}` : null,
  ].filter(Boolean);
  return parts.length ? parts.join(", ") : "(default)";
}

/** Fold the flat tool args into the nested WorkspaceResources shape, dropping sides with nothing set. */
function argsToResources(args: SetWorkspaceResourcesArgs): WorkspaceResources {
  const requests: { cpu?: string; memory?: string; gpu?: number } = {};
  const limits: { cpu?: string; memory?: string; gpu?: number } = {};
  if (args.requestCpu !== undefined) requests.cpu = args.requestCpu;
  if (args.requestMemory !== undefined) requests.memory = args.requestMemory;
  if (args.requestGpu !== undefined) requests.gpu = args.requestGpu;
  if (args.limitCpu !== undefined) limits.cpu = args.limitCpu;
  if (args.limitMemory !== undefined) limits.memory = args.limitMemory;
  if (args.limitGpu !== undefined) limits.gpu = args.limitGpu;
  const r: WorkspaceResources = {};
  if (Object.keys(requests).length) r.requests = requests;
  if (Object.keys(limits).length) r.limits = limits;
  return r;
}

/** show_workspace_resources: render the conversation's stored broker size spec. */
export async function handleShowWorkspaceResources(
  deps: WorkspaceResourceToolsWiring,
  conversationId: string,
): Promise<ToolResult> {
  const r = await deps.currentResources(conversationId);
  // The preset table is per-deployment, so list the valid names; a failure to read them is non-fatal.
  let presetLines = "";
  if (deps.availableSizes) {
    try {
      const { sizes, default: defaultName } = await deps.availableSizes();
      const names = Object.keys(sizes);
      if (names.length > 0) {
        presetLines =
          "\nAvailable size presets (pass one as set_workspace_resources(size=...)):\n" +
          names
            .map((n) => {
              const p = sizes[n];
              const gpu = p.gpu ? `, ${p.gpu} GPU` : "";
              const isDefault = n === defaultName ? "  (default)" : "";
              // The deployment's hint is carried through verbatim.
              const hint = p.hint ? ` — ${p.hint}` : "";
              // A lowered request is all the node guarantees, so name it beside the limit.
              const reserved = (q: string, r?: string) => (r ? `${q} (${r} reserved)` : q);
              return `- ${n}: ${reserved(`${p.cpu} CPU`, p.requests?.cpu)}, ${reserved(p.memory, p.requests?.memory)}${gpu}${isDefault}${hint}`;
            })
            .join("\n");
      }
    } catch (e) {
      log.warn("could not list size presets", { error: formatError(e) });
    }
  }
  // A failed claim read only drops the workspace line.
  const ws = deps.workspace;
  const workspace = ws
    ? workspaceLine(ws.limits, await ws.volume.getWorkspace(conversationId).catch((e) => {
        log.warn("could not read the workspace volume", { error: formatError(e) });
        return undefined;
      }))
    : "";
  return {
    content: [
      {
        type: "text",
        text:
          "Your workspace resources:\n" +
          `- requests: ${sideLine(r.requests)}\n` +
          `- limits: ${sideLine(r.limits)}\n` +
          workspace +
          presetLines +
          "\nChange them with set_workspace_resources (applies on the next workspace restart" +
            (deps.restartWorkspace ? "; call restart_workspace to apply it now)." : ")."),
      },
    ],
  };
}

/** set_workspace_resources: validate a preset name or raw resources, then write the broker size spec, returning isError with the exact issue on a bad input. */
export async function handleSetWorkspaceResources(
  deps: WorkspaceResourceToolsWiring,
  conversationId: string,
  args: SetWorkspaceResourcesArgs,
): Promise<ToolResult> {
  if (args.size) {
    // Validate the preset exists when available sizes can be queried.
    if (deps.availableSizes) {
      try {
        const { sizes } = await deps.availableSizes();
        if (!Object.keys(sizes).includes(args.size)) {
          const available = Object.keys(sizes).join(", ") || "(no presets configured)";
          return {
            isError: true,
            content: [{ type: "text", text: `Unknown size preset "${args.size}". Available: ${available}` }],
          };
        }
      } catch (e) {
        // Let the broker reject it rather than block the write.
        log.warn("could not query available sizes; skipping preset validation", { error: formatError(e) });
      }
    }
    try {
      await deps.setResources(conversationId, { size: args.size });
    } catch (e) {
      return { isError: true, content: [{ type: "text", text: `Could not set the workspace size: ${(e as Error).message}` }] };
    }
    return {
      content: [
        {
          type: "text",
          text:
            `Recorded size preset "${args.size}" — it takes effect on the NEXT workspace restart (not applied to the ` +
            "running pod right now). Nothing was interrupted." + applyNowHint(deps),
        },
      ],
    };
  } else {
    // Raw-resources path: validate, then fold the flat args into the nested shape.
    const requested = argsToResources(args);
    try {
      validateResources(requested);
    } catch (e) {
      if (e instanceof InvalidResourceError) {
        return { isError: true, content: [{ type: "text", text: `${e.message} (${e.field})` }] };
      }
      throw e;
    }
    try {
      await deps.setResources(conversationId, requested);
    } catch (e) {
      // Surface a failed broker write so the agent knows the resize did not take.
      return { isError: true, content: [{ type: "text", text: `Could not set the workspace size: ${(e as Error).message}` }] };
    }
    return {
      content: [
        {
          type: "text",
          text:
            "Recorded — your new workspace size takes effect on the NEXT workspace restart (it is not applied to the " +
            "running pod right now). Nothing was interrupted." + applyNowHint(deps),
        },
      ],
    };
  }
}

/** Web-service traffic this recent means someone is using the workspace. */
export const WEB_ACTIVE_WINDOW_MS = 2 * 60_000;

/** Recent web-service use; a failed read counts as idle. */
async function webInUse(deps: WorkspaceResourceToolsWiring, conversationId: string): Promise<WebActivity | undefined> {
  const w = await deps.webActivity?.(conversationId).catch(() => undefined);
  return w && Date.now() - w.at < WEB_ACTIVE_WINDOW_MS ? w : undefined;
}

/** E.g. "the files service", or "a web service" when unknown. */
function serviceLabel(w: WebActivity): string {
  return w.service ? `the ${w.service} service` : "a web service";
}

/** Refusal with next steps; not an error, so no retries. */
function inUseRefusal(w: WebActivity, action: "stopped" | "restarted", instead: string): ToolResult {
  const ago = Math.max(0, Math.round((Date.now() - w.at) / 1000));
  return {
    content: [
      {
        type: "text",
        text:
          `Not ${action}: someone used ${serviceLabel(w)} on this workspace ${ago}s ago, and this would cut them off. ` +
          `${instead} Don't retry; pass force: true only if it truly can't wait.`,
      },
    ],
  };
}

/** Hint appended to set_workspace_resources when restart is available. */
function applyNowHint(deps: WorkspaceResourceToolsWiring): string {
  return deps.restartWorkspace
    ? " To apply it now, save your work and call restart_workspace (running processes, background jobs and web services stop)."
    : "";
}

/** Describes pending restart changes; empty when none. */
function pendingLine(p: PendingRestart | undefined): string {
  if (!p) return "";
  const parts = [
    p.image ? `a newer workspace image (${p.image.from} -> ${p.image.to})` : null,
    p.size ? "your recorded size change" : null,
    p.env ? "refreshed environment settings" : null,
    p.template?.length ? `platform workspace changes (${p.template.join(", ")})` : null,
  ].filter(Boolean);
  return parts.length ? parts.join(", ") : "";
}

/** restart_workspace: cycle the pod and wait for it. */
export async function handleRestartWorkspace(
  deps: WorkspaceResourceToolsWiring,
  conversationId: string,
  args: { force?: boolean } = {},
): Promise<ToolResult> {
  if (!deps.restartWorkspace) return { isError: true, content: [{ type: "text", text: "Workspace restart is not available here." }] };
  const inUse = await webInUse(deps, conversationId);
  if (inUse && !args.force) {
    return inUseRefusal(inUse, "restarted", "Tell the user what the restart is for and let them run it, or carry on without it.");
  }
  let r: WorkspaceRestartResult;
  try {
    r = await deps.restartWorkspace(conversationId);
  } catch (e) {
    return { isError: true, content: [{ type: "text", text: `Could not restart the workspace: ${(e as Error).message}` }] };
  }
  if (inUse) deps.notifyUser?.(conversationId, `The agent force-restarted the workspace while ${serviceLabel(inUse)} was in use.`);
  const lines = [
    r.ready
      ? "Workspace restarted and ready."
      : "Workspace restart issued, but the new pod was not Ready before the wait gave up; your next command will wait for it." +
        (r.notReadyReason ? ` Pod state: ${r.notReadyReason}.` : ""),
    `from_image: ${r.fromImage ?? "(unknown)"}`,
    `to_image: ${r.toImage ?? "(unknown)"}`,
    `size_applied: ${r.sizeApplied}`,
  ];
  if (!r.imageCurrent) lines.push("The image update failed; the workspace is still on its old image. You can try restart_workspace again later.");
  lines.push("/workspace, installed modules and /nix/store persist; restart any background jobs or web services you need.");
  return { content: [{ type: "text", text: lines.join("\n") }] };
}

/** stop_workspace: stop the pod; the next workspace call restarts it. */
export async function handleStopWorkspace(
  deps: WorkspaceResourceToolsWiring,
  conversationId: string,
  args: { force?: boolean } = {},
): Promise<ToolResult> {
  if (!deps.stopWorkspace) return { isError: true, content: [{ type: "text", text: "Stopping the workspace is not available here." }] };
  const inUse = await webInUse(deps, conversationId);
  if (inUse && !args.force) {
    return inUseRefusal(inUse, "stopped", "Leave it running; the idle timeout suspends it after they leave, so just end your turn.");
  }
  let r: { deferred: boolean; pending?: PendingRestart };
  try {
    r = await deps.stopWorkspace(conversationId);
  } catch (e) {
    return { isError: true, content: [{ type: "text", text: `Could not stop the workspace: ${(e as Error).message}` }] };
  }
  if (inUse) deps.notifyUser?.(conversationId, `The agent force-stopped the workspace while ${serviceLabel(inUse)} was in use.`);
  const pending = pendingLine(r.pending);
  const lines = [
    "Workspace stopped. Its capacity is freed; /workspace persists.",
    "Any workspace tool call (bash, read, …) starts it again, which costs one pod boot, so make this your last action.",
  ];
  lines.push(pending ? `pending_restart: ${pending} — applies when the workspace next starts.` : "pending_restart: none");
  return { content: [{ type: "text", text: lines.join("\n") }] };
}

export const WAIT_FOR_WORKSPACE_DEFAULT_SECONDS = 120;
export const WAIT_FOR_WORKSPACE_MAX_SECONDS = 600;

/** wait_for_workspace: block until the pod is Ready or the timeout passes. */
export async function handleWaitForWorkspace(
  deps: WorkspaceResourceToolsWiring,
  conversationId: string,
  args: { timeout_seconds?: number },
): Promise<ToolResult> {
  if (!deps.waitForWorkspace) return { isError: true, content: [{ type: "text", text: "Waiting for the workspace is not available here." }] };
  const seconds = args.timeout_seconds ?? WAIT_FOR_WORKSPACE_DEFAULT_SECONDS;
  const started = Date.now();
  const notReady = await deps.waitForWorkspace(conversationId, seconds * 1000);
  if (notReady === undefined) {
    return { content: [{ type: "text", text: `Workspace ready (waited ${Math.round((Date.now() - started) / 1000)}s).` }] };
  }
  return {
    content: [
      {
        type: "text",
        text:
          `Workspace still starting after ${seconds}s: ${notReady}\n` +
          "Keep working with tools that don't need it, or call wait_for_workspace again.",
      },
    ],
  };
}
