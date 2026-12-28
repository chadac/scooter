/**
 * An agent-host crash with a turn running and a prompt queued behind it: the queued prompt was
 * acknowledged, so the next process must run it. Real bridges over a real file store.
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

/** An agent that records each prompt's text; one containing "slow" never returns. */
function agent() {
  const seen: string[] = [];
  const client: AcpClient = {
    initialize: async () => ({ protocolVersion: 1 }),
    newSession: async () => ({ sessionId: "acp-1" }),
    prompt: async (p: PromptParams) => {
      const text = p.prompt.map((b) => (b.type === "text" ? b.text : "")).join("\n");
      seen.push(text);
      if (text.includes("slow")) await new Promise(() => {});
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
  let cb: ((sid: string, u: SessionUpdate) => void) | undefined;
  return { seen, client };
}

/** One agent-host process over the state in `root`. */
function host(root: string) {
  const { seen, client } = agent();
  const provisioner: WorkspaceProvisioner = {
    create: vi.fn(async (id: string) => ({ name: `conv-${id}`, namespace: "ns" })),
    suspend: vi.fn(async () => {}),
    resume: vi.fn(async (ref) => ref),
    destroy: vi.fn(async () => {}),
  };
  const store = trackWrites(root, createFileConversationStore(root));
  const sessions = createSessionManager({
    provisioner,
    store,
    // `pod` holds only the launch's workspace ref.
    bridgeFactory: ({ conversationId, workspaceReady, model: _m, pickedProvider: _p, owner: _o, ...pod }) =>
      createSessionBridge({
        conversationId,
        workspaceReady,
        config: { cwd: "/workspace", skillsDir: "/skills", agent: { command: "fake", args: [], env: {} }, ...pod },
        exec: createWorkspaceExecBackend(createFakeSandboxApi()),
        acpClient: client,
        firstActivityTimeoutMs: 0,
        livenessProbeMs: 0,
      }),
  });
  return { seen, store, sessions };
}

describe("a crash with prompts queued", () => {
  it("runs the acknowledged queued prompt in the next process, once", async () => {
    const root = mkdtempSync(join(tmpdir(), "crash-queue-"));
    try {
      const thread = "thread-crash" as never;
      const first = host(root);
      const conv = await first.sessions.start(thread);
      void first.sessions.promptByThread(thread, "slow turn", undefined).catch(() => {});
      await vi.waitFor(() => expect(first.seen.some((t) => t.includes("slow turn"))).toBe(true));
      // Resolves once the prompt is accepted, which is when the caller is told it was.
      await first.sessions.enqueueByThread(thread, "queued behind it");
      await first.store.flush?.(conv.id);

      // The process dies; a new one boots over the same state.
      const second = host(root);
      await second.sessions.hydrate();
      await second.sessions.resumeInterrupted({ retryBaseMs: 1 });

      await vi.waitFor(() => expect(second.seen.join("\n")).toContain("queued behind it"));
      expect(
        second.seen.filter((t) => t.includes("queued behind it")),
        "the queued prompt runs exactly once after the crash",
      ).toHaveLength(1);
      expect(
        second.seen.some((t) => t.includes("slow turn")),
        "the in-flight prompt is resumed with a nudge, not sent again",
      ).toBe(false);
    } finally {
      await removeRoot(root);
    }
  });

  it("leaves a queued notification turn to the bus, which redelivers it", async () => {
    const root = mkdtempSync(join(tmpdir(), "crash-queue-"));
    try {
      const thread = "thread-crash-note" as never;
      const first = host(root);
      const conv = await first.sessions.start(thread);
      void first.sessions.promptByThread(thread, "slow turn", undefined).catch(() => {});
      await vi.waitFor(() => expect(first.seen.some((t) => t.includes("slow turn"))).toBe(true));
      void first.sessions.prompt(conv.id, "notification turn", undefined, 0, undefined, undefined, undefined, "notification", [7]).catch(() => {});
      await first.sessions.enqueueByThread(thread, "queued behind it");
      await first.store.flush?.(conv.id);

      const second = host(root);
      await second.sessions.hydrate();
      await second.sessions.resumeInterrupted({ retryBaseMs: 1 });

      await vi.waitFor(() => expect(second.seen.join("\n")).toContain("queued behind it"));
      expect(second.seen.join("\n"), "the bus, not the saved queue, replays it").not.toContain("notification turn");
    } finally {
      await removeRoot(root);
    }
  });
});
