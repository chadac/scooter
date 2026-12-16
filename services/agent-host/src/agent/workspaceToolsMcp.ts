// goose's shell and file tools, served over MCP and run in the workspace.

import type { IncomingMessage, ServerResponse } from "node:http";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { BASH_TIMEOUT_MAX_S, workspaceToolHandlers, type ToolResult } from "@scooter/claude-sdk-provider";

import type { ExecBackend } from "../types.js";
import { resolveConversation } from "./mcpServer.js";

/** The MCP server name goose prefixes these tools with. */
export const WORKSPACE_TOOLS_SERVER = "workspace";

export interface WorkspaceToolsEndpoint {
  /** Serve one MCP request for the conversation named by its bearer token. */
  handle(req: IncomingMessage, res: ServerResponse, body: unknown): Promise<void>;
  url(): string;
}

export function createWorkspaceToolsEndpoint(deps: {
  baseUrl: string;
  convTokenSecret: string;
  /** The live exec backend of a conversation this pod runs, if any. */
  execFor(conversationId: string): ExecBackend | undefined;
}): WorkspaceToolsEndpoint {
  return {
    url: () => `${deps.baseUrl.replace(/\/$/, "")}/workspace-tools-mcp`,
    async handle(req, res, body) {
      const conv = resolveConversation(req, deps.convTokenSecret);
      const exec = conv === undefined ? undefined : deps.execFor(conv);
      if (!exec) {
        res.statusCode = conv === undefined ? 401 : 404;
        res.end(conv === undefined ? "missing or invalid conversation token" : "no live workspace for this conversation");
        return;
      }
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      await buildWorkspaceToolsServer(exec).connect(transport);
      await transport.handleRequest(req, res, body);
    },
  };
}

/** An MCP server whose bash/read/write/edit/glob/grep exec into `exec`. */
export function buildWorkspaceToolsServer(exec: ExecBackend): McpServer {
  const h = workspaceToolHandlers(exec);
  const server = new McpServer({ name: WORKSPACE_TOOLS_SERVER, version: "1.0.0" });
  // The MCP SDK's result type is wider than ToolResult's.
  const tool = <A>(
    name: string,
    description: string,
    inputSchema: z.ZodRawShape,
    handler: (args: A) => Promise<ToolResult>,
  ) =>
    server.registerTool(name, { description, inputSchema }, ((args: A) => handler(args)) as never);

  tool<{ command: string; cwd?: string; timeout?: number }>(
    "bash",
    "Run a shell command in the workspace. It blocks until the command exits or times out " +
      `(the deployment default, normally 5 min). Set \`timeout\` (seconds, max ${BASH_TIMEOUT_MAX_S}) shorter for ` +
      "commands that might hang, or longer for a known-slow build; use run_background for anything longer.",
    {
      command: z.string(),
      cwd: z.string().optional(),
      timeout: z.number().positive().max(BASH_TIMEOUT_MAX_S).optional().describe("Seconds before the command is killed."),
    },
    (a) => h.bash(a),
  );
  tool<{ path: string }>(
    "read",
    "Read a file from the workspace. Images (.png, .jpg, .jpeg, .gif, .webp, up to 5 MB) are returned as images.",
    { path: z.string() },
    (a) => h.read(a),
  );
  tool<{ path: string; content: string }>(
    "write",
    "Write (create/overwrite) a file in the workspace.",
    { path: z.string(), content: z.string() },
    (a) => h.write(a),
  );
  tool<{ path: string; old_string: string; new_string: string }>(
    "edit",
    "Replace an exact unique string in a workspace file.",
    { path: z.string(), old_string: z.string(), new_string: z.string() },
    (a) => h.edit(a),
  );
  tool<{ pattern: string; path?: string }>(
    "glob",
    "Find files by path pattern in the workspace (e.g. '**/*.ts'). Results are sorted and may be capped.",
    { pattern: z.string(), path: z.string().optional() },
    (a) => h.glob(a),
  );
  tool<{ pattern: string; path?: string; glob?: string }>(
    "grep",
    "Search file contents in the workspace. Returns file:line:text; results may be capped.",
    { pattern: z.string(), path: z.string().optional(), glob: z.string().optional() },
    (a) => h.grep(a),
  );
  return server;
}
