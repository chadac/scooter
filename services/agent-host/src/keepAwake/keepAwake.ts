/** Keep-awake holds: the deployment's limits and each user's offered durations. */

import { eq, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { agent_host } from "@scooter/schema";

const { userUiSettings } = agent_host;

export interface KeepAwakeConfig {
  /** Durations in hours offered to users who picked none. */
  choices: number[];
  /** Longest hold in hours; 0 turns holds off. */
  maxHours: number;
}

/** A user may offer at most this many durations. */
const MAX_KEEP_AWAKE_CHOICES = 6;

export const DEFAULT_KEEP_AWAKE: KeepAwakeConfig = { choices: [6, 12, 24, 48], maxHours: 48 };

/** Reads KEEP_AWAKE_CHOICES ("6,12,24,48") and KEEP_AWAKE_MAX_HOURS. */
export function keepAwakeFromEnv(env: NodeJS.ProcessEnv = process.env): KeepAwakeConfig {
  const max = Number(env.KEEP_AWAKE_MAX_HOURS ?? DEFAULT_KEEP_AWAKE.maxHours);
  const maxHours = Number.isInteger(max) && max >= 0 ? max : DEFAULT_KEEP_AWAKE.maxHours;
  const raw = env.KEEP_AWAKE_CHOICES;
  if (raw === undefined) return { maxHours, choices: DEFAULT_KEEP_AWAKE.choices.filter((h) => h <= maxHours) };
  // Entries over the cap are dropped, as the option documents.
  const hours = raw.split(",").map((s) => Number(s.trim())).filter((h) => isHoldHours(h, maxHours));
  return { maxHours, choices: [...new Set(hours)].sort((a, b) => a - b) };
}

/** True for a whole number of hours from 1 to `maxHours`. */
export function isHoldHours(v: unknown, maxHours: number): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= maxHours;
}

/** Sorted, deduplicated durations, or an error message to show the user. */
export function normalizeChoices(v: unknown, maxHours: number): number[] | string {
  if (!Array.isArray(v) || v.length === 0) return "hours must be a non-empty list";
  if (!v.every((h) => isHoldHours(h, maxHours))) return `each duration must be a whole number of hours from 1 to ${maxHours}`;
  const hours = [...new Set(v as number[])].sort((a, b) => a - b);
  if (hours.length > MAX_KEEP_AWAKE_CHOICES) return `at most ${MAX_KEEP_AWAKE_CHOICES} durations`;
  return hours;
}

/** Each user's keep-awake durations; no row or null follows the deployment. */
export interface KeepAwakeChoiceStore {
  get(owner: string): Promise<number[] | undefined>;
  set(owner: string, hours: number[] | null): Promise<void>;
}

export function createPgKeepAwakeChoiceStore(db: NodePgDatabase, now: () => number = Date.now): KeepAwakeChoiceStore {
  return {
    async get(owner) {
      const [row] = await db
        .select({ hours: userUiSettings.keepAwakeHours })
        .from(userUiSettings)
        .where(eq(userUiSettings.owner, owner));
      return row?.hours ?? undefined;
    },
    async set(owner, hours) {
      // A new row needs a theme; "system" is the untouched default.
      await db
        .insert(userUiSettings)
        .values({ owner, themeId: null, themeMode: "system", keepAwakeHours: hours, updatedAt: now() })
        .onConflictDoUpdate({
          target: userUiSettings.owner,
          set: { keepAwakeHours: sql`excluded.keep_awake_hours`, updatedAt: sql`excluded.updated_at` },
        });
    },
  };
}

/** In-memory, for tests. */
export function createMemoryKeepAwakeChoiceStore(): KeepAwakeChoiceStore {
  const rows = new Map<string, number[]>();
  return {
    async get(owner) {
      const row = rows.get(owner);
      return row && [...row];
    },
    async set(owner, hours) {
      if (hours) rows.set(owner, [...hours]);
      else rows.delete(owner);
    },
  };
}
