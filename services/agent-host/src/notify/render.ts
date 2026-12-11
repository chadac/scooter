/** How notifications read to the agent when delivered as a turn or a tool result. */

import type { Notification } from "./types.js";

/** One notification as markdown. */
export function renderOne(n: Notification): string {
  return `**${n.title}**\n\n${n.body}`.trim();
}

/** A batch: one shown as-is, several as a list grouped by subscription. */
export function renderBatch(notes: Notification[]): string {
  if (notes.length === 1) return renderOne(notes[0]);
  const groups = new Map<string, Notification[]>();
  for (const n of notes) {
    const key = n.subscriptionId ?? n.topic;
    groups.set(key, [...(groups.get(key) ?? []), n]);
  }
  const parts = [`${notes.length} notifications arrived:`];
  for (const [key, list] of groups) {
    parts.push(`\n### ${key} (${list[0].topic})`);
    for (const n of list) parts.push(`- ${renderOne(n).replace(/\n/g, "\n  ")}`);
  }
  return parts.join("\n");
}

/** The message source a batch is shown under; one producer keeps its own icon. */
export function batchSource(notes: Notification[]): string {
  const sources = new Set(notes.map((n) => n.source));
  return sources.size === 1 ? [...sources][0] : "notification";
}
