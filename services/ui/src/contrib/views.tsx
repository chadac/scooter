/**
 * The surface a contrib view (`ui.views`) builds on: the same live stores, actions and
 * components the chat view uses, so a view lays them out its own way without fetching
 * anything twice. Re-exported from ./sdk, the only module a contrib may import.
 */

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useSyncExternalStore, type ReactNode } from "react";

import { createConversation, promptConversation } from "../client.js";
import { contribEvents } from "../contribEvents.js";
import { agentHostConfig } from "../config.js";
import { folderStore, moveTo, STARRED, useFolders as useFolderState } from "../folders.js";
import { matchesQuery, sessionStore, turnDot, useSessions, type SessionLink, type TurnDot } from "../sessions.js";
import { useRoute, viewStore } from "../view.js";

import { ChatPanel as Panel, chatListStatus } from "../ChatPage.js";
import { RuntimeProvider, useConversationInterrupts } from "../RuntimeProvider.js";
import { OverlayInterrupts } from "../InterruptPanel.js";

const InRuntime = createContext(false);

/** The open conversation's runtime, for a view that shows more of it than `<ChatPanel />`:
 *  inside it the panel shares this one rather than starting its own. */
export function ConversationRuntime({ children }: { children: ReactNode }) {
  return (
    <RuntimeProvider>
      <InRuntime.Provider value={true}>
        <OverlayInterrupts />
        {children}
      </InRuntime.Provider>
    </RuntimeProvider>
  );
}

/** The open conversation's thread, composer and approvals, as /chat/<id> shows them.
 *  Its own runtime unless in a `<ConversationRuntime>`, so switching conversations
 *  remounts the panel, not the view. */
export function ChatPanel(props: { conversationId?: string }) {
  if (useContext(InRuntime)) return <Panel {...props} />;
  return (
    <ConversationRuntime>
      <Panel {...props} />
    </ConversationRuntime>
  );
}

/** The chat's Session and Approvals tab bodies, for the open conversation; inside a
 *  `<ConversationRuntime>`. */
export { ApprovalsPanel, SessionPanel } from "../RightPanel.js";

/** How many approvals the open conversation waits on; 0 outside a `<ConversationRuntime>`. */
export function usePendingApprovals(): number {
  return useConversationInterrupts().interrupts.length;
}

export { Sidebar as ConversationSidebar, StatusDot } from "../Sidebar.js";

/** Where a view is: its id, and the URL below `/<id>` without slashes at either end. */
export interface ViewRoute {
  viewId: string;
  path: string;
  /** Go to `path` within this view, adding a history entry. */
  navigate(path: string): void;
}

export function useViewRoute(): ViewRoute {
  const route = useRoute();
  const viewId = route.viewId ?? "";
  return useMemo(
    () => ({ viewId, path: route.viewPath ?? "", navigate: (p: string) => viewStore.openView(viewId, p) }),
    [viewId, route.viewPath],
  );
}

/** One top-level conversation the user can see, live from the conversation stream. */
export interface ViewConversation {
  /** The server's conversation id. */
  id: string;
  title: string;
  owner?: string;
  /** Last user activity (ms epoch). */
  lastActivityAt: number;
  /** The workspace's lifecycle state. */
  status?: "running" | "suspended" | "failed" | "ended";
  /** Set while the agent is mid-turn. */
  running: boolean;
  /** The sidebar's status dot, or undefined when there is nothing to show. */
  dot?: TurnDot;
  /** The user's folder it is filed in; null when unfiled or Starred. */
  folderId: string | null;
  /** The PRs, issues and threads it is linked to. */
  links: ViewLink[];
}

/** An external resource a conversation is linked to, e.g. a GitHub pull request. */
export type ViewLink = SessionLink;

const NO_LINKS: SessionLink[] = [];

/** Every top-level conversation the user can see, newest activity first. */
export function useConversations(): ViewConversation[] {
  const { sessions } = useSessions();
  const { placements } = useFolderState();
  return useMemo(
    () =>
      sessions
        .filter((s) => s.serverId !== undefined && !s.parentId)
        .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
        .map((s) => {
          const f = placements[s.serverId!];
          return {
            id: s.serverId!,
            title: s.title,
            owner: s.owner,
            lastActivityAt: s.lastActivityAt,
            status: s.status,
            running: s.runStartedAt !== undefined,
            dot: turnDot(s),
            folderId: f && f !== STARRED ? f : null,
            links: s.links ?? NO_LINKS,
          };
        }),
    [sessions, placements],
  );
}

/** The sidebar search as a conversation test; null while the box is empty. */
export function useSidebarSearch(): ((conv: ViewConversation) => boolean) | null {
  const get = () => sessionStore.get().query.trim();
  const query = useSyncExternalStore(sessionStore.subscribe, get, get);
  const test = useCallback((conv: ViewConversation) => matchesQuery(conv, query), [query]);
  return query ? test : null;
}

