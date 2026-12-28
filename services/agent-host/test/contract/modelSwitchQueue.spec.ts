/**
 * A prompt naming a new model while a turn runs: the turn finishes on the old model, then the
 * queued prompts and the new one run on the new model. Nothing is dropped.
 */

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

describe("a prompt that switches model while a turn runs", () => {
  it("lets the turn finish and runs every queued prompt on the new model", async () => {
    const root = mkdtempSync(join(tmpdir(), "model-switch-queue-"));
    try {
      const { seen, release, clientFor } = agents();
      const provisioner: WorkspaceProvisioner = {
        create: vi.fn(async (id: string) => ({ name: `conv-${id}`, namespace: "ns" })),
        suspend: vi.fn(async () => {}),
        resume: vi.fn(async (ref) => ref),
        destroy: vi.fn(async () => {}),
      };
      const sessions = createSessionManager({
        provisioner,
        store: trackWrites(root, createFileConversationStore(root)),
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
      const thread = "thread-switch" as never;
      const conv = await sessions.start(thread, "opus");

      const running = sessions.promptByThread(thread, "slow turn", undefined);
      await vi.waitFor(() => expect(seen.map((s) => s.text)).toEqual([expect.stringContaining("slow turn")]));
      const queued = sessions.promptByThread(thread, "queued message", undefined);
      const switching = sessions.promptByThread(thread, "on the new model", "sonnet");
      await vi.waitFor(() => expect(sessions.get(conv.id)?.bridge?.queueState().queued).toBe(2));

      release();
      const results = await Promise.allSettled([running, queued, switching]);
      expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled", "fulfilled"]);

      expect(seen[0]).toMatchObject({ model: "opus", text: expect.stringContaining("slow turn") });
      const later = seen.slice(1);
      expect(later.every((s) => s.model === "sonnet")).toBe(true);
      const laterText = later.map((s) => s.text).join("\n");
      expect(laterText).toContain("queued message");
      expect(laterText).toContain("on the new model");
      // Each queued prompt runs once, not once per hand-off.
      expect(later.filter((s) => s.text.includes("queued message"))).toHaveLength(1);
      expect(later.filter((s) => s.text.includes("on the new model"))).toHaveLength(1);
      expect(laterText.indexOf("queued message")).toBeLessThan(laterText.indexOf("on the new model"));
    } finally {
      await removeRoot(root);
    }
  });
});
