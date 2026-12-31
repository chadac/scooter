/**
 * The supported surface for contrib UI code (contrib/<name>/ui/*.tsx: settings tabs,
 * interrupt renderers, Session-tab sections, fenced-block renderers and views). Such a module may
 * import only from here, @/components/*, @/lib/* and services/ui/package.json deps; the
 * ESLint rule in services/ui/eslint.config.js enforces it.
 * Anything a module needs from the app belongs here, so
 * the app's internals can change without breaking contribs.
 */

import type { ComponentType, ReactNode } from "react";
import type { Options as MarkdownOptions } from "react-markdown";

import { currentConversation, useCurrentUser, useSessions } from "../sessions.js";
import { useConversationTopic, type TopicOptions } from "../conversationState.js";
import { useAgentImage as useAgentImageAt, type AgentImage } from "../markdownImagePolicy.js";

// The agent-host API base the assets route is served under ("" in prod).
const ASSET_BASE_URL = (import.meta.env.VITE_AGENT_HOST_URL ?? "").replace(/\/$/, "");

export { Button } from "@/components/ui/button";
export { Spinner } from "@/components/ui/spinner";
export { EmptyState } from "@/components/ui/empty-state";
export { ErrorState } from "@/components/ui/error-state";
export { cn } from "@/lib/utils";

/** The signed-in caller, as the header badge shows it. */
export interface Whoami {
  id: string;
  email: string | null;
  anonymous: boolean;
}

/** The signed-in caller from /whoami. */
export function useWhoami(): Whoami {
  return useCurrentUser();
}

/** Class strings for form controls, matching the built-in settings tabs. */
export const inputClass = "rounded-md border border-input bg-background px-2 py-1.5 text-sm";
export const monoInputClass = "rounded-md border border-input bg-background px-2 py-1.5 font-mono text-sm";
export const textareaClass =
  "min-h-24 rounded-md border border-input bg-background px-2 py-1.5 font-mono text-sm";

const BASE_URL = (import.meta.env.VITE_AGENT_HOST_URL ?? "").replace(/\/$/, "");

/**
 * Call this contrib's broker routes as the signed-in user. Needs `api = true` on the
 * tab's `ui.settingsTabs` row. `contribFetch("echo", "whoami")` reaches the broker's
 * `/echo/user/whoami`; the agent-host names the user, so the route never trusts
 * anything the tab sends about who it is. A plain `fetch` Response comes back: 401
 * when signed out, 404 when the contrib has no relay, and otherwise the route's own
 * status. A JSON body is sent with its content type when `init.json` is set.
 */
export function contribFetch(
  contrib: string,
  path: string,
  init: RequestInit & { json?: unknown } = {},
): Promise<Response> {
  const { json, ...rest } = init;
  const headers = new Headers(rest.headers);
  if (json !== undefined) headers.set("Content-Type", "application/json");
  const url = `${BASE_URL}/contrib-api/${encodeURIComponent(contrib)}/${path.replace(/^\/+/, "")}`;
  return fetch(url, {
    ...rest,
    headers,
    body: json !== undefined ? JSON.stringify(json) : rest.body,
    credentials: "same-origin",
  });
}

/**
 * GET this contrib's broker routes for the open conversation, as the signed-in user.
 * Needs `api = true` on the contrib's `ui.panel`. `conversationFetch("shares", "list")`
 * reaches the broker's `/shares/conversation/<id>/list` once the agent-host has checked
 * the user may see the conversation. Resolves null before the conversation exists on
 * the server, so a panel shows its empty state without a request.
 */
export function conversationFetch(contrib: string, path: string): Promise<Response | null> {
  const url = currentConversation()?.url(
    `/contrib-api/${encodeURIComponent(contrib)}/${path.replace(/^\/+/, "")}`,
  );
  if (!url) return Promise.resolve(null);
  return fetch(url, { credentials: "same-origin" });
}

/** This contrib's state-stream topic; see contrib/README.md. */
export function useContribTopic<T>(contrib: string, opts: TopicOptions<T> = {}): T | undefined {
  return useConversationTopic<T>(`contrib:${contrib}`, opts);
}

export type { TopicOptions };

/** Interval polling, paused while the tab is hidden. */
export { pollWhileVisible } from "../visiblePoll.js";

/** Changes when the user opens another conversation, for a panel's effect deps. */
export function useConversationKey(): string {
  return useSessions().currentId;
}

