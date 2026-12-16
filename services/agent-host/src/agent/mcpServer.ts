/**
 * The agent-facing MCP server: exposes the agent-host's in-process tools to the agent
 * (background jobs, subagents, model self-selection, workspace sizing, scheduling,
 * renaming itself) over a stateless Streamable-HTTP endpoint. The conversation a request acts
 * for comes only from the signed conversation token in its Authorization header.
 */

import type { IncomingMessage, ServerResponse } from "node:http";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

import { DEFAULT_MAX_OUTPUT, MAX_OUTPUT_CAP, type JobManager, type JobStatus } from "../session/jobManager.js";
import {
  handleSpawnSubagent,
  handleListSubagents,
  handleCheckSubagent,
  handleCancelSubagent,
  handleSendToSubagent,
  handleMonitorSubagent,
  handleSearchSubagent,
  type SubagentManager,
} from "./subagentTools.js";
import type { ConversationLink } from "../session/manager.js";
import { registerWebFetch } from "./agentTools.js";
import { registerSchedulerTools, type SchedulerToolsWiring } from "./schedulerTools.js";
import { handleListModels, handleSwitchModel, type ModelToolsWiring } from "./modelTools.js";
import { handleExpandWorkspace } from "./workspaceTools.js";
import { handleConversationStatus, handleMakeConversationPrivate, handleRequestUntaint, handleSealConversation, type ConversationToolsWiring } from "./conversationTools.js";
import {
  handleSetConversationTitle,
  MAX_TITLE_LENGTH,
  type TitleToolsWiring,
} from "./titleTools.js";
import {
  handleShowWorkspaceResources,
  handleSetWorkspaceResources,
  handleRestartWorkspace,
  handleStopWorkspace,
  handleWaitForWorkspace,
  WAIT_FOR_WORKSPACE_DEFAULT_SECONDS,
  WAIT_FOR_WORKSPACE_MAX_SECONDS,
  type WorkspaceResourceToolsWiring,
} from "./resourceTools.js";
import { handleViewImage, IMAGE_MAX_BYTES, type ImageToolsWiring } from "./imageTools.js";
import { handleShowVideo, type VideoToolsWiring } from "./videoTools.js";
import { bearerFrom, mintConvToken, verifyConvToken } from "../auth/convToken.js";
import { logger } from "../log.js";
import { oomKillNote } from "../exec/oomKills.js";
import { registerNotifyTools, type NotifyToolsWiring } from "../notify/tools.js";

const log = logger("mcp-endpoint");

/** stop_workspace / restart_workspace override of the web-service in-use guard. */
const FORCE_SCHEMA = z
  .boolean()
  .optional()
  .describe("Go ahead even though the user is using a web service. Only when it must happen now, e.g. the pod is wedged.");


