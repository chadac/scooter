/**
 * Per-conversation service origins: with a workspace domain configured, a conversation's web
 * services live at `<scheme>://<label>.<domain>/<service>/`, where <label> is the first 8
 * characters of the conversation id. Without one they stay at `/c/<id>/<service>/` on the
 * main host. The conversation-router resolves the label back to the conversation
 * (services/conversation-router/workspacehost.go).
 *
 * Two conversations sharing a prefix are refused by the router (409), not resolved; storing
 * a unique label per conversation is a follow-up.
 */

export const WORKSPACE_LABEL_LENGTH = 8;

export interface WorkspaceOrigins {
  /** The parent domain, e.g. "scooter.example.com". */
  domain: string;
  /** "https" or "http", taken from PUBLIC_URL. */
  scheme: string;
}

/** WORKSPACE_DOMAIN plus PUBLIC_URL's scheme, or undefined when workspace origins are off. */
export function workspaceOriginsFromEnv(env: NodeJS.ProcessEnv = process.env): WorkspaceOrigins | undefined {
  const domain = (env.WORKSPACE_DOMAIN || "").trim().replace(/\.$/, "").toLowerCase();
  if (!domain) return undefined;
  let scheme = "https";
  try {
    if (env.PUBLIC_URL) scheme = new URL(env.PUBLIC_URL).protocol.replace(/:$/, "");
  } catch {
    // keep https
  }
  return { domain, scheme };
}

/** The host label for a conversation, or undefined when its id can't be one (not hex). */
export function workspaceLabel(threadId: string): string | undefined {
  const label = threadId.slice(0, WORKSPACE_LABEL_LENGTH).toLowerCase();
  return /^[0-9a-f]{8}$/.test(label) ? label : undefined;
}

/** The conversation's services origin, e.g. "https://5a515e73.scooter.example.com". */
export function workspaceOrigin(threadId: string, origins: WorkspaceOrigins | undefined): string | undefined {
  const label = origins ? workspaceLabel(threadId) : undefined;
  return label ? `${origins!.scheme}://${label}.${origins!.domain}` : undefined;
}

/** The path prefix services serve under inside the pod: "" on a workspace origin, else /c/<id>. */
export function servicePrefix(threadId: string, origins: WorkspaceOrigins | undefined): string {
  return workspaceOrigin(threadId, origins) ? "" : `/c/${threadId}`;
}

/** Where the browser opens a service: absolute on a workspace origin, else main-host relative. */
export function serviceUrl(threadId: string, service: string, origins: WorkspaceOrigins | undefined): string {
  const origin = workspaceOrigin(threadId, origins);
  return origin
    ? `${origin}/${encodeURIComponent(service)}/`
    : `/c/${encodeURIComponent(threadId)}/${encodeURIComponent(service)}/`;
}