/** What a contrib's Session-tab section (its `ui.panel` entry) receives. */
export interface PanelProps {
  /** Set the section's badge; 0 or null hides it. */
  setCount(count: number | null): void;
}

/** What a contrib's fenced-block renderer (a `ui.markdownFences` entry) receives. */
export interface MarkdownFenceProps {
  /** The text inside the fence. */
  body: string;
}

/** One linked resource, as a contrib's link view receives it. */
export interface ContribLink {
  source: string;
  /** e.g. "pull_request", "merge_request", "issue". */
  resourceType: string;
  url?: string;
  title?: string;
  /** A PR/MR's "open" | "draft" | "merged" | "closed", absent when unknown. */
  state?: string;
}

/**
 * What a contrib's link view (its `ui.linkView` entry) receives: one link whose `source`
 * is that contrib. It renders the link's text, inline; the app draws the icon and the
 * `<a>` around it and gives it a shrinkable flex row, so a `truncate` span ellipsizes.
 */
export interface LinkViewProps {
  link: ContribLink;
}

/** Props of a `ui.markdownSyntax` element component. */
export interface MarkdownSyntaxElementProps {
  children?: ReactNode;
}

/** A `ui.markdownSyntax` module's default export; only `<contrib>-*` components. */
export interface MarkdownSyntax {
  remarkPlugins?: NonNullable<MarkdownOptions["remarkPlugins"]>;
  components?: Record<string, ComponentType<MarkdownSyntaxElementProps>>;
}

export { useRequestDraft } from "../approvalFocus.js";

/**
 * Where a request is drawn: `brief` is the narrow Approvals-tab card, enough to decide
 * the common case; `detail` is the central column, with room for everything.
 */
export type ApprovalView = "brief" | "detail";

/** One answer the request offers, e.g. Approve or Deny. */
export interface InterruptOption {
  optionId: string;
  name: string;
  kind: string;
}

/** An option this viewer may not use, with the words to explain why. */
export interface BlockedOption {
  optionId: string;
  title: string;
  hint: string;
}

/** What an interrupt renderer (a contrib's `ui.interruptRenderers` entry) receives for one pending request. */
export interface InterruptRendererProps {
  /** The request's heading. */
  message: string;
  /** The request's data as the agent sent it, unvalidated: the renderer checks its own shape and throws on one it cannot draw. */
  data: unknown;
  /** Which of the two views to draw. A renderer may ignore it and draw one card for both. */
  view: ApprovalView;
  /** True while an answer is being sent. */
  busy: boolean;
  /** The answers the request offers; a question-style request has one, an approval two. */
  options: InterruptOption[];
  /** Set when the host says this viewer may not use one of `options`. */
  blocked?: BlockedOption;
  /** Answer with the first option and a JSON result, which the agent receives. */
  resolve(result: Record<string, unknown>): void;
  /** Answer with a named option, e.g. "approve" or "deny". */
  choose(optionId: string, result?: Record<string, unknown>): void;
  /** Dismiss without answering; the agent is told the user did not answer. */
  dismiss(): void;
}

/** A settings tab for linking the user's forge account (scooter_broker_lib.user_auth). */
export { LinkStateIcon, linkStateLabel, type LinkState } from "../linkState.js";

export { LinkedAccountTab, type LinkedAccountTabProps } from "./LinkedAccountTab.js";

/** Any settings tab by id, and the hooks a tab reports through. */
export { SettingsTab, useSettingsFocus, useSettingsReport } from "./SettingsTab.js";

/** What a contrib view (`ui.views`) builds on; see ./views.tsx. */
export * from "./views.js";

/** UI anchors: the registry, and revealing one (contrib/README.md). */
export { anchors, findAnchor, revealAnchor, type AnchorReveal, type ContribAnchor } from "../anchors.js";

export { Markdown } from "./Markdown.js";

export type { AgentImage } from "../markdownImagePolicy.js";

/**
 * An image src the agent wrote, under the chat's image policy: the conversation's own assets
 * and raster data: URLs show, a remote image waits for the reader (`status: "ask"`), and
 * anything else is blocked. Loading one here loads it in the chat too.
 */
export function useAgentImage(src: string | undefined): AgentImage {
  return useAgentImageAt(src, ASSET_BASE_URL);
}

/** Long-press drag for touch, beside a view's HTML5 drag-and-drop. */
export { useTouchDrag, type TouchDragOptions } from "../touchDrag.js";

export { LinkedResourcesPanel } from "../LinkedResources.js";
export { SourceBadge } from "../sourceIcon.js";