/** An MCP tool result (the shape the SDK callback returns). */
export interface ToolResult {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

/** Pure handlers for the background-job tools, testable without the MCP plumbing. */
export async function handleRunBackground(
  jobs: JobManager,
  conversationId: string,
  args: { command: string },
): Promise<ToolResult> {
  const command = (args.command ?? "").trim();
  if (!command) {
    return { isError: true, content: [{ type: "text", text: "command is empty — provide a shell command to run in the background." }] };
  }
  const { jobId } = await jobs.start(conversationId, command);
  return {
    content: [
      {
        type: "text",
        text:
          `Started background job \`${jobId}\`: ${command}\n` +
          `Check it with check_background("${jobId}"). It keeps running while you work.`,
      },
    ],
  };
}

export async function handleCheckBackground(
  jobs: JobManager,
  conversationId: string,
  args: { job_id: string; max_bytes?: number; offset?: number },
): Promise<ToolResult> {
  const jobId = (args.job_id ?? "").trim();
  if (!jobId) return { isError: true, content: [{ type: "text", text: "job_id is required." }] };
  const st = await jobs.check(conversationId, jobId, { maxBytes: args.max_bytes, offset: args.offset });
  if (st.state === "unknown") {
    return { isError: true, content: [{ type: "text", text: `Job \`${jobId}\` is unknown (its files were cleaned up or the pod was recreated).` }] };
  }
  const header =
    st.state === "running"
      ? `Job \`${jobId}\` is still RUNNING: ${st.command}`
      : `Job \`${jobId}\` EXITED with code ${st.exitCode}: ${st.command}`;
  // Agent saw the result; skip its completion notice.
  if (st.state === "exited") await jobs.markNotified(conversationId, jobId).catch(() => {});
  const oom = st.oomKilled ? `\n${oomKillNote(st.memoryLimit)}` : "";
  return { content: [{ type: "text", text: `${header}${oom}\n\n${st.output}${pagingHint(st)}` }] };
}

/** Window position in the log, plus how to page. */
function pagingHint(st: JobStatus): string {
  if (!st.truncated) return "";
  const size = st.size ?? 0;
  const start = st.start ?? 0;
  const end = Math.min(size, start + Buffer.byteLength(st.output));
  return (
    `\n\n(showing about bytes ${start}-${end} of ${size}. Page with check_background(job_id, offset, max_bytes ≤ ${MAX_OUTPUT_CAP}), ` +
    `or grep/tail the full log at ${st.logPath} with your shell tool.)`
  );
}

export async function handleListBackground(
  jobs: JobManager,
  conversationId: string,
): Promise<ToolResult> {
  const list = await jobs.list(conversationId);
  if (list.length === 0) return { content: [{ type: "text", text: "No background jobs for this conversation." }] };
  const lines = list.map((j) => `- ${j.jobId}: ${j.command}`).join("\n");
  return { content: [{ type: "text", text: `Background jobs (newest first):\n${lines}` }] };
}

export async function handleKillBackground(
  jobs: JobManager,
  conversationId: string,
  args: { job_id: string },
): Promise<ToolResult> {
  const jobId = (args.job_id ?? "").trim();
  if (!jobId) return { isError: true, content: [{ type: "text", text: "job_id is required." }] };
  const res = await jobs.kill(conversationId, jobId);
  const text =
    res.outcome === "killed"
      ? `Killed background job \`${jobId}\` (SIGTERM then SIGKILL to its process group).`
      : res.outcome === "already-exited"
        ? `Job \`${jobId}\` had already finished — nothing to kill (check_background for its result).`
        : `Job \`${jobId}\` is unknown (no such job, or its files were cleaned up).`;
  return { content: [{ type: "text", text }], isError: res.outcome === "unknown" };
}

/** What buildServer needs from the agent-host for the web tools. */
export interface AgentToolsWiring {
  /** Injectable fetch for web_fetch (defaults to global fetch). */
  fetchImpl?: typeof fetch;
}

/** Build an McpServer bound to one conversation, registering whichever capabilities are wired. */
export async function buildServer(
  conversationId: string,
  agentTools?: AgentToolsWiring,
  jobs?: JobManager,
  models?: ModelToolsWiring,
  resources?: WorkspaceResourceToolsWiring,
  scheduler?: SchedulerToolsWiring,
  subagents?: SubagentManager,
  titles?: TitleToolsWiring,
  images?: ImageToolsWiring,
  conversation?: ConversationToolsWiring,
  videos?: VideoToolsWiring,
  notify?: NotifyToolsWiring,
): Promise<McpServer> {
  const server = new McpServer({ name: "scooter-env", version: "1.0.0" });
  if (notify) registerNotifyTools(server, notify, conversationId);
  if (titles) {
    server.registerTool(
      "set_conversation_title",
      {
        title: "Rename this conversation",
        description:
          "Rename THIS conversation in the sidebar. You normally title a conversation by emitting " +
          "<title>…</title> at the very start of your first reply; that marker is accepted only once, " +
          "so use this tool when the subject has genuinely changed and the old title is now wrong " +
          "(the user's own rename always wins and is never overwritten). Do not call this to set the " +
          "opening title, and do not call it repeatedly as a task progresses.",
        inputSchema: {
          title: z
            .string()
            .describe(`The new title: concise, 3–6 words, no trailing punctuation (max ${MAX_TITLE_LENGTH} chars).`),
        },
      },
      async (args) =>
        handleSetConversationTitle(titles, conversationId, args) as Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }>,
    );
  }
  if (conversation) {
    server.registerTool(
      "conversation_status",
      {
        title: "Show this conversation's status",
        description:
          "Show THIS conversation's id, title, owner, visibility (shared or private), whether the " +
          "workspace acts as the owner and, if not, which authors taint it, model, workspace state and " +
          "size, age and last activity. Check it before relying on the owner's credentials (SSH " +
          "key, commit identity, forge tokens).",
        inputSchema: {},
      },
      async () =>
        handleConversationStatus(conversation, conversationId) as Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }>,
    );
    server.registerTool(
      "make_conversation_private",
      {
        title: "Make this conversation private",
        description:
          "Ask the owner to make THIS conversation private, so only they can see or prompt it and the " +
          "workspace acts as them (their SSH key, their commit identity, forge tokens). Puts an approval " +
          "card in the conversation with your reason; you get a message with the answer. One-way: only " +
          "the owner can make it shared again, from the UI. Call it when the task needs the owner's own " +
          "credentials and the conversation is shared, instead of asking in chat.",
        inputSchema: {
          reason: z.string().describe("Why the task needs the owner's credentials; the owner reads this."),
        },
      },
      async (args) =>
        handleMakeConversationPrivate(conversation, conversationId, args) as Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }>,
    );
    if (conversation.requestSeal) {
      server.registerTool(
        "seal_conversation",
        {
          title: "Seal this conversation for good",
          description:
            "Ask the owner to seal THIS conversation: it becomes private and can never be shared " +
            "again, and its history is never copied into another conversation (handoff, search, " +
            "personalization). Puts an approval card in the conversation with your reason; you get a " +
            "message with the answer. Call it when the broker says a capability needs a sealed " +
            "conversation, never on your own initiative.",
          inputSchema: {
            reason: z.string().describe("What needs the seal, e.g. the capability the broker named; the owner reads this."),
          },
        },
        async (args) =>
          handleSealConversation(conversation, conversationId, args) as Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }>,
      );
    }
    if (conversation.requestUntaint) {
      server.registerTool(
        "request_untaint",
        {
          title: "Ask the owner to clear this conversation's taint",
          description:
            "Ask the owner to vouch for the text other people wrote in THIS private conversation, so " +
            "the workspace acts as them again (SSH key, commit identity, forge tokens). Puts an approval " +
            "card in the conversation listing those authors and your reason; you get a message with " +
            "the answer. Only the owner can clear it. Use it when a task needs their credentials and " +
            "conversation_status or the broker says the conversation is tainted, instead of asking in chat.",
          inputSchema: {
            reason: z.string().describe("Why the task needs the owner's credentials; the owner reads this."),
          },
        },
        async (args) =>
          handleRequestUntaint(conversation, conversationId, args) as Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }>,
      );
    }
  }
  if (jobs) {
    server.registerTool(
      "run_background",
      {
        title: "Run a command in the background",
        description:
          "Start a long-running shell command (a build, a test suite) DETACHED in your workspace and keep " +
          "working — it does NOT block this turn. Returns a job id. You are notified when it finishes, so end your turn " +
          "rather than polling; check_background reads its output, and subscribe with a timeout adds a deadline; kill_background stops it. Output is captured to a log " +
          "in the pod. Use this instead of a normal shell tool call for anything that takes more than a few seconds.",
        inputSchema: { command: z.string().describe("The shell command to run in the background.") },
      },
      async (args) => handleRunBackground(jobs, conversationId, args) as Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }>,
    );
    server.registerTool(
      "check_background",
      {
        title: "Check a background job",
        description:
          `Report a background job's state (running / exited + exit code) and a window of its log: the last ` +
          `${DEFAULT_MAX_OUTPUT} bytes by default, at most ${MAX_OUTPUT_CAP} per call (larger results break the ` +
          `tool connection). Page earlier output with offset, or grep the log path it reports.`,
        inputSchema: {
          job_id: z.string().describe("The job id returned by run_background."),
          max_bytes: z.number().int().positive().optional().describe(`Bytes of log to return (default ${DEFAULT_MAX_OUTPUT}, max ${MAX_OUTPUT_CAP}).`),
          offset: z.number().int().nonnegative().optional().describe("Read from this byte offset instead of the tail."),
        },
      },
      async (args) => handleCheckBackground(jobs, conversationId, args) as Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }>,
    );
    server.registerTool(
      "list_background",
      {
        title: "List background jobs",
        description: "List this conversation's background jobs (newest first) with their commands.",
        inputSchema: {},
      },
      async () => handleListBackground(jobs, conversationId) as Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }>,
    );
    server.registerTool(
      "kill_background",
      {
        title: "Kill a background job",
        description:
          "Stop a running background job — SIGTERM then SIGKILL to its whole process group (so a build's " +
          "child processes are reaped too). Use it to abort a job you started that's no longer needed or is stuck.",
        inputSchema: { job_id: z.string().describe("The job id returned by run_background.") },
      },
      async (args) => handleKillBackground(jobs, conversationId, args) as Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }>,
    );
  }
  if (subagents) {
    type TR = Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }>;
    server.registerTool(
      "spawn_subagent",
      {
        title: "Spawn a subagent",
        description:
          "Delegate a task to a SUBAGENT — a second agent that shares THIS conversation's workspace (same " +
          "/workspace files + credentials) and works in the BACKGROUND without blocking your turn. Returns a " +
          "subagent id. IMPORTANT: after spawning, END YOUR TURN (or do other work) — you'll be nudged " +
          "AUTOMATICALLY with the subagent's result the moment it finishes. Do NOT sit in a check_subagent " +
          "poll loop (that keeps you busy and delays the result). Use it to fan out independent work (research " +
          "a question, investigate a subsystem) in parallel. Note: subagents share your /workspace — avoid " +
          "having two edit the same files at once. Spawning is capped (a few running per conversation, and " +
          "subagents usually cannot spawn their own): prefer doing small lookups yourself.",
        inputSchema: {
          prompt: z.string().describe("The task for the subagent (be specific; it starts fresh with no context)."),
          title: z.string().optional().describe("A short label for the subagent (shown in the UI)."),
          model: z.string().optional().describe("Override the subagent's model (defaults to yours). Call list_models to see valid ids — e.g. delegate a big/cheap task to a smaller model."),
        },
      },
      async (args) => handleSpawnSubagent(subagents, conversationId, args) as TR,
    );
    server.registerTool(
      "list_subagents",
      {
        title: "List subagents",
        description: "List the subagents you've spawned in this conversation, with their status + latest activity.",
        inputSchema: {},
      },
      async () => handleListSubagents(subagents, conversationId) as TR,
    );
    server.registerTool(
      "check_subagent",
      {
        title: "Check a subagent",
        description:
          "Report a subagent's status (running / idle / ended) + its latest activity, or its final result once " +
          "done. Only for a subagent YOU spawned here. Use it ONCE to check in — if it's still running, end " +
          "your turn (you'll be nudged with the result automatically); don't call this in a loop.",
        inputSchema: { subagent_id: z.string().describe("The id returned by spawn_subagent.") },
      },
      async (args) => handleCheckSubagent(subagents, conversationId, args) as TR,
    );
    server.registerTool(
      "cancel_subagent",
      {
        title: "Cancel a subagent",
        description:
          "Stop a subagent's current run (a task you delegated that's no longer needed or is stuck). Only " +
          "works for a subagent you spawned in this conversation.",
        inputSchema: { subagent_id: z.string().describe("The id returned by spawn_subagent.") },
      },
      async (args) => handleCancelSubagent(subagents, conversationId, args) as TR,
    );
    server.registerTool(
      "send_to_subagent",
      {
        title: "Clarify a running subagent",
        description:
          "Course-correct a subagent you see diverging: send a CLARIFICATION that interrupts its current turn " +
          "(e.g. 'focus on the login path, not signup'). It factors your note in and keeps working; its result " +
          "still returns to you automatically. Only works while the subagent is RUNNING — if it's already " +
          "finished or idle, this fails (its result already came back; use spawn_subagent for new work). Use " +
          "monitor_subagent first if you're unsure what it's doing.",
        inputSchema: {
          subagent_id: z.string().describe("The id returned by spawn_subagent."),
          message: z.string().describe("The clarification / course-correction to inject into its current turn."),
        },
      },
      async (args) => handleSendToSubagent(subagents, conversationId, args) as TR,
    );
    server.registerTool(
      "monitor_subagent",
      {
        title: "Monitor a subagent's recent activity",
        description:
          "Read a subagent's RECENT turns — its messages AND a compact summary of the tools it ran — so you can " +
          "see what it's actually doing and whether it's on track. Only for a subagent you spawned here. Use " +
          "this to decide if you need to send_to_subagent a clarification. (This is a one-shot read; don't poll " +
          "it in a loop — you'll be nudged with the result when it finishes.)",
        inputSchema: {
          subagent_id: z.string().describe("The id returned by spawn_subagent."),
          turns: z.number().optional().describe("How many recent turns to show (default 6, max 30)."),
        },
      },
      async (args) => handleMonitorSubagent(subagents, conversationId, args) as TR,
    );
    server.registerTool(
      "search_subagent",
      {
        title: "Search a subagent's history",
        description:
          "Search a subagent's FULL message history (its text + the tools it ran) for a query string — e.g. find " +
          "where it touched a file or mentioned an error. Only for a subagent you spawned here.",
        inputSchema: {
          subagent_id: z.string().describe("The id returned by spawn_subagent."),
          query: z.string().describe("Text to search for (case-insensitive)."),
        },
      },
      async (args) => handleSearchSubagent(subagents, conversationId, args) as TR,
    );
  }
  // web_fetch needs no broker and no credential, so it is registered unconditionally.
  registerWebFetch(server, { fetchImpl: agentTools?.fetchImpl });

  // Model self-selection is registered only when more than one model is offered.
  if (models && models.catalog.models.length > 1) {
    server.registerTool(
      "list_models",
      {
        title: "List available models",
        description:
          "List the models you can run on, with a deployment hint for each (fast/cheap vs slow/powerful) " +
          "and which is current/default. Use this before switch_model to pick the right model for the task.",
        inputSchema: {},
      },
      async () => handleListModels(models, conversationId) as { content: Array<{ type: "text"; text: string }>; isError?: boolean },
    );
    server.registerTool(
      "switch_model",
      {
        title: "Switch your model",
        description:
          "Switch the model YOU run on for the rest of this conversation. Escalate to a more powerful model " +
          "for complex planning / research / hard debugging; drop to a faster/cheaper one for simple work. " +
          "Applies immediately: your current turn ends and you continue on the new model — no need to repeat " +
          "anything. Pass an exact model id from list_models.",
        inputSchema: { model: z.string().describe("The exact model id to switch to (from list_models).") },
      },
      async (args) => handleSwitchModel(models, conversationId, args) as Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }>,
    );
  }
  // Workspace right-sizing records a new size on the broker, applied on the next workspace restart.
  if (resources) {
    server.registerTool(
      "show_workspace_resources",
      {
        title: "Show your workspace resources",
        description:
          "Show your workspace's current cpu / memory / gpu (requests and limits). Use this before " +
          "set_workspace_resources to see what you have.",
        inputSchema: {},
      },
      async () => handleShowWorkspaceResources(resources, conversationId) as Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }>,
    );
    server.registerTool(
      "set_workspace_resources",
      {
        title: "Resize your workspace",
        description:
          "Change the cpu / memory / gpu YOUR workspace runs with. The new size is RECORDED and takes effect on the " +
          "NEXT workspace restart — it does NOT restart the running pod, so nothing in flight is interrupted. " +
          "Scale up for a heavy build/large model; scale down when idle. Accepts EITHER a named preset (size: " +
          "\"tiny\"/\"small\"/\"medium\"/\"large\") OR raw resources (cpu/memory/gpu fields). Omit all fields to " +
          "keep current. Quantities are k8s-style (cpu \"500m\"/\"2\", memory \"1Gi\"/\"512Mi\", gpu a whole number).",
        inputSchema: {
          size: z.string().optional().describe('Named preset: "tiny", "small", "medium", or "large" (deployment may have more).'),
          requestCpu: z.string().optional().describe('cpu request, e.g. "500m" or "2" (ignored if size is set).'),
          requestMemory: z.string().optional().describe('memory request, e.g. "1Gi" (ignored if size is set).'),
          requestGpu: z.number().int().nonnegative().optional().describe("whole GPUs to request (ignored if size is set)."),
          limitCpu: z.string().optional().describe('cpu limit, e.g. "2" (ignored if size is set).'),
          limitMemory: z.string().optional().describe('memory limit, e.g. "8Gi" (ignored if size is set).'),
          limitGpu: z.number().int().nonnegative().optional().describe("whole GPUs to limit (ignored if size is set)."),
        },
      },
      async (args) => handleSetWorkspaceResources(resources, conversationId, args) as Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }>,
    );
    if (resources.restartWorkspace) {
      server.registerTool(
        "restart_workspace",
        {
          title: "Restart your workspace",
          description:
            "Restart YOUR workspace pod onto the deployment's current image and your recorded size " +
            "(set_workspace_resources), and wait until it is back. Your turn continues. /workspace, installed " +
            "modules and /nix/store builds persist; running processes, background jobs and web services STOP " +
            "and must be restarted. Save state first. Refused while another conversation's run is using the workspace, " +
            "or while the user is using one of its web services (Files, notebook, VS Code, terminal) unless you pass force.",
          inputSchema: { force: FORCE_SCHEMA },
        },
        async (args) => handleRestartWorkspace(resources, conversationId, args) as Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }>,
      );
    }
    if (resources.stopWorkspace) {
      server.registerTool(
        "stop_workspace",
        {
          title: "Stop your workspace",
          description:
            "Stop YOUR workspace pod now to free its node capacity, instead of waiting for the idle timeout. Call it " +
            "as your LAST action when you are finished: any later workspace tool call starts the pod again (one pod " +
            "boot). /workspace persists; running processes, background jobs and web services stop. Returns any " +
            "pending update or size change, which applies when the workspace next starts. Refused while the user is " +
            "using one of its web services (Files, notebook, VS Code, terminal); then just end your turn.",
          inputSchema: { force: FORCE_SCHEMA },
        },
        async (args) => handleStopWorkspace(resources, conversationId, args) as Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }>,
      );
    }
    if (resources.workspace) {
      const ws = resources.workspace;
      server.registerTool(
        "expand_workspace",
        {
          title: "Grow your /workspace volume",
          description:
            "Grow YOUR /workspace volume NOW, while the workspace runs (no restart). Use it before a big clone, " +
            "build cache or dataset would fill the disk; show_workspace_resources shows the size and limits. " +
            "Volumes only grow, never shrink, and the cloud allows one change per volume every 6 hours, so ask " +
            "for real headroom in one go (e.g. double). Above the deployment's soft limit it puts an approval " +
            "card in front of the owner instead, and you get a message with the answer.",
          inputSchema: {
            size: z.string().describe('The new total size, a k8s quantity like "50Gi"; must exceed the current size.'),
            reason: z.string().describe("Why you need the space; the owner reads it when approval is needed."),
          },
        },
        async (args) => handleExpandWorkspace(ws, conversationId, args) as Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }>,
      );
    }
    if (resources.waitForWorkspace) {
      server.registerTool(
        "wait_for_workspace",
        {
          title: "Wait for your workspace to start",
          description:
            "Wait until YOUR workspace pod is Ready, or the timeout passes, and say why if it isn't. Your turn can start " +
            "before the pod is up (e.g. while it waits for node CPU): think and use tools that don't run in the " +
            "workspace meanwhile, then call this before workspace work instead of retrying commands that time out. " +
            "Returns at once when the pod is already Ready.",
          inputSchema: {
            timeout_seconds: z
              .number()
              .int()
              .positive()
              .max(WAIT_FOR_WORKSPACE_MAX_SECONDS)
              .optional()
              .describe(`How long to wait (default ${WAIT_FOR_WORKSPACE_DEFAULT_SECONDS}, max ${WAIT_FOR_WORKSPACE_MAX_SECONDS}).`),
          },
        },
        async (args) =>
          handleWaitForWorkspace(resources, conversationId, args) as Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }>,
      );
    }
  }
  if (images) {
    server.registerTool(
      "view_image",
      {
        title: "View an image in your workspace",
        description:
          "Look at an image file in YOUR workspace (a screenshot you took, a rendered chart, a downloaded PNG) and " +
          `return it as an image you can see. Supports .png, .jpg, .jpeg, .gif and .webp up to ${IMAGE_MAX_BYTES / 1024 / 1024} MB.`,
        inputSchema: { path: z.string().describe("Path to the image in the workspace; relative paths resolve under /workspace.") },
      },
      async (args) => handleViewImage(images, conversationId, args),
    );
  }
  if (videos) {
    server.registerTool(
      "show_video",
      {
        title: "Show the user a video from your workspace",
        description:
          "Play a video file from YOUR workspace (a screen recording, a rendered animation) inline in the chat for the " +
          `user. You cannot watch it yourself. Supports .mp4, .m4v and .webm up to ${Math.floor(videos.maxBytes / 1024 / 1024)} MB; ` +
          "use H.264 or VP9 so every browser can play it.",
        inputSchema: { path: z.string().describe("Path to the video in the workspace; relative paths resolve under /workspace.") },
      },
      async (args) => handleShowVideo(videos, conversationId, args),
    );
  }
  if (scheduler) {
    // The agent manages its own scheduled tasks, scoped to this conversation's owner.
    registerSchedulerTools(server, scheduler, conversationId);
  }
  return server;
}

