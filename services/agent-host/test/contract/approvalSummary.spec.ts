/**
 * Summaries for approval requests raised without one: recent turns only, no tool output,
 * clamped to the broker's limit, and the title when summarizing fails.
 */

import { describe, it, expect, vi } from "vitest";

import { APPROVAL_SUMMARY_MAX, clampSummary, describeApproval, type ApprovalSummaryDeps } from "../../src/session/approvalSummary.js";
import type { AguiEvent } from "../../src/bridge.js";

function run(i: number, user: string, assistant: string, extra: AguiEvent[] = []): AguiEvent[] {
  const t = i * 1000;
  return [
    { type: "RUN_STARTED", threadId: "c1", runId: `r${i}`, ts: t },
    { type: "TEXT_MESSAGE_START", messageId: `u${i}`, role: "user", ts: t + 1 },
    { type: "TEXT_MESSAGE_CONTENT", messageId: `u${i}`, delta: user, ts: t + 2 },
    { type: "TEXT_MESSAGE_END", messageId: `u${i}`, ts: t + 3 },
    ...extra,
    { type: "TEXT_MESSAGE_START", messageId: `a${i}`, role: "assistant", ts: t + 10 },
    { type: "TEXT_MESSAGE_CONTENT", messageId: `a${i}`, delta: assistant, ts: t + 11 },
    { type: "TEXT_MESSAGE_END", messageId: `a${i}`, ts: t + 12 },
    { type: "RUN_FINISHED", threadId: "c1", runId: `r${i}`, ts: t + 20 },
  ] as AguiEvent[];
}

const secretTool: AguiEvent[] = [
  { type: "TOOL_CALL_START", toolCallId: "t1", toolCallName: "bash", ts: 5 },
  { type: "TOOL_CALL_ARGS", toolCallId: "t1", delta: '{"command":"cat .env"}', ts: 6 },
  { type: "TOOL_CALL_END", toolCallId: "t1", ts: 7 },
  { type: "TOOL_CALL_RESULT", toolCallId: "t1", messageId: "m", content: "AWS_SECRET=hunter2", ts: 8 },
] as AguiEvent[];

function deps(events: AguiEvent[], over: Partial<ApprovalSummaryDeps> = {}) {
  const posted: Array<[string, string, string]> = [];
  const d: ApprovalSummaryDeps = {
    async *readEvents() {
      yield* events;
    },
    summarize: vi.fn(async () => "Deploying the docs site for the scooter repo."),
    title: async () => "Docs deploy",
    post: async (c, id, s) => {
      posted.push([c, id, s]);
    },
    warn: vi.fn(),
    ...over,
  };
  return { d, posted };
}

describe("describeApproval", () => {
  it("summarizes the last runs' user and assistant turns, without tool output", async () => {
    const events = [1, 2, 3, 4, 5].flatMap((i) => run(i, `ask ${i}`, `did ${i}`, i === 5 ? secretTool : []));
    const { d, posted } = deps(events);
    expect(await describeApproval(d, "c1", "permissions", "req1")).toBe("Deploying the docs site for the scooter repo.");
    const turns = (d.summarize as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(turns.map((t: { text: string }) => t.text)).toEqual(["ask 3", "did 3", "ask 4", "did 4", "ask 5", "did 5"]);
    expect(JSON.stringify(turns)).not.toContain("hunter2");
    expect(posted).toEqual([["permissions", "req1", "Deploying the docs site for the scooter repo."]]);
  });

  it("falls back to the title when the summarizer fails", async () => {
    const { d, posted } = deps(run(1, "hi", "ok"), { summarize: async () => Promise.reject(new Error("429")) });
    expect(await describeApproval(d, "c1", "permissions", "req1")).toBe("Docs deploy");
    expect(d.warn).toHaveBeenCalled();
    expect(posted[0][2]).toBe("Docs deploy");
  });

  it("uses the title without credentials, and stores nothing without either", async () => {
    const { d } = deps(run(1, "hi", "ok"), { summarize: undefined });
    expect(await describeApproval(d, "c1", "p", "r")).toBe("Docs deploy");
    const none = deps(run(1, "hi", "ok"), { summarize: undefined, title: async () => undefined });
    expect(await describeApproval(none.d, "c1", "p", "r")).toBeUndefined();
    expect(none.posted).toEqual([]);
  });

  it("never throws when the broker refuses", async () => {
    const { d } = deps(run(1, "hi", "ok"), { post: async () => Promise.reject(new Error("404")) });
    expect(await describeApproval(d, "c1", "p", "r")).toBeUndefined();
    expect(d.warn).toHaveBeenCalledWith("approval summary not stored", expect.anything());
  });
});

describe("clampSummary", () => {
  it("folds whitespace and cuts to the broker's limit", () => {
    expect(clampSummary("  a\n\n b  ")).toBe("a b");
    const long = clampSummary("word ".repeat(200));
    expect(long.length).toBe(APPROVAL_SUMMARY_MAX);
    expect(long.endsWith("…")).toBe(true);
  });
});
