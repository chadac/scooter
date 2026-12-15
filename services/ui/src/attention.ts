/** Needs attention's rows: waiting conversations with their approvals, and others' requests. */

import { useMemo } from "react";

import { useApprovalInbox, type InboxRequest } from "./approvalInbox.js";
import { needsAttention, serverKeyOf, useSessions, type Session } from "./sessions.js";

export interface AttentionEntry {
  key: string;
  /** Absent when the conversation isn't in the sidebar's list. */
  session?: Session;
  requests: InboxRequest[];
  /** When it started waiting, for longest-waiting-first order. */
  since: number;
}

export interface Attention {
  needsYou: InboxRequest[];
  yours: AttentionEntry[];
}

/** Joins the user's requests to their waiting conversations; `known` is every listed one. */
export function attention(waiting: readonly Session[], known: readonly Session[], requests: readonly InboxRequest[]): Attention {
  const entries = new Map<string, AttentionEntry>();
  for (const s of waiting) entries.set(serverKeyOf(s), { key: serverKeyOf(s), session: s, requests: [], since: s.awaitingInputAt ?? 0 });
  for (const r of requests) {
    if (!r.mine) continue;
    const key = r.conversation?.id ?? `${r.contrib}/${r.requestId}`;
    let entry = entries.get(key);
    if (!entry) {
      // Waiting on another approver isn't the user's to act on.
      if (!r.canDecide) continue;
      entry = { key, session: known.find((s) => serverKeyOf(s) === key), requests: [], since: r.createdAt };
      entries.set(key, entry);
    }
    entry.requests.push(r);
    entry.since = Math.min(entry.since, r.createdAt);
  }
  return {
    needsYou: requests.filter((r) => !r.mine).sort((a, b) => a.createdAt - b.createdAt),
    yours: [...entries.values()].sort((a, b) => a.since - b.since),
  };
}

/** The nav badge: entries and requests waiting on the user's answer. */
export function attentionCount(a: Attention): number {
  return a.yours.length + a.needsYou.filter((r) => r.canDecide).length;
}

/** Everything waiting on the user, from the sidebar's list and the approvals inbox. */
export function useAttention(): Attention {
  const state = useSessions();
  const { requests } = useApprovalInbox();
  return useMemo(() => attention(needsAttention(state), state.sessions, requests), [state, requests]);
}
