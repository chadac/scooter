/**
 * A user's own hooks on the shared Postgres, keyed by (owner, name).
 *
 * `listEnabled` feeds the hook runner, so a database error there runs the conversation
 * with the deployment's hooks only; `list` backs the settings page and throws, since an
 * empty page over intact rows reads as data loss. The table is declared in
 * lib/sql/agent_host/schema.sql; this store never creates it.
 */

import { and, asc, eq } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { agent_host } from "@scooter/schema";

import { formatError, logger } from "../log.js";
import { createPgPool } from "../db/pgPool.js";
import { HOOK_EVENTS, type HookDef, type HookEvent } from "./types.js";

const { userHooks } = agent_host;

const log = logger("userHookStore");

export interface UserHook {
  owner: string;
  name: string;
  /** The approved summary of what the hook does and why. */
  description: string;
  event: HookEvent;
  matcher: string;
  command: string;
  timeoutSec: number;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

/** What a create-or-replace accepts; `enabled` defaults to true. */
export interface UserHookInput {
  name: string;
  description: string;
  event: string;
  matcher?: string;
  command: string;
  timeoutSec?: number;
  enabled?: boolean;
}

export interface UserHookStore {
  /** Every hook the owner has, name-sorted. Throws on a query failure. */
  list(owner: string): Promise<UserHook[]>;
  /** The owner's enabled hooks, for the runner. Answers [] on a query failure. */
  listEnabled(owner: string): Promise<UserHook[]>;
  get(owner: string, name: string): Promise<UserHook | null>;
  /** Create, or replace the same-named hook, keeping its creation time. */
  put(owner: string, input: UserHookInput): Promise<UserHook>;
  patch(owner: string, name: string, patch: Partial<Omit<UserHookInput, "name">>): Promise<UserHook | null>;
  remove(owner: string, name: string): Promise<boolean>;
  close(): Promise<void>;
}

/** A rejected write, rendered as a 400 with this message. */
export class UserHookError extends Error {}

export const USER_HOOK_LIMITS = {
  hooks: 50,
  nameChars: 64,
  descriptionChars: 1_000,
  matcherChars: 500,
  commandChars: 32_000,
  timeoutSec: 600,
} as const;

const DEFAULT_TIMEOUT_SEC = 30;

/** The hook id the runner logs and the settings page shows. */
const NAME = /^[a-z0-9][a-z0-9._-]*$/;

type Normalized = Omit<UserHook, "owner" | "enabled" | "createdAt" | "updatedAt">;

/** The input made canonical, or the message a form or agent should see. */
export function validateUserHookInput(input: UserHookInput): Normalized | string {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name) return "name is required";
  if (name.length > USER_HOOK_LIMITS.nameChars) return `name is at most ${USER_HOOK_LIMITS.nameChars} characters`;
  if (!NAME.test(name)) return "name uses lowercase letters, digits, '.', '_' and '-', starting with a letter or digit";
  const description = typeof input.description === "string" ? input.description.trim() : "";
  if (!description) return "description is required: say what the hook does and why";
  if (description.length > USER_HOOK_LIMITS.descriptionChars) {
    return `description is at most ${USER_HOOK_LIMITS.descriptionChars} characters`;
  }
  if (!HOOK_EVENTS.includes(input.event as HookEvent)) return `event must be one of ${HOOK_EVENTS.join(", ")}`;
  const matcher = typeof input.matcher === "string" ? input.matcher.trim() : "";
  if (matcher.length > USER_HOOK_LIMITS.matcherChars) return `matcher is at most ${USER_HOOK_LIMITS.matcherChars} characters`;
  try {
    new RegExp(matcher);
  } catch {
    return "matcher is not a valid regular expression";
  }
  const command = typeof input.command === "string" ? input.command : "";
  if (!command.trim()) return "command is required";
  if (command.length > USER_HOOK_LIMITS.commandChars) return `command is at most ${USER_HOOK_LIMITS.commandChars} characters`;
  const timeoutSec = input.timeoutSec ?? DEFAULT_TIMEOUT_SEC;
  if (!Number.isInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > USER_HOOK_LIMITS.timeoutSec) {
    return `timeout is a whole number of seconds from 1 to ${USER_HOOK_LIMITS.timeoutSec}`;
  }
  return { name, description, event: input.event as HookEvent, matcher, command, timeoutSec };
}

/** The runner's view of a user hook: never required, always the user's to turn off. */
export function userHookDef(h: UserHook): HookDef {
  return {
    id: h.name,
    event: h.event,
    matcher: h.matcher,
    command: h.command,
    timeoutSec: h.timeoutSec,
    failClosed: false,
    userCanDisable: true,
    description: h.description,
    source: "user",
  };
}

