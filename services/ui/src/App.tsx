/**
 * Conversation UI — session sidebar + the styled assistant-ui Thread, driven by
 * the agent-host's AG-UI stream. Messages, tool calls, and reasoning stream in
 * live as the agent works in the workspace.
 */

import { Fragment, useContext, useEffect } from "react";
import { Menu, PanelRight, PictureInPicture2 } from "lucide-react";

import { RuntimeProvider, useConversationInterrupts } from "./RuntimeProvider.js";
import { Sidebar } from "./Sidebar.js";
import { RightPanel } from "./RightPanel.js";
import { ApprovalDetail, OverlayInterrupts } from "./InterruptPanel.js";
import { SyncingIndicator } from "./RunStatusBar.js";
import { ThreadErrorBoundary } from "./ThreadErrorBoundary.js";
import { ToolCallView } from "./ToolCallView.js";
import { ToolGroupOpen } from "./ToolGroupOpen.js";
import { ToolGroupCompact } from "./ToolGroupCompact.js";
import { CompactContext } from "./density.js";
import { SettingsPage } from "./SettingsPage.js";
import { NeedsAttentionPage } from "./NeedsAttentionPage.js";
import { ContribViewHost } from "./ContribView.js";
import { contribViews } from "./contribManifest.js";
import { useRoute, viewStore, type View } from "./view.js";
import { currentConversation, useSessions } from "./sessions.js";
import { chatPath } from "./chatRoute.js";
import { HeaderConversationTitle } from "./HeaderConversationTitle.js";
import { mobileNav, useDrawer, useIsPhone } from "./mobileNav.js";
import { StartingPodLanding } from "./DeadPodLanding.js";
import { useWorkspaceStatus } from "./WorkspacePanel.js";
import { PhoneHeader } from "./PhoneHeader.js";
import { BottomTabBar } from "./BottomTabBar.js";
import { HomePage } from "./HomePage.js";
import { YouPage } from "./YouPage.js";
import { useInComposer } from "./typingElsewhere.js";
import { cn } from "@/lib/utils";
import { Thread } from "@/components/assistant-ui/thread";
import { Button } from "@/components/ui/button";
import { UpdateBanner } from "./UpdateBanner.js";

// Stable identities; a fresh object re-renders every message.
const OPEN_COMPONENTS = { ToolFallback: ToolCallView, ToolGroup: ToolGroupOpen };
const COMPACT_COMPONENTS = { ToolFallback: ToolCallView, ToolGroup: ToolGroupCompact };

/** Titles of the built-in pages; a contrib view brings its own label. */
const PAGE_TITLES: Partial<Record<View, string>> = { home: "Home", chats: "Chats", you: "You", settings: "Settings", attention: "Needs attention" };

/** The Thread in an error boundary keyed to the render tick, so a transient runtime crash recovers on the next frame. */
export function GuardedThread() {
  const { renderTick } = useConversationInterrupts();
  const compact = useContext(CompactContext);
  return (
    <ThreadErrorBoundary resetKey={renderTick}>
      <Thread components={compact ? COMPACT_COMPONENTS : OPEN_COMPONENTS} />
    </ThreadErrorBoundary>
  );
}

/** The conversation area is always the thread, even when the pod is asleep; the only other state is the spinner while a Workspace-tab Start is in flight. */
export function ConversationArea() {
  const { starting } = useWorkspaceStatus();
  if (starting) return <StartingPodLanding />;
  return (
    <>
      <SyncingIndicator />
      <GuardedThread />
      <ApprovalDetail />
    </>
  );
}

/** Opens this conversation's `/chat/<id>` subpage in its own window, to sit beside any other tab. */
function PopOutChatButton() {
  useSessions(); // re-render when the selection or its server id changes
  const id = currentConversation()?.serverId();
  if (id === undefined) return null;
  return (
    <Button
      data-testid="pop-out-chat"
      variant="ghost"
      size="icon-sm"
      aria-label="Pop out chat"
      title="Pop out chat"
      onClick={() => window.open(chatPath(id), `scooter-chat-${id}`, "popup,width=480,height=820")}
      // A phone has no second window to pop out into.
      className="hidden text-muted-foreground desk:inline-flex"
    >
      <PictureInPicture2 />
    </Button>
  );
}

/** The dim/dismiss layer behind an open mobile drawer; it sits below the header (top-11) and the drawers (z-30), and desktop hides it via `desk:hidden`. */
function MobileDrawerBackdrop() {
  const drawer = useDrawer();
  if (drawer === "none") return null;
  return (
    <div
      data-testid="mobile-drawer-backdrop"
      aria-hidden
      onClick={() => mobileNav.close()}
      className="fixed inset-x-0 bottom-0 top-11 z-30 bg-black/40 phone:hidden desk:hidden"
    />
  );
}

