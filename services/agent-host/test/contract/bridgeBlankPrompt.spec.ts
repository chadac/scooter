/** The bridge never sends a blank text block, which Bedrock rejects for the whole session. */

import { describe, it, expect } from "vitest";

import { ATTACHMENTS_ONLY_TEXT, createSessionBridge, type AguiEvent } from "../../src/bridge.js";
import type { AcpClient, ContentBlock, PromptParams } from "../../src/acp/client.js";
import type { HookEvent, HookOutcome, HookRunner } from "../../src/hooks/types.js";
import { createWorkspaceExecBackend } from "../../src/exec/workspaceExec.js";
import { createFakeSandboxApi } from "../fakes/fakeSandboxApi.js";

/** Records every prompt's blocks and answers each with "ok". */
function recordingAcp() {
  const prompts: ContentBlock[][] = [];
  let cb: ((sid: string, u: unknown) => void) | undefined;
  const client: AcpClient = {
    initialize: async () => ({ protocolVersion: 1 }),
    newSession: async () => ({ sessionId: "acp-1" }),
    prompt: async (p: PromptParams) => {
      prompts.push(p.prompt as ContentBlock[]);
      cb?.("acp-1", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
      return { stopReason: "end_turn" };
    },
    cancel: async () => {},
    killActiveTerminals: async () => {},
    isAlive: () => true,
    onSessionUpdate: (f) => {
      cb = f as never;
      return () => {};
    },
    onTerminalCreated: () => () => {},
    onPermissionRequest: () => {},
    close: async () => {},
  };
  return { client, prompts };
}

/** A HookRunner answering only the Stop event. */
function stopHooks(answer: Partial<HookOutcome>): HookRunner {
  return {
    has: async (e: HookEvent) => e === "Stop",
    run: async (event) => ({
      context: [],
      systemMessages: [],
      runs: [{ id: "test-hook", event, decision: answer.block ? "block" : "allow", ms: 0 }],
      ...(event === "Stop" ? answer : {}),
    }),
  };
}

const priorLog: AguiEvent[] = [
  { type: "TEXT_MESSAGE_START", messageId: "u1", role: "user" } as never,
  { type: "TEXT_MESSAGE_CONTENT", messageId: "u1", delta: "add a readme" } as never,
  { type: "TEXT_MESSAGE_END", messageId: "u1" } as never,
];

const image = { assetId: "img1.png", mimeType: "image/png" };

function makeBridge(agent: AcpClient, extra: Partial<Parameters<typeof createSessionBridge>[0]> = {}) {
  return createSessionBridge({
    config: { cwd: "/workspace", skillsDir: "/skills", agent: { command: "fake", args: [], env: {} }, sandbox: { name: "s", namespace: "ns" } },
    exec: createWorkspaceExecBackend(createFakeSandboxApi()),
    acpClient: agent,
    readAsset: async () => ({ data: Buffer.from([1, 2, 3]), mimeType: "image/png" }),
    firstActivityTimeoutMs: 0,
    livenessProbeMs: 0,
    ...extra,
  });
}

const blankTexts = (blocks: ContentBlock[]) => blocks.filter((b) => b.type === "text" && b.text.trim() === "");

describe("bridge: no blank text blocks in the prompt", () => {
  it("an attachment-only message after a history preamble sends no blank block", async () => {
    const agent = recordingAcp();
    const bridge = makeBridge(agent.client, { loadHistory: async () => priorLog });
    await bridge.start();
    await bridge.prompt({ threadId: "t1", text: "", images: [image] });

    expect(agent.prompts).toHaveLength(1);
    const blocks = agent.prompts[0];
    expect(blankTexts(blocks)).toEqual([]);
    expect(blocks[0]).toMatchObject({ type: "text", text: expect.stringContaining("add a readme") });
    expect(blocks.some((b) => b.type === "image")).toBe(true);
  });

  it("an image-only message sends the upload note as its text", async () => {
    const agent = recordingAcp();
    const bridge = makeBridge(agent.client);
    await bridge.start();
    await bridge.prompt({ threadId: "t1", text: "", images: [image] });

    const blocks = agent.prompts[0];
    expect(blankTexts(blocks)).toEqual([]);
    expect(blocks.map((b) => b.type)).toEqual(["text", "image"]);
    expect(blocks[0]).toMatchObject({ type: "text", text: expect.stringContaining("/workspace/uploads/img1.png") });
  });

  it("an attachment-only message with nothing readable sends the placeholder", async () => {
    const agent = recordingAcp();
    const bridge = makeBridge(agent.client, { readAsset: async () => null });
    await bridge.start();
    await bridge.prompt({ threadId: "t1", text: "", images: [image] });

    expect(agent.prompts[0]).toEqual([{ type: "text", text: ATTACHMENTS_ONLY_TEXT }]);
  });

  it("a whitespace-only message with no attachments still sends the placeholder", async () => {
    const agent = recordingAcp();
    const bridge = makeBridge(agent.client);
    await bridge.start();
    await bridge.prompt({ threadId: "t1", text: "  \n " });

    expect(agent.prompts[0]).toEqual([{ type: "text", text: ATTACHMENTS_ONLY_TEXT }]);
  });

  it("a normal text message is unchanged", async () => {
    const agent = recordingAcp();
    const bridge = makeBridge(agent.client);
    await bridge.start();
    await bridge.prompt({ threadId: "t1", text: "hello there" });

    expect(agent.prompts).toEqual([[{ type: "text", text: "hello there" }]]);
  });

  it("the user's message is persisted as typed, not as the placeholder", async () => {
    const agent = recordingAcp();
    const bridge = makeBridge(agent.client, { readAsset: async () => null });
    const events: AguiEvent[] = [];
    bridge.onEvent((e) => events.push(e));
    await bridge.start();
    await bridge.prompt({ threadId: "t1", text: "", images: [image] });

    expect(agent.prompts[0][0]).toEqual({ type: "text", text: ATTACHMENTS_ONLY_TEXT });
    expect(JSON.stringify(events)).not.toContain(ATTACHMENTS_ONLY_TEXT);
  });

  it("a blank Stop-hook continuation is not sent", async () => {
    const agent = recordingAcp();
    const bridge = makeBridge(agent.client, { hooks: stopHooks({ block: "  \n " }) });
    await bridge.start();
    await bridge.prompt({ threadId: "t1", text: "fix it" });

    expect(agent.prompts).toHaveLength(1);
    expect(agent.prompts.flatMap(blankTexts)).toEqual([]);
  });

  it("a non-blank Stop-hook continuation is still sent", async () => {
    const agent = recordingAcp();
    const bridge = makeBridge(agent.client, { hooks: stopHooks({ block: "Open the PR." }), maxStopBlocks: 1 });
    await bridge.start();
    await bridge.prompt({ threadId: "t1", text: "fix it" });

    expect(agent.prompts).toHaveLength(2);
    expect(agent.prompts[1]).toEqual([{ type: "text", text: expect.stringContaining("Open the PR.") }]);
  });
});
