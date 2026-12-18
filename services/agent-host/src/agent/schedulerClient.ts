/**
 * HTTP SchedulerClient to the scheduler service's REST API. Every call carries the
 * owner as `x-auth-user` so the scheduler scopes the task to that user, plus the
 * caller's proof as Bearer: the relay key, else the projected ServiceAccount token
 * the scheduler verifies with a TokenReview.
 */

import { readFileSync } from "node:fs";
import type { SchedulerClient, ScheduledTask, TaskRun, Owner } from "./schedulerTools.js";

export interface HttpSchedulerClientDeps {
  baseUrl: string;
  relayKey?: string;
  /** Projected SA token (audience agent-scheduler); sent when no relay key is set. */
  tokenPath?: string;
  fetchImpl?: typeof fetch;
}

/** The Bearer value for one call, or undefined for an unauthenticated (local) scheduler. */
function bearer(deps: HttpSchedulerClientDeps): string | undefined {
  if (deps.relayKey) return deps.relayKey;
  if (!deps.tokenPath) return undefined;
  try {
    // Re-read each call: the kubelet rotates the projected token.
    return readFileSync(deps.tokenPath, "utf8").trim() || undefined;
  } catch (e) {
    // Missing token is dev; unreadable must not downgrade.
    if ((e as { code?: string })?.code === "ENOENT") return undefined;
    throw new Error(`failed to read the scheduler token at ${deps.tokenPath}: ${(e as Error)?.message ?? e}`, { cause: e });
  }
}

export function createHttpSchedulerClient(deps: HttpSchedulerClientDeps): SchedulerClient {
  const doFetch = deps.fetchImpl ?? fetch;
  const base = deps.baseUrl.replace(/\/$/, "");

  // A null owner sends an empty x-auth-user so the scheduler scopes to unowned tasks.
  const headers = (owner: Owner): Record<string, string> => {
    const h: Record<string, string> = { "content-type": "application/json", "x-auth-user": owner ?? "" };
    const token = bearer(deps);
    if (token) h.authorization = `Bearer ${token}`;
    return h;
  };

  const req = async (owner: Owner, method: string, path: string, body?: unknown): Promise<Response> =>
    doFetch(`${base}${path}`, { method, headers: headers(owner), body: body === undefined ? undefined : JSON.stringify(body) });

  return {
    async create(owner, body) {
      const r = await req(owner, "POST", "/tasks", body);
      if (!r.ok) throw new Error(`scheduler create ${r.status}: ${await r.text().catch(() => "")}`);
      return (await r.json()) as ScheduledTask;
    },
    async list(owner) {
      const r = await req(owner, "GET", "/tasks");
      if (!r.ok) throw new Error(`scheduler list ${r.status}`);
      return (await r.json()) as ScheduledTask[];
    },
    async get(owner, id) {
      const r = await req(owner, "GET", `/tasks/${encodeURIComponent(id)}`);
      if (r.status === 404) return null;
      if (!r.ok) throw new Error(`scheduler get ${r.status}`);
      return (await r.json()) as ScheduledTask;
    },
    async patch(owner, id, patch) {
      const r = await req(owner, "PATCH", `/tasks/${encodeURIComponent(id)}`, patch);
      if (r.status === 404) return null;
      if (!r.ok) throw new Error(`scheduler patch ${r.status}: ${await r.text().catch(() => "")}`);
      return (await r.json()) as ScheduledTask;
    },
    async del(owner, id) {
      const r = await req(owner, "DELETE", `/tasks/${encodeURIComponent(id)}`);
      if (r.status === 404) return false;
      if (!r.ok) throw new Error(`scheduler delete ${r.status}`);
      return true;
    },
    async runs(owner, id) {
      const r = await req(owner, "GET", `/tasks/${encodeURIComponent(id)}/runs`);
      if (!r.ok) throw new Error(`scheduler runs ${r.status}`);
      return (await r.json()) as TaskRun[];
    },
  };
}
