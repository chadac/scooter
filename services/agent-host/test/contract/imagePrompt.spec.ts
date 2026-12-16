/**
 * Images and files reach the agent. normalizeContent splits the /agui message
 * `content` into prompt text, images and files; the bridge resolves attached image
 * refs into ACP `image` blocks after the text and writes file attachments into
 * /workspace/uploads.
 */

import { describe, it, expect, vi } from "vitest";

import { normalizeContent } from "../../src/agui/server.js";
import { createSessionBridge } from "../../src/bridge.js";
import type { AcpClient, PromptParams, ContentBlock } from "../../src/acp/client.js";
import { createWorkspaceExecBackend } from "../../src/exec/workspaceExec.js";
import { createFakeSandboxApi } from "../fakes/fakeSandboxApi.js";

// --- normalizeContent (the /agui content split) ------------------------------

describe("normalizeContent", () => {
  it("a plain string is text-only (the unchanged path)", () => {
    expect(normalizeContent("hello")).toEqual({ text: "hello", images: [], files: [] });
  });

  it("undefined -> empty", () => {
    expect(normalizeContent(undefined)).toEqual({ text: "", images: [], files: [] });
  });

  it("splits text + image parts ({data, mimeType})", () => {
    const out = normalizeContent([
      { type: "text", text: "look at this" },
      { type: "image", data: "aGk=", mimeType: "image/png" },
    ]);
    expect(out.text).toBe("look at this");
    expect(out.images).toEqual([{ data: "aGk=", mimeType: "image/png" }]);
    expect(out.files).toEqual([]);
  });

  it("splits a file part ({name, data, mimeType}) into files", () => {
    const out = normalizeContent([
      { type: "text", text: "here is a report" },
      { type: "file", name: "report.pdf", data: "UERG", mimeType: "application/pdf" },
    ]);
    expect(out.text).toBe("here is a report");
    expect(out.images).toEqual([]);
    expect(out.files).toEqual([{ name: "report.pdf", data: "UERG", mimeType: "application/pdf" }]);
  });

  it("a file part missing name/data is ignored", () => {
    const out = normalizeContent([
      { type: "file", data: "UERG" } as never,
      { type: "file", name: "x.bin" } as never,
    ]);
    expect(out.files).toEqual([]);
  });

  it("defaults a file part's mimeType to application/octet-stream", () => {
    const out = normalizeContent([{ type: "file", name: "a.bin", data: "QQ==" }]);
    expect(out.files).toEqual([{ name: "a.bin", data: "QQ==", mimeType: "application/octet-stream" }]);
  });

  it("accepts an assistant-ui image data URL ({image})", () => {
    const out = normalizeContent([
      { type: "image", image: "data:image/jpeg;base64,QUJD" },
    ]);
    expect(out.images).toEqual([{ mimeType: "image/jpeg", data: "QUJD" }]);
  });

  it("joins multiple text parts and ignores unknown part types", () => {
    const out = normalizeContent([
      { type: "text", text: "a" },
      { type: "reasoning", text: "ignored" } as never,
      { type: "text", text: "b" },
    ]);
    expect(out.text).toBe("a\n\nb");
    expect(out.images).toEqual([]);
  });
});

// --- the bridge builds an ACP image block from an attached ref ---------------

