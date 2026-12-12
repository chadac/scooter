/** The user's onboarding tour, and opening their "Getting started" conversation. */

import { contribFetch, openInChat, startConversation } from "@/src/contrib/sdk";

export interface TourStep {
  id: string;
  title: string;
  why: string;
  optional: boolean;
  status: "todo" | "done" | "skipped";
}

export interface Tour {
  intro: string;
  steps: TourStep[];
  finished: boolean;
  conversation_id: string | null;
  dismissed: boolean;
  /** False until the user's first "Getting started" conversation. */
  started: boolean;
  /** Whether the user is an admin. */
  admin: boolean;
}

export const TITLE = "Getting started";
const START = "Start the tour.";

/** The signed-in user's tour; null when it can't be read. */
export async function loadTour(): Promise<Tour | null> {
  try {
    const res = await contribFetch("tour", "tour");
    return res.ok ? ((await res.json()) as Tour) : null;
  } catch {
    return null;
  }
}

export async function setDismissed(dismissed: boolean): Promise<boolean> {
  const res = await contribFetch("tour", "dismissed", { method: "PUT", json: { dismissed } });
  return res.ok;
}

/**
 * Open the user's "Getting started" conversation, creating it when `existing` is not one
 * of theirs. Resolves to its id, or null when it could not be created.
 */
export async function openGettingStarted(tour: Tour, existing: ReadonlySet<string>): Promise<string | null> {
  if (tour.conversation_id && existing.has(tour.conversation_id)) {
    openInChat(tour.conversation_id);
    return tour.conversation_id;
  }
  // The intro is drawn above the thread (Welcome.tsx), so the agent gets only the cue.
  const id = await startConversation(TITLE, START, { visibility: "private" });
  if (id === null) return null;
  await contribFetch("tour", "conversation", { method: "PUT", json: { conversation_id: id } });
  openInChat(id);
  return id;
}

/** How many required steps are done or skipped, of how many. */
export function progress(tour: Tour): { done: number; total: number } {
  const required = tour.steps.filter((s) => !s.optional);
  return { done: required.filter((s) => s.status !== "todo").length, total: required.length };
}
