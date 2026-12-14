/**
 * The Approvals page's data: every pending request the signed-in user owns or may
 * decide, across conversations (GET /approval-inbox). One store feeds both the page
 * and the count badge, polling while the tab is visible.
 */

import { useSyncExternalStore } from "react";

export interface InboxOption {
  optionId: string;
  name: string;
  kind: string;
}

export interface InboxRequest {
  contrib: string;
  requestId: string;
  message: string;
  kind?: string;
  data?: Record<string, unknown>;
  options?: InboxOption[];
  owner: string;
  ownerName?: string;
  ownerEmail?: string;
  createdAt: number;
  expiresAt: number | null;
  summary: string | null;
  mine: boolean;
  canDecide: boolean;
  conversation?: { id: string; title: string; visibility: "shared" | "private"; origin?: string };
}

export interface InboxState {
  requests: InboxRequest[];
  /** Contribs whose requests could not be read. */
  unavailable: string[];
  loaded: boolean;
  error: string | null;
}

export const DEFAULT_OPTIONS: InboxOption[] = [
  { optionId: "approve", name: "Approve", kind: "allow_once" },
  { optionId: "deny", name: "Deny", kind: "reject_once" },
];

const POLL_MS = 60_000;

const BASE_URL = (import.meta.env.VITE_AGENT_HOST_URL ?? "").replace(/\/$/, "");

async function loadApprovalInbox(): Promise<Omit<InboxState, "loaded">> {
  try {
    const res = await fetch(`${BASE_URL}/approval-inbox`);
    // Anonymous users have no approvals; that isn't an error.
    if (res.status === 403) return { requests: [], unavailable: [], error: null };
    if (!res.ok) return { requests: [], unavailable: [], error: `could not load approvals (${res.status})` };
    const body = (await res.json()) as { requests?: InboxRequest[]; unavailable?: string[] };
    return { requests: body.requests ?? [], unavailable: body.unavailable ?? [], error: null };
  } catch (e) {
    return { requests: [], unavailable: [], error: (e as Error).message };
  }
}

/** Answer one request; null on success, else why it failed. */
export async function answerInboxRequest(
  req: Pick<InboxRequest, "contrib" | "requestId">,
  optionId: string,
): Promise<string | null> {
  try {
    const res = await fetch(
      `${BASE_URL}/approval-inbox/${encodeURIComponent(req.contrib)}/${encodeURIComponent(req.requestId)}`,
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ optionId }) },
    );
    if (res.ok) return null;
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    return body.error ?? `request failed (${res.status})`;
  } catch (e) {
    return (e as Error).message;
  }
}

/** The two groups the page shows: others' requests you decide, and your own conversations'. */
export function groupInbox(requests: readonly InboxRequest[]): { needsYou: InboxRequest[]; yours: InboxRequest[] } {
  return { needsYou: requests.filter((r) => !r.mine), yours: requests.filter((r) => r.mine) };
}

/** What the badge counts: requests waiting on the user's answer. */
export function badgeCount(requests: readonly InboxRequest[]): number {
  return requests.filter((r) => r.canDecide).length;
}

let state: InboxState = { requests: [], unavailable: [], loaded: false, error: null };
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | undefined;
let inflight: Promise<void> | undefined;

function set(next: InboxState) {
  state = next;
  listeners.forEach((l) => l());
}

export const approvalInbox = {
  refresh(): Promise<void> {
    inflight ??= loadApprovalInbox()
      .then((r) => set({ ...r, loaded: true }))
      .finally(() => {
        inflight = undefined;
      });
    return inflight;
  },
  /** Drop an answered request at once, before the next refresh confirms it. */
  remove(requestId: string) {
    set({ ...state, requests: state.requests.filter((r) => r.requestId !== requestId) });
  },
  get(): InboxState {
    return state;
  },
  subscribe(l: () => void): () => void {
    listeners.add(l);
    if (listeners.size === 1) start();
    return () => {
      listeners.delete(l);
      if (listeners.size === 0) stop();
    };
  },
};

const onVisible = () => {
  if (globalThis.document?.visibilityState !== "hidden") void approvalInbox.refresh();
};

function start() {
  void approvalInbox.refresh();
  timer = setInterval(onVisible, POLL_MS);
  globalThis.document?.addEventListener("visibilitychange", onVisible);
}

function stop() {
  clearInterval(timer);
  globalThis.document?.removeEventListener("visibilitychange", onVisible);
}

export function useApprovalInbox(): InboxState {
  return useSyncExternalStore(approvalInbox.subscribe, approvalInbox.get, approvalInbox.get);
}
