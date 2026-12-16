import { describe, it, expect } from "vitest";
import { MessageTagRouter } from "../../src/agent/messageTags.js";
import type { SessionUpdate } from "../../src/acp/client.js";

const text = (t: string): SessionUpdate => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: t } });
const thought = (t: string): SessionUpdate => ({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: t } });

/** Push every update, flush, and merge adjacent chunks of one kind. */
function run(updates: SessionUpdate[]): [string, string][] {
  const r = new MessageTagRouter();
  const out = [...updates.flatMap((u) => r.push(u)), ...r.flush()];
  const merged: [string, string][] = [];
  for (const u of out) {
    const t = (u as { content?: { text?: string } }).content?.text ?? "";
    const last = merged[merged.length - 1];
    if (last && last[0] === u.sessionUpdate) last[1] += t;
    else merged.push([u.sessionUpdate, t]);
  }
  return merged;
}

describe("MessageTagRouter", () => {
  it("passes untagged text and thinking through unchanged", () => {
    expect(run([thought("plan"), text("hi")])).toEqual([
      ["agent_thought_chunk", "plan"],
      ["agent_message_chunk", "hi"],
    ]);
  });

  it("strips the tags from a text reply", () => {
    expect(run([text("<message>Hello!</message>")])).toEqual([["agent_message_chunk", "Hello!"]]);
  });

  it("lifts a <message> written inside thinking out as text", () => {
    expect(run([thought("checking. <message>Now open Settings.</message> then")])).toEqual([
      ["agent_thought_chunk", "checking. "],
      ["agent_message_chunk", "Now open Settings."],
      ["agent_thought_chunk", " then"],
    ]);
  });

  it("handles tags split across deltas", () => {
    expect(run([thought("a <mes"), thought("sage>hi</mess"), thought("age> b")])).toEqual([
      ["agent_thought_chunk", "a "],
      ["agent_message_chunk", "hi"],
      ["agent_thought_chunk", " b"],
    ]);
  });

  it("releases a held partial tag that never completes", () => {
    expect(run([thought("x <mes")])).toEqual([["agent_thought_chunk", "x <mes"]]);
    expect(run([thought("<mes"), thought("s up")])).toEqual([["agent_thought_chunk", "<mess up"]]);
  });

  it("closes a tag left open when its block ends", () => {
    expect(run([thought("<message>hi"), { sessionUpdate: "tool_call", toolCallId: "t", title: "bash" }, thought("after")])).toEqual([
      ["agent_message_chunk", "hi"],
      ["tool_call", ""],
      ["agent_thought_chunk", "after"],
    ]);
  });

  it("leaves image chunks alone", () => {
    const img: SessionUpdate = { sessionUpdate: "agent_message_chunk", content: { type: "image", data: "x", mimeType: "image/png" } };
    const r = new MessageTagRouter();
    expect(r.push(img)).toEqual([img]);
  });
});
