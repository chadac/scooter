/** A prompt naming a model runs on it; one naming none follows the latest switch. */

import { describe, it, expect, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createSessionBridge } from "../../src/bridge.js";
import type { AcpClient, PromptParams, SessionUpdate } from "../../src/acp/client.js";
import { createSessionManager, type WorkspaceProvisioner } from "../../src/session/manager.js";
import { createFileConversationStore } from "../../src/session/fileStore.js";
import { createWorkspaceExecBackend } from "../../src/exec/workspaceExec.js";
import { createFakeSandboxApi } from "../fakes/fakeSandboxApi.js";
import { removeRoot, trackWrites } from "../support/tempRoot.js";

/** One agent per bridge, logging each prompt under its model; "slow" waits for release. */
function agents() {
  const seen: Array<{ model?: string; text: string }> = [];
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  const clientFor = (model?: string): AcpClient => {
    let cb: ((sid: string, u: SessionUpdate) => void) | undefined;
    return {
      initialize: async () => ({ protocolVersion: 1 }),
      newSession: async () => ({ sessionId: `acp-${model}` }),
      prompt: async (p: PromptParams) => {
        const text = p.prompt.map((b) => (b.type === "text" ? b.text : "")).join("\n");
        seen.push({ model, text });
        if (text.includes("slow")) await released;
        cb?.(p.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
        return { stopReason: "end_turn" };
      },
      cancel: async () => {},
      killActiveTerminals: async () => {},
      isAlive: () => true,
      onSessionUpdate: (f) => {
        cb = f;
        return () => {};
      },
      onTerminalCreated: () => () => {},
      onPermissionRequest: () => {},
      close: async () => {},
    };
  };
  return { seen, release, clientFor };
}

function host(root: string, clientFor: (model?: string) => AcpClient) {
  const provisioner: WorkspaceProvisioner = {
    create: vi.fn(async (id: string) => ({ name: `conv-${id}`, namespace: "ns" })),
    suspend: vi.fn(async () => {}),
    resume: vi.fn(async (ref) => ref),
    destroy: vi.fn(async () => {}),
  };
  return createSessionManager({
    provisioner,
    store: trackWrites(root, createFileConversationStore(root)),
    // `pod` holds only the launch's workspace ref.
    bridgeFactory: ({ conversationId, workspaceReady, model, pickedProvider: _p, owner: _o, ...pod }) =>
      createSessionBridge({
        conversationId,
        workspaceReady,
        model,
        config: { cwd: "/workspace", skillsDir: "/skills", agent: { command: "fake", args: [], env: {} }, ...pod },
        exec: createWorkspaceExecBackend(createFakeSandboxApi()),
        acpClient: clientFor(model),
        firstActivityTimeoutMs: 0,
        livenessProbeMs: 0,
      }),
  });
}

describe("the manager and per-prompt models", () => {
  it("runs named prompts on their models and unnamed ones on the latest", async () => {
    const root = mkdtempSync(join(tmpdir(), "per-item-model-"));
    try {
      const { seen, release, clientFor } = agents();
      const sessions = host(root, clientFor);
      const thread = "thread-per-item" as never;
      const conv = await sessions.start(thread, "opus");

      const running = sessions.promptByThread(thread, "slow turn", undefined);
      await vi.waitFor(() => expect(seen).toHaveLength(1));
      const queued = [
        sessions.promptByThread(thread, "named sonnet", "sonnet"),
        sessions.promptByThread(thread, "named opus", "opus"),
        sessions.promptByThread(thread, "named none", undefined),
      ];
      await vi.waitFor(() => expect(sessions.get(conv.id)?.bridge?.queueState().queued).toBe(3));
      release();

      const results = await Promise.allSettled([running, ...queued]);
      expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled", "fulfilled", "fulfilled"]);
      const ranOn = (text: string) => seen.filter((s) => s.text.includes(text)).map((s) => s.model);
      expect(ranOn("slow turn")).toEqual(["opus"]);
      expect(ranOn("named sonnet")).toEqual(["sonnet"]);
      expect(ranOn("named opus")).toEqual(["opus"]);
      expect(ranOn("named none")).toEqual(["opus"]);
    } finally {
      await removeRoot(root);
    }
  });

  it("replays a named prompt on its model and an unnamed one on the new model", async () => {
    const root = mkdtempSync(join(tmpdir(), "replay-model-"));
    try {
      const { seen, release, clientFor } = agents();
      const sessions = host(root, clientFor);
      const thread = "thread-replay-model" as never;
      const conv = await sessions.start(thread, "opus");

      void sessions.promptByThread(thread, "slow turn", undefined).catch(() => {});
      await vi.waitFor(() => expect(seen).toHaveLength(1));
      void sessions.promptByThread(thread, "named opus", "opus").catch(() => {});
      void sessions.enqueueByThread(thread, "named none");
      await vi.waitFor(() => expect(sessions.get(conv.id)?.bridge?.queueState().queued).toBe(2));
      await sessions.suspend(conv.id);
      release();
      // The conversation moves on to sonnet before it is revived.
      await sessions.setModel(conv.id, "sonnet");
      await sessions.revive(conv.id);

      const ranOn = (text: string) => seen.filter((s) => s.text.includes(text)).map((s) => s.model);
      await vi.waitFor(() => expect(ranOn("named none")).toHaveLength(1));
      await vi.waitFor(() => expect(ranOn("named opus")).toHaveLength(1));
      expect(ranOn("named opus")).toEqual(["opus"]);
      expect(ranOn("named none")).toEqual(["sonnet"]);
    } finally {
      await removeRoot(root);
    }
  });
});