/** True once the server's conversation list has arrived, so an empty `useConversations()` means none. */
export function useConversationsLoaded(): boolean {
  return useSyncExternalStore(chatListStatus.subscribe, chatListStatus.get);
}

/** The server id of the open conversation, or null for none or an unsent draft. */
export function useOpenConversation(): string | null {
  const { sessions, currentId } = useSessions();
  return sessions.find((s) => s.id === currentId)?.serverId ?? null;
}

/** One of the user's folders. */
export interface ViewFolder {
  id: string;
  name: string;
  /** A Lucide icon name, if the user set one. */
  icon?: string;
}

/** The user's folders in sidebar order, Starred left out. */
export function useFolders(): ViewFolder[] {
  const { folders } = useFolderState();
  return useMemo(
    () => folders.filter((f) => f.kind === "user").map((f) => ({ id: f.id, name: f.name, icon: f.icon })),
    [folders],
  );
}

/** Create a folder, resolving to its id, or null when the name is taken or invalid. */
export const createFolder = (name: string): Promise<string | null> => folderStore.create(name);

export const renameFolder = (id: string, name: string): Promise<boolean> => folderStore.rename(id, name);

const sessionOf = (id: string) => sessionStore.get().sessions.find((s) => s.serverId === id);

/** File a conversation in a folder, or take it out with null. */
export function moveToFolder(conversationId: string, folderId: string | null): Promise<boolean> {
  const s = sessionOf(conversationId);
  return s ? moveTo(s, folderId) : Promise.resolve(false);
}

/** Make a conversation the open one, where `<ChatPanel />` shows it. */
export function openConversation(conversationId: string): void {
  const s = sessionOf(conversationId);
  if (s) sessionStore.switchTo(s.id);
  else sessionStore.requestSelect(conversationId);
}

/** The conversation the URL's ?thread= names, or null. */
export function threadInUrl(): string | null {
  return new URLSearchParams(globalThis.location?.search ?? "").get("thread");
}

/** Name the conversation a view shows in ?thread=, so a reload reopens it; null drops it. */
export function setThreadInUrl(conversationId: string | null): void {
  const url = new URL(globalThis.location.href);
  if (url.searchParams.get("thread") === conversationId) return;
  if (conversationId === null) url.searchParams.delete("thread");
  else url.searchParams.set("thread", conversationId);
  globalThis.history.replaceState(globalThis.history.state, "", url);
}

/** Open a conversation in the chat view, leaving this one. */
export function openInChat(conversationId: string): void {
  viewStore.set("chat");
  openConversation(conversationId);
}

/** Open a fresh draft, filed in `folderId` once sent; `<ChatPanel />` shows its composer. */
export function newConversation(opts: { folderId?: string } = {}): void {
  folderStore.newIn(opts.folderId ?? null);
}

/** Create the user's conversation titled `title` and send `text` as them; resolves to its id, or null on failure. */
export async function startConversation(
  title: string,
  text: string,
  opts: { visibility?: "shared" | "private" } = {},
): Promise<string | null> {
  const id = await createConversation(agentHostConfig, title, opts.visibility);
  if (id === null) return null;
  return (await promptConversation(agentHostConfig, id, text)) ? id : null;
}

/** Send a message to a conversation as the user, starting a run; resolves false on failure. */
export const send = (conversationId: string, text: string): Promise<boolean> =>
  promptConversation(agentHostConfig, conversationId, text);

/**
 * Call this contrib's broker routes for any conversation the user can see, as the user.
 * Needs `api = true` on a tab, panel or view. Reaches `/<contrib>/conversation/<key>/<path>`.
 */
export function conversationApi(
  contrib: string,
  conversationId: string,
  path: string,
  init: RequestInit & { json?: unknown } = {},
): Promise<Response> {
  const { json, ...rest } = init;
  const headers = new Headers(rest.headers);
  if (json !== undefined) headers.set("Content-Type", "application/json");
  const base = agentHostConfig.baseUrl.replace(/\/$/, "");
  const url = `${base}/conversations/${encodeURIComponent(conversationId)}/contrib-api/${encodeURIComponent(contrib)}/${path.replace(/^\/+/, "")}`;
  return fetch(url, {
    ...rest,
    headers,
    body: json !== undefined ? JSON.stringify(json) : rest.body,
    credentials: "same-origin",
  });
}

/** Runs `onChange` on this contrib's pushes and stream reconnects. */
export function useContribChanges(contrib: string, onChange: (conversations: string[]) => void): void {
  const latest = useRef(onChange);
  latest.current = onChange;
  useEffect(() => contribEvents.on(contrib, (ids) => latest.current(ids)), [contrib]);
}
