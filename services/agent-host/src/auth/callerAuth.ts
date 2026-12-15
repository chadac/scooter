/** Authenticates the router and controller before identity headers are trusted. */

import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { Verifier, inClusterReviewer, parseAllowlist, type ReviewFunc } from "@scooter/svcauth";
import { decodeJwtClaims } from "./identity.js";

export const CALLER_TOKEN_HEADER = "x-scooter-caller-token";
export const CALLER_TOKEN_AUDIENCE = "scooter-agent-host-caller";

export type CallerAuthMode = "off" | "log" | "enforce";
export type CallerVerdict = "ok" | "missing" | "invalid" | "not-allowed" | "unavailable";

export interface CallerAuthConfig {
  mode: CallerAuthMode;
  /** Comma-separated SA usernames allowed to call agent-host. */
  serviceAccounts?: string;
  audience?: string;
  /** Injectable TokenReview for tests. */
  review?: ReviewFunc;
  now?: () => number;
  /** Called with every verdict, for metrics and logs. */
  onVerdict?: (verdict: CallerVerdict, req: IncomingMessage) => void;
}

export interface CallerAuth {
  readonly mode: CallerAuthMode;
  /** The caller's verdict; strips the token header either way. */
  check(req: IncomingMessage): Promise<CallerVerdict>;
}

/** Agent MCP routes; each verifies its own conversation token. */
const CONV_TOKEN_ROUTES = /^\/(mcp|broker-mcp|workspace-tools-mcp|workspace-mcp\/[^/]+)$/;

/** Skips the readiness probe and conversation-token routes. */
export function callerAuthExempt(method: string | undefined, pathname: string): boolean {
  return (method === "GET" && pathname === "/healthz") || CONV_TOKEN_ROUTES.test(pathname);
}

export function parseCallerAuthMode(raw: string | undefined): CallerAuthMode {
  const v = (raw ?? "").trim().toLowerCase();
  if (v === "" || v === "off") return "off";
  if (v === "log" || v === "enforce") return v;
  throw new Error(`CALLER_AUTH_MODE must be off, log or enforce, not ${JSON.stringify(raw)}`);
}

export function createCallerAuth(config: CallerAuthConfig): CallerAuth {
  const allowed = parseAllowlist(config.serviceAccounts);
  const now = config.now ?? Date.now;
  const review = config.review ?? inClusterReviewer(config.audience ?? CALLER_TOKEN_AUDIENCE);
  const verifier = new Verifier(review, now);
  // Accepted tokens until their exp, served only when TokenReview errors.
  const accepted = new Map<string, { username: string; exp: number }>();

  const verdictFor = async (token: string): Promise<CallerVerdict> => {
    const key = createHash("sha256").update(token).digest("hex");
    let username: string | undefined;
    try {
      const v = await verifier.verify(token);
      if (!v.ok || !v.username) {
        accepted.delete(key);
        return "invalid";
      }
      username = v.username;
    } catch {
      const stale = accepted.get(key);
      if (!stale || now() >= stale.exp) return "unavailable";
      username = stale.username;
    }
    if (!allowed.has(username)) return "not-allowed";
    rememberAccepted(accepted, key, username, token, now());
    return "ok";
  };

  return {
    mode: config.mode,
    async check(req) {
      const raw = req.headers[CALLER_TOKEN_HEADER];
      delete req.headers[CALLER_TOKEN_HEADER];
      if (config.mode === "off") return "ok";
      const token = (Array.isArray(raw) ? raw[0] : raw)?.trim();
      const verdict = token ? await verdictFor(token) : "missing";
      config.onVerdict?.(verdict, req);
      return verdict;
    },
  };
}

const ACCEPTED_MAX = 256;

function rememberAccepted(
  accepted: Map<string, { username: string; exp: number }>,
  key: string,
  username: string,
  token: string,
  now: number,
): void {
  const exp = decodeJwtClaims(token).exp;
  if (typeof exp !== "number") return;
  if (accepted.size >= ACCEPTED_MAX) {
    for (const [k, v] of accepted) if (now >= v.exp) accepted.delete(k);
    if (accepted.size >= ACCEPTED_MAX) accepted.clear();
  }
  accepted.set(key, { username, exp: exp * 1000 });
}

/** Builds the check from CALLER_AUTH_MODE and CALLER_SERVICE_ACCOUNTS. */
export function callerAuthFromEnv(onVerdict?: CallerAuthConfig["onVerdict"]): CallerAuth {
  const mode = parseCallerAuthMode(process.env.CALLER_AUTH_MODE);
  const serviceAccounts = process.env.CALLER_SERVICE_ACCOUNTS;
  if (mode !== "off" && parseAllowlist(serviceAccounts).size === 0) {
    throw new Error(`CALLER_AUTH_MODE=${mode} needs CALLER_SERVICE_ACCOUNTS`);
  }
  return createCallerAuth({
    mode,
    serviceAccounts,
    audience: process.env.CALLER_TOKEN_AUDIENCE || CALLER_TOKEN_AUDIENCE,
    onVerdict,
  });
}
