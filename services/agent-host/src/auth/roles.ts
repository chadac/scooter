/** User roles: `scooter.roles` from Nix plus members admins add in the DB. */

import { and, asc, eq } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { agent_host } from "@scooter/schema";

import { createPgPool } from "../db/pgPool.js";
import { formatError, logger } from "../log.js";

const { roleMembers } = agent_host;
const log = logger("roles");

export const ADMIN_ROLE = "admin";
/** How long DB-added members are trusted before the next read. */
export const ROLE_CACHE_MS = 30_000;

export interface RoleDef {
  description: string;
  /** Locked members from Nix. */
  members: string[];
}

/** A member an admin added. */
export interface RoleMemberRow {
  role: string;
  member: string;
  addedBy: string;
  addedAt: number;
}

export interface RoleMemberStore {
  list(): Promise<RoleMemberRow[]>;
  /** False when the row already existed. */
  add(row: RoleMemberRow): Promise<boolean>;
  /** False when there was no such row. */
  remove(role: string, member: string): Promise<boolean>;
  close(): Promise<void>;
}

/** Emails compare case-insensitively; `user:` and `role:` entries are exact. */
export function normalizeMember(member: string): string {
  const m = member.trim();
  return m.startsWith("user:") || m.startsWith("role:") ? m : m.toLowerCase();
}

/** What an admin may add: an email or `user:<id>`, never another role. */
export function isAddableMember(member: string): boolean {
  const m = member.trim();
  if (m.startsWith("user:")) return m.length > "user:".length && !/\s/.test(m);
  return /^[^\s@:]+@[^\s@]+$/.test(m);
}

/** SCOOTER_ROLES as role definitions; `admin` always exists. Bad JSON leaves only an empty `admin`. */
export function parseRoles(json: string | undefined): Map<string, RoleDef> {
  const out = new Map<string, RoleDef>();
  let raw: Record<string, { description?: unknown; members?: unknown }> = {};
  try {
    raw = JSON.parse(json || "{}") ?? {};
  } catch (err) {
    log.error("SCOOTER_ROLES is not valid JSON; only an empty admin role exists", { error: formatError(err) });
  }
  for (const [name, r] of Object.entries(raw)) {
    const members = Array.isArray(r?.members) ? r.members.filter((m): m is string => typeof m === "string") : [];
    out.set(name, { description: typeof r?.description === "string" ? r.description : "", members: members.map(normalizeMember) });
  }
  if (!out.has(ADMIN_ROLE)) out.set(ADMIN_ROLE, { description: "", members: [] });
  return out;
}

/** The member strings a user matches: their email, and `user:<id>`. */
function keysOf(user: { id?: string; email?: string }): Set<string> {
  const keys = new Set<string>();
  if (user.id) keys.add(`user:${user.id}`);
  if (user.email) keys.add(user.email.trim().toLowerCase());
  return keys;
}

/** One role as the Roles settings tab shows it. */
export interface RoleView {
  name: string;
  description: string;
  /** From Nix; can't be removed. */
  locked: string[];
  /** Added in the Roles settings tab. */
  added: { member: string; addedBy: string; addedAt: number }[];
}

export class RoleDirectory {
  private extra: RoleMemberRow[] = [];
  private loadedAt: number | undefined;
  private expanded: Map<string, Set<string>>;

  constructor(
    private readonly declared: Map<string, RoleDef>,
    private readonly store?: RoleMemberStore,
    private readonly now: () => number = () => Date.now(),
    private readonly cacheMs: number = ROLE_CACHE_MS,
  ) {
    this.expanded = this.expand();
  }

  has(role: string): boolean {
    return this.declared.has(role);
  }

  /** Re-read the DB additions when stale; on error keep what was loaded. */
  async refresh(force = false): Promise<void> {
    if (!this.store) return;
    const t = this.now();
    if (!force && this.loadedAt !== undefined && t - this.loadedAt < this.cacheMs) return;
    try {
      // Rows for roles Nix no longer declares are stale.
      this.extra = (await this.store.list()).filter((r) => this.declared.has(r.role));
      this.expanded = this.expand();
    } catch (err) {
      log.warn("reading role_members failed; using the members already loaded", { error: formatError(err) });
    }
    this.loadedAt = t;
  }