type Row = typeof userHooks.$inferSelect;

const toHook = (r: Row): UserHook => ({
  owner: r.owner,
  name: r.name,
  description: r.description,
  event: r.event as HookEvent,
  matcher: r.matcher,
  command: r.command,
  timeoutSec: r.timeoutSec,
  enabled: r.enabled,
  // bigint comes back as a string from node-postgres.
  createdAt: Number(r.createdAt),
  updatedAt: Number(r.updatedAt),
});

/** The shared write rules, for the Postgres and in-memory stores alike. */
function writer(now: () => number) {
  const check = (input: UserHookInput): Normalized => {
    const v = validateUserHookInput(input);
    if (typeof v === "string") throw new UserHookError(v);
    return v;
  };
  return {
    put(owner: string, input: UserHookInput, existing: UserHook[]): UserHook {
      const next = check(input);
      const prior = existing.find((h) => h.name === next.name);
      if (!prior && existing.length >= USER_HOOK_LIMITS.hooks) {
        throw new UserHookError(`you can have at most ${USER_HOOK_LIMITS.hooks} hooks; remove one first`);
      }
      const ts = now();
      return { owner, ...next, enabled: input.enabled ?? true, createdAt: prior?.createdAt ?? ts, updatedAt: ts };
    },
    patch(prior: UserHook, patch: Partial<Omit<UserHookInput, "name">>): UserHook {
      const next = check({ ...prior, ...patch, name: prior.name });
      return { ...prior, ...next, enabled: patch.enabled ?? prior.enabled, updatedAt: now() };
    },
  };
}

export function createPgUserHookStore(config: { dsn?: string; db?: NodePgDatabase; now?: () => number }): UserHookStore {
  const ownPool = config.db ? undefined : createPgPool("userHookStore", { connectionString: config.dsn!, max: 2 });
  const db: NodePgDatabase = config.db ?? drizzle(ownPool!);
  const w = writer(config.now ?? (() => Date.now()));
  const owned = (owner: string) => db.select().from(userHooks).where(eq(userHooks.owner, owner)).orderBy(asc(userHooks.name));
  const one = (owner: string, name: string) => and(eq(userHooks.owner, owner), eq(userHooks.name, name));
  const store: UserHookStore = {
    async list(owner) {
      return (await owned(owner)).map(toHook);
    },
    async listEnabled(owner) {
      try {
        return (await owned(owner)).map(toHook).filter((h) => h.enabled);
      } catch (e) {
        log.error("listEnabled failed; running only the deployment's hooks", { owner, error: formatError(e) });
        return [];
      }
    },
    async get(owner, name) {
      const [row] = await db.select().from(userHooks).where(one(owner, name));
      return row ? toHook(row) : null;
    },
    async put(owner, input) {
      const row = w.put(owner, input, await store.list(owner));
      const { owner: _o, name: _n, createdAt: _c, ...set } = row;
      await db.insert(userHooks).values(row).onConflictDoUpdate({ target: [userHooks.owner, userHooks.name], set });
      return row;
    },
    async patch(owner, name, patch) {
      const prior = await store.get(owner, name);
      if (!prior) return null;
      const row = w.patch(prior, patch);
      const { owner: _o, name: _n, createdAt: _c, ...set } = row;
      await db.update(userHooks).set(set).where(one(owner, name));
      return row;
    },
    async remove(owner, name) {
      const res = await db.delete(userHooks).where(one(owner, name));
      return (res.rowCount ?? 0) > 0;
    },
    async close() {
      await ownPool?.end();
    },
  };
  return store;
}

/** In-memory, for tests and the fake stack. */
export function createMemoryUserHookStore(now: () => number = () => Date.now()): UserHookStore {
  const rows = new Map<string, Map<string, UserHook>>();
  const w = writer(now);
  const of = (owner: string) => {
    if (!rows.has(owner)) rows.set(owner, new Map());
    return rows.get(owner)!;
  };
  const sorted = (owner: string) => [...of(owner).values()].sort((a, b) => a.name.localeCompare(b.name));
  return {
    async list(owner) {
      return sorted(owner);
    },
    async listEnabled(owner) {
      return sorted(owner).filter((h) => h.enabled);
    },
    async get(owner, name) {
      return of(owner).get(name) ?? null;
    },
    async put(owner, input) {
      const row = w.put(owner, input, sorted(owner));
      of(owner).set(row.name, row);
      return row;
    },
    async patch(owner, name, patch) {
      const prior = of(owner).get(name);
      if (!prior) return null;
      const row = w.patch(prior, patch);
      of(owner).set(name, row);
      return row;
    },
    async remove(owner, name) {
      return of(owner).delete(name);
    },
    async close() {},
  };
}