/** A minimal AcpClient that captures the prompt blocks and drives a trivial run. */
function capturingAcp(): { client: AcpClient; lastPrompt: () => PromptParams | undefined } {
  let last: PromptParams | undefined;
  let updateCb: ((sid: string, u: unknown) => void) | undefined;
  const client: AcpClient = {
    initialize: async () => ({ protocolVersion: 1 }),
    newSession: async () => ({ sessionId: "acp-1" }),
    async prompt(params) {
      last = params;
      updateCb?.("acp-1", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
      return { stopReason: "end_turn" };
    },
    cancel: async () => {},
    killActiveTerminals: async () => {},
    onSessionUpdate: (cb) => { updateCb = cb as never; return () => {}; },
    onTerminalCreated: () => () => {},
    onPermissionRequest: () => {},
    isAlive: () => true,
    close: async () => {},
  };
  return { client, lastPrompt: () => last };
}

describe("bridge: image content blocks", () => {
  const cfg = {
    config: { cwd: "/workspace", skillsDir: "/skills", agent: { command: "fake", args: [], env: {} }, sandbox: { name: "s", namespace: "ns" } },
    exec: createWorkspaceExecBackend(createFakeSandboxApi()),
  };

  it("resolves an attached image ref -> a base64 ACP image block after the text", async () => {
    const { client, lastPrompt } = capturingAcp();
    const readAsset = vi.fn(async (assetId: string) =>
      assetId === "img1.png" ? { data: Buffer.from([1, 2, 3, 4]), mimeType: "image/png" } : null,
    );
    const bridge = createSessionBridge({ ...cfg, acpClient: client, readAsset });
    await bridge.start();
    await bridge.prompt({ threadId: "t1", text: "what is this?", images: [{ assetId: "img1.png", mimeType: "image/png" }] });

    const blocks = lastPrompt()!.prompt as ContentBlock[];
    expect(blocks[0]).toMatchObject({ type: "text", text: "what is this?" });
    const img = blocks.find((b) => b.type === "image") as { type: "image"; data: string; mimeType: string };
    expect(img).toBeTruthy();
    expect(img.mimeType).toBe("image/png");
    expect(Buffer.from(img.data, "base64").equals(Buffer.from([1, 2, 3, 4]))).toBe(true);
    expect(readAsset).toHaveBeenCalledWith("img1.png");
  });

  it("persists a MESSAGE_IMAGES ref event (assetId+url, NOT bytes) after the user message", async () => {
    const { client } = capturingAcp();
    const readAsset = vi.fn(async () => ({ data: Buffer.from([9]), mimeType: "image/png" }));
    const bridge = createSessionBridge({ ...cfg, acpClient: client, readAsset });
    const persisted: Array<Record<string, unknown>> = [];
    bridge.onPersist((e) => persisted.push(e as never));
    await bridge.start();
    await bridge.prompt({ threadId: "conv-9", text: "see", images: [{ assetId: "img1.png", mimeType: "image/png" }] });

    const ev = persisted.find((e) => e.type === "MESSAGE_IMAGES") as
      | { messageId: string; images: Array<{ assetId: string; url: string; mimeType: string }> }
      | undefined;
    expect(ev).toBeTruthy();
    expect(ev!.images[0]).toMatchObject({ assetId: "img1.png", mimeType: "image/png", url: "/conversations/conv-9/assets/img1.png" });
    // The ref carries no base64 bytes.
    expect(JSON.stringify(ev)).not.toContain("data");
    // It follows the user TEXT_MESSAGE_END with the same messageId.
    const endIdx = persisted.findIndex((e) => e.type === "TEXT_MESSAGE_END" && e.messageId === ev!.messageId);
    const imgIdx = persisted.indexOf(ev as never);
    expect(imgIdx).toBeGreaterThan(endIdx);
  });

  it("a text-only prompt persists NO MESSAGE_IMAGES event", async () => {
    const { client } = capturingAcp();
    const bridge = createSessionBridge({ ...cfg, acpClient: client, readAsset: vi.fn() });
    const persisted: Array<Record<string, unknown>> = [];
    bridge.onPersist((e) => persisted.push(e as never));
    await bridge.start();
    await bridge.prompt({ threadId: "t1", text: "no images" });
    expect(persisted.some((e) => e.type === "MESSAGE_IMAGES")).toBe(false);
  });

  it("a text-only prompt sends NO image block (unchanged path)", async () => {
    const { client, lastPrompt } = capturingAcp();
    const bridge = createSessionBridge({ ...cfg, acpClient: client, readAsset: vi.fn() });
    await bridge.start();
    await bridge.prompt({ threadId: "t1", text: "just text" });
    const blocks = lastPrompt()!.prompt as ContentBlock[];
    expect(blocks.some((b) => b.type === "image")).toBe(false);
  });

  it("skips an unreadable asset (best-effort) without failing the turn", async () => {
    const { client, lastPrompt } = capturingAcp();
    const bridge = createSessionBridge({ ...cfg, acpClient: client, readAsset: vi.fn(async () => null) });
    await bridge.start();
    await bridge.prompt({ threadId: "t1", text: "hi", images: [{ assetId: "gone.png", mimeType: "image/png" }] });
    const blocks = lastPrompt()!.prompt as ContentBlock[];
    expect(blocks.some((b) => b.type === "image")).toBe(false);
    expect(blocks[0]).toMatchObject({ type: "text" });
  });
});

// --- the bridge writes binary file attachments into /workspace/uploads ---------

describe("bridge: binary file attachments", () => {
  it("materializes a file part to /workspace/uploads/<name> (binary-safe, via writeBinaryFile)", async () => {
    const { client, lastPrompt } = capturingAcp();
    const api = createFakeSandboxApi();
    const bridge = createSessionBridge({
      config: { cwd: "/workspace", skillsDir: "/skills", agent: { command: "fake", args: [], env: {} }, sandbox: { name: "s", namespace: "ns" } },
      exec: createWorkspaceExecBackend(api),
      acpClient: client,
    });
    await bridge.start();
    await bridge.prompt({
      threadId: "t1",
      text: "look at the report",
      files: [{ name: "report.pdf", data: "UERG", mimeType: "application/pdf" }],
    });

    // The bytes went through the binary-safe path, streamed as base64 rather than passed as a shell arg.
    expect(api.uploadedBinary).toEqual([{ path: "/workspace/uploads/report.pdf", base64: "UERG" }]);

    expect(lastPrompt()).toBeTruthy();
    const blocks = lastPrompt()!.prompt as ContentBlock[];
    // Files go to disk, not ACP content.
    expect(blocks.some((b) => (b as { type: string }).type === "file")).toBe(false);
    // A note tells the agent where the file landed.
    const noteBlock = blocks.find(
      (b) => b.type === "text" && (b as { text: string }).text.includes("/workspace/uploads/report.pdf"),
    ) as { type: "text"; text: string } | undefined;
    expect(noteBlock).toBeTruthy();
    expect(noteBlock!.text).toContain("saved into your workspace");
  });

  it("writes an attached image to /workspace/uploads/<assetId> as well as sending it as a block", async () => {
    const { client, lastPrompt } = capturingAcp();
    const api = createFakeSandboxApi();
    const readAsset = vi.fn(async () => ({ data: Buffer.from("PNGBYTES"), mimeType: "image/png" }));
    const bridge = createSessionBridge({
      config: { cwd: "/workspace", skillsDir: "/skills", agent: { command: "fake", args: [], env: {} }, sandbox: { name: "s", namespace: "ns" } },
      exec: createWorkspaceExecBackend(api),
      acpClient: client,
      readAsset,
    });
    await bridge.start();
    await bridge.prompt({ threadId: "t1", text: "read this barcode", images: [{ assetId: "abc123.png", mimeType: "image/png" }] });

    const b64 = Buffer.from("PNGBYTES").toString("base64");
    expect(api.uploadedBinary).toEqual([{ path: "/workspace/uploads/abc123.png", base64: b64 }]);
    const blocks = lastPrompt()!.prompt as ContentBlock[];
    expect(blocks.some((b) => b.type === "image")).toBe(true);
    expect(blocks.some((b) => b.type === "text" && (b as { text: string }).text.includes("/workspace/uploads/abc123.png"))).toBe(true);
  });

  it("a failed write still completes the turn and tells the agent on its next prompt", async () => {
    const { client, lastPrompt } = capturingAcp();
    const api = createFakeSandboxApi();
    api.failUploadBinary(new Error("disk full"));
    const bridge = createSessionBridge({
      config: { cwd: "/workspace", skillsDir: "/skills", agent: { command: "fake", args: [], env: {} }, sandbox: { name: "s", namespace: "ns" } },
      exec: createWorkspaceExecBackend(api),
      acpClient: client,
    });
    await bridge.start();
    await bridge.prompt({
      threadId: "t1",
      text: "hi",
      files: [{ name: "x.bin", data: "QQ==", mimeType: "application/octet-stream" }],
    });
    expect(lastPrompt()).toBeTruthy();
    await bridge.prompt({ threadId: "t1", text: "again" });
    const blocks = lastPrompt()!.prompt as ContentBlock[];
    expect(blocks.some((b) => b.type === "text" && (b as { text: string }).text.includes("could not be written"))).toBe(true);
  });

  it("a prompt with no files writes nothing (unchanged path)", async () => {
    const { client } = capturingAcp();
    const api = createFakeSandboxApi();
    const bridge = createSessionBridge({
      config: { cwd: "/workspace", skillsDir: "/skills", agent: { command: "fake", args: [], env: {} }, sandbox: { name: "s", namespace: "ns" } },
      exec: createWorkspaceExecBackend(api),
      acpClient: client,
    });
    await bridge.start();
    await bridge.prompt({ threadId: "t1", text: "just text" });
    expect(api.uploadedBinary.length).toBe(0);
  });

  it("sanitizes a traversal filename to a safe basename under /workspace/uploads", async () => {
    const { client } = capturingAcp();
    const api = createFakeSandboxApi();
    const bridge = createSessionBridge({
      config: { cwd: "/workspace", skillsDir: "/skills", agent: { command: "fake", args: [], env: {} }, sandbox: { name: "s", namespace: "ns" } },
      exec: createWorkspaceExecBackend(api),
      acpClient: client,
    });
    await bridge.start();
    await bridge.prompt({
      threadId: "t1",
      text: "hi",
      files: [{ name: "../../etc/passwd", data: "QQ==", mimeType: "application/octet-stream" }],
    });
    expect(api.uploadedBinary).toEqual([{ path: "/workspace/uploads/passwd", base64: "QQ==" }]);
  });
});