  private expand(): Map<string, Set<string>> {
    const direct = new Map<string, string[]>();
    for (const [name, d] of this.declared) direct.set(name, [...d.members]);
    for (const r of this.extra) direct.get(r.role)?.push(normalizeMember(r.member));
    const out = new Map<string, Set<string>>();
    const walk = (role: string, seen: Set<string>): Set<string> => {
      const done = out.get(role);
      if (done) return done;
      const members = new Set<string>();
      if (seen.has(role)) return members;
      for (const m of direct.get(role) ?? []) {
        if (m.startsWith("role:")) for (const x of walk(m.slice(5), new Set([...seen, role]))) members.add(x);
        else members.add(m);
      }
      return members;
    };
    for (const name of this.declared.keys()) out.set(name, walk(name, new Set()));
    return out;
  }

  /** Every role a user is in. */
  async rolesOf(user: { id?: string; email?: string; anonymous?: boolean }): Promise<string[]> {
    if (user.anonymous) return [];
    await this.refresh();
    const keys = keysOf(user);
    return [...this.expanded].filter(([, ms]) => [...keys].some((k) => ms.has(k))).map(([name]) => name).sort();
  }

  async isIn(user: { id?: string; email?: string; anonymous?: boolean }, role: string): Promise<boolean> {
    return (await this.rolesOf(user)).includes(role);
  }

  /** Every declared role with its locked and added members, plus stale DB rows. */
  async list(): Promise<{ roles: RoleView[]; stale: RoleMemberRow[] }> {
    const rows = this.store ? await this.store.list() : [];
    this.extra = rows.filter((r) => this.declared.has(r.role));
    this.expanded = this.expand();
    this.loadedAt = this.now();
    const roles = [...this.declared].sort(([a], [b]) => a.localeCompare(b)).map(([name, d]) => ({
      name,
      description: d.description,
      locked: [...d.members],
      added: this.extra
        .filter((r) => r.role === name)
        .map(({ member, addedBy, addedAt }) => ({ member, addedBy, addedAt })),
    }));
    return { roles, stale: rows.filter((r) => !this.declared.has(r.role)) };
  }

  /** Whether `member` is one of `role`'s locked Nix members. */
  isLocked(role: string, member: string): boolean {
    return this.declared.get(role)?.members.includes(normalizeMember(member)) ?? false;
  }
}

export function createPgRoleMemberStore(config: { dsn?: string; db?: NodePgDatabase }): RoleMemberStore {
  const ownPool = config.db ? undefined : createPgPool("roleMembers", { connectionString: config.dsn!, max: 2 });
  const db: NodePgDatabase = config.db ?? drizzle(ownPool!);
  return {
    async list() {
      return db
        .select({ role: roleMembers.role, member: roleMembers.member, addedBy: roleMembers.addedBy, addedAt: roleMembers.addedAt })
        .from(roleMembers)
        .orderBy(asc(roleMembers.role), asc(roleMembers.member));
    },
    async add(row) {
      const res = await db.insert(roleMembers).values(row).onConflictDoNothing().returning({ role: roleMembers.role });
      return res.length > 0;
    },
    async remove(role, member) {
      const res = await db
        .delete(roleMembers)
        .where(and(eq(roleMembers.role, role), eq(roleMembers.member, member)))
        .returning({ role: roleMembers.role });
      return res.length > 0;
    },
    async close() {
      await ownPool?.end();
    },
  };
}

/** In-memory, for tests and a deployment without a database. */
export function createMemoryRoleMemberStore(rows: RoleMemberRow[] = []): RoleMemberStore {
  const data = [...rows];
  const idx = (role: string, member: string) => data.findIndex((r) => r.role === role && r.member === member);
  return {
    async list() {
      return data.map((r) => ({ ...r }));
    },
    async add(row) {
      if (idx(row.role, row.member) >= 0) return false;
      data.push({ ...row });
      return true;
    },
    async remove(role, member) {
      const i = idx(role, member);
      if (i < 0) return false;
      data.splice(i, 1);
      return true;
    },
    async close() {},
  };
}