export interface McpEndpoint {
  /** Handle an HTTP request to the MCP endpoint, taking the conversation from the signed token in `Authorization: Bearer …`, never from the URL. */
  handle(req: IncomingMessage, res: ServerResponse, body: unknown): Promise<void>;
  /** The MCP URL a conversation's newSession should advertise, the same for every conversation since the scope travels in the credential. */
  urlFor(conversationId: string): string;
  /** The bearer conversation-token header a client must send to reach this conversation's tools, or [] when no signing secret is configured. */
  headersFor(conversationId: string, owner?: string): Array<{ name: string; value: string }>;
}

/** The conversation this request may act for, taken only from the signed bearer token, or undefined (an unconfigured secret fails closed). */
export function resolveConversation(req: IncomingMessage, secret: string): string | undefined {
  if (!secret) return undefined;
  const token = bearerFrom(req.headers.authorization);
  if (!token) return undefined;
  const res = verifyConvToken(token, secret);
  if (!res.ok) {
    log.warn("rejected an MCP request", { reason: res.reason });
    return undefined;
  }
  return res.conversationId;
}

export function createMcpEndpoint(deps: {
  baseUrl: string;
  path?: string;
  /** HS256 secret for minting and verifying conversation tokens; empty makes the endpoint reject every request. */
  convTokenSecret?: string;
  /** Override the token lifetime (default DEFAULT_CONV_TOKEN_TTL_SECONDS). */
  convTokenTtlSeconds?: number;
  /** Wiring for the web tools. */
  agentTools?: AgentToolsWiring;
  /** When provided, exposes the background-job tools. */
  jobs?: JobManager;
  /** When provided and more than one model is offered, exposes list_models / switch_model. */
  models?: ModelToolsWiring;
  /** Exposes the workspace resource, restart and stop tools. */
  resources?: WorkspaceResourceToolsWiring;
  /** When provided, exposes the scheduled-task tools. */
  scheduler?: SchedulerToolsWiring;
  /** When provided, exposes the subagent tools. */
  subagents?: SubagentManager;
  /** When provided, exposes set_conversation_title. */
  titles?: TitleToolsWiring;
  /** When provided, exposes view_image. */
  images?: ImageToolsWiring;
  /** When provided, exposes conversation_status and make_conversation_private. */
  conversation?: ConversationToolsWiring;
  /** When provided, exposes show_video. */
  videos?: VideoToolsWiring;
  /** When provided, exposes the subscription and notification tools. */
  notify?: NotifyToolsWiring;
}): McpEndpoint {
  const path = deps.path ?? "/mcp";
  const secret = deps.convTokenSecret ?? "";
  const ttlSeconds = deps.convTokenTtlSeconds;
  if (!secret) {
    // Every request will 401, so say so at ERROR once on the way up.
    log.error(
      "no CONV_TOKEN_SECRET: the MCP endpoint will reject EVERY request and the agent " +
        "will have no platform tools. The kubenix module provisions this secret; set it.",
    );
  }
  return {
    urlFor() {
      return `${deps.baseUrl.replace(/\/$/, "")}${path}`;
    },
    headersFor(conversationId, owner) {
      if (!secret) return [];
      return [
        {
          name: "Authorization",
          value: `Bearer ${mintConvToken(conversationId, secret, { owner, ttlSeconds })}`,
        },
      ];
    },
    async handle(req, res, body) {
      const conv = resolveConversation(req, secret);
      if (!conv) {
        // 401 because the caller is unidentified, not malformed.
        res.statusCode = 401;
        res.end("missing or invalid conversation token");
        return;
      }
      // Stateless transport with no session id.
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      const server = await buildServer(conv, deps.agentTools, deps.jobs, deps.models, deps.resources, deps.scheduler, deps.subagents, deps.titles, deps.images, deps.conversation, deps.videos, deps.notify);
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    },
  };
}