/** The header title: a page label, else the conversation's. */
function PageTitle({ label }: { label?: string }) {
  if (label === undefined) return <HeaderConversationTitle actions />;
  return (
    <h1 data-testid="page-title" className="min-w-0 truncate font-semibold">
      {label}
    </h1>
  );
}

/** A phone opening the bare app lands on Home, as GitHub's does; a ?thread= link opens its chat. */
function usePhoneLanding(phone: boolean) {
  useEffect(() => {
    const loc = globalThis.location;
    if (phone && loc.pathname === "/" && !new URLSearchParams(loc.search).has("thread")) viewStore.replace("home");
    // Only on first load: a later `/` is the user opening a chat.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}

export function App() {
  const route = useRoute();
  const phone = useIsPhone();
  usePhoneLanding(phone);
  // /chats is a screen of its own on a phone; wider, the sidebar is always the list.
  const view: View = route.view === "chats" && !phone ? "chat" : route.view;
  const chat = view === "chat";
  const chatsScreen = view === "chats";
  const contribView = route.viewId ? contribViews()[route.viewId] : undefined;
  // A contrib view sits outside the runtime keyed on the open conversation, so switching
  // conversations keeps its state. Its <ChatPanel> brings its own.
  const Shell = route.viewId && contribView ? Fragment : RuntimeProvider;
  const drawer = useDrawer(); // for the header toggles' pressed state
  // An on-screen keyboard needs the room the tab bar takes.
  const typing = useInComposer() && globalThis.matchMedia?.("(pointer: coarse)").matches;
  return (
    <div className="relative flex h-dvh">
      {/* Outside the Shell, so changing view keeps it mounted; on a phone it is the Chats screen. */}
      <Sidebar app screen={chatsScreen} />
      {/* Dim + dismiss layer behind an open mobile drawer. */}
      <MobileDrawerBackdrop />
      <Shell>
        {/* Above every view, so a coachmark survives entering Settings. */}
        {Shell === RuntimeProvider && <OverlayInterrupts />}
        <div className="flex min-w-0 flex-1 flex-col">
          {phone ? (
            // A phone's settings tab brings its own back bar.
            view !== "settings" && <PhoneHeader label={chat ? undefined : (PAGE_TITLES[view] ?? contribView?.label)} />
          ) : (
            <header className="flex h-11 shrink-0 items-center justify-between gap-3 border-b bg-header px-3 pl-4 text-sm">
              <div className="flex min-w-0 flex-1 items-center gap-2">
                {/* Mobile-only sidebar-drawer toggle and view links, hidden at desk+. */}
                <Button
                  data-testid="mobile-nav-open"
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Toggle sidebar"
                  title="Conversations and views"
                  aria-pressed={drawer === "sessions"}
                  onClick={() => mobileNav.toggle("sessions")}
                  className="-ml-1 text-muted-foreground desk:hidden"
                >
                  <Menu />
                </Button>
                <PageTitle label={chat ? undefined : (PAGE_TITLES[view] ?? contribView?.label)} />
              </div>
              {chat && (
                <div className="flex shrink-0 items-center gap-2">
                  {/* Mobile-only right-panel toggle, hidden at desk+. */}
                  <Button
                    data-testid="mobile-panel-open"
                    variant="ghost"
                    size="icon-sm"
                    aria-label="Toggle workspace & approvals panel"
                    title="Workspace & approvals"
                    aria-pressed={drawer === "panel"}
                    onClick={() => mobileNav.toggle("panel")}
                    className="text-muted-foreground desk:hidden"
                  >
                    <PanelRight />
                  </Button>
                  <PopOutChatButton />
                </div>
              )}
            </header>
          )}
          <UpdateBanner />
          {view === "settings" ? (
            <div className="min-h-0 flex-1">
              <SettingsPage />
            </div>
          ) : view === "attention" ? (
            <div className="min-h-0 flex-1">
              <NeedsAttentionPage />
            </div>
          ) : view === "home" ? (
            <div className="min-h-0 flex-1">
              <HomePage />
            </div>
          ) : view === "you" ? (
            <div className="min-h-0 flex-1">
              <YouPage />
            </div>
          ) : route.viewId && contribView ? (
            <div className="min-h-0 flex-1">
              <ContribViewHost id={route.viewId} view={contribView} />
            </div>
          ) : (
            // Kept mounted under the Chats screen, so going back to the chat is instant.
            <div className={cn("relative flex min-h-0 flex-1", chatsScreen && "invisible")}>
              <main className="flex min-h-0 min-w-0 flex-1 flex-col">
                <div className="min-h-0 flex-1">
                  {/* Provider "post" tool calls render as cards, and ToolGroupOpen keeps grouped tool calls expanded. */}
                  <ConversationArea />
                </div>
              </main>
              {/* Right-side tabbed panel (Workspace, Approvals, Subagents, Shares). */}
              <RightPanel />
            </div>
          )}
          {phone && !(chat && typing) && <BottomTabBar />}
        </div>
      </Shell>
    </div>
  );
}
