/**
 * A task summary for an approval request the broker raised without one (a blocked
 * `ask` capability), so the Needs attention page can say what the agent was doing to people
 * who cannot open the conversation. It summarizes the recent user and assistant turns
 * with the compaction summarizer, falls back to the conversation's title, and writes
 * the result back to the contrib's broker half. Tool turns never reach the summarizer,
 * so nothing a command printed can end up in front of an approver.
 */

import type { SummaryTurn } from "@scooter/claude-sdk-provider";

import type { AguiEvent } from "../bridge.js";
import { foldTurns } from "../agent/transcript.js";
import { splitByRuns } from "./eventWindow.js";

/** The broker keeps at most this many characters (scooter_broker_lib.approvals). */
export const APPROVAL_SUMMARY_MAX = 300;
/** Recent runs the summary is written from. */
export const APPROVAL_SUMMARY_RUNS = 3;

export const APPROVAL_SUMMARY_BRIEF = {
  system:
    "An AI coding agent needs a person's approval to continue. That person cannot read " +
    "the conversation, so write one or two plain sentences (under 250 characters) saying " +
    "what task the agent is working on and why it got here. Name the repo, service or " +
    "goal when the conversation does. Never include credentials, tokens, keys, passwords, " +
    "private URLs, or text pasted from command output. Output only the sentences.",
  instruction: "The recent conversation, oldest first:",
};

export interface ApprovalSummaryDeps {
  readEvents(conversationId: string): AsyncIterable<AguiEvent>;
  /** The summarizer; absent (no model credentials) goes straight to the title. */
  summarize?: (turns: SummaryTurn[]) => Promise<string>;
  /** The conversation's title, or undefined while it has only a placeholder. */
  title(conversationId: string): Promise<string | undefined>;
  /** Store the summary on the request; the broker keeps a summary the agent wrote. */
  post(contrib: string, requestId: string, summary: string): Promise<void>;
  warn(msg: string, fields: Record<string, unknown>): void;
}

/** Whitespace folded and cut to the broker's limit. */
export function clampSummary(text: string): string {
  const flat = text.split(/\s+/).filter(Boolean).join(" ");
  if (flat.length <= APPROVAL_SUMMARY_MAX) return flat;
  return flat.slice(0, APPROVAL_SUMMARY_MAX - 1).trimEnd() + "…";
}

/** The recent user and assistant turns, leaving out tool calls and platform events. */
export async function recentTurns(deps: Pick<ApprovalSummaryDeps, "readEvents">, conversationId: string): Promise<SummaryTurn[]> {
  const events: AguiEvent[] = [];
  for await (const e of deps.readEvents(conversationId)) events.push(e);
  const { recent } = splitByRuns(events, APPROVAL_SUMMARY_RUNS);
  return foldTurns(recent).flatMap((t) => (t.role === "user" || t.role === "assistant" ? [{ role: t.role, text: t.text }] : []));
}

/** Write and store a summary for one request; never throws, as the card is already up. */
export async function describeApproval(
  deps: ApprovalSummaryDeps,
  conversationId: string,
  contrib: string,
  requestId: string,
): Promise<string | undefined> {
  const fields = { conversation_id: conversationId, contrib, request_id: requestId };
  let summary = "";
  try {
    const turns = await recentTurns(deps, conversationId);
    if (deps.summarize && turns.length) summary = clampSummary(await deps.summarize(turns));
  } catch (err) {
    deps.warn("approval summary failed; using the title", { ...fields, error: (err as Error).message });
  }
  if (!summary) summary = clampSummary((await deps.title(conversationId).catch(() => undefined)) ?? "");
  if (!summary) return undefined;
  try {
    await deps.post(contrib, requestId, summary);
  } catch (err) {
    deps.warn("approval summary not stored", { ...fields, error: (err as Error).message });
    return undefined;
  }
  return summary;
}
