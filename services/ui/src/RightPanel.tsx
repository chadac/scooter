/**
 * RightPanel: the single right-side panel with two tabs. Session holds the workspace
 * status and collapsible sections (Services, Chats, then one per enabled contrib
 * that declares a `ui.panel`), so adding a section never widens the tab bar.
 * Approvals is a gate the user cannot miss, so a new interrupt auto-focuses that tab;
 * below the pending cards it lists the grants earlier approvals left standing.
 * (Queued messages render inline in the thread.) The tab bodies, SessionPanel and
 * ApprovalsPanel, are also what a contrib view shows for its open conversation.
 */

import { useEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import { X } from "lucide-react";

import { mobileNav, useDrawer, useIsPhone } from "./mobileNav.js";
import { panelTab, usePanelTab, type PanelTab } from "./panelTab.js";
import { InterruptList, useApprovalInterrupts } from "./InterruptPanel.js";
import { GrantsPanel } from "./GrantsPanel.js";
import { WorkspacePanel, useWorkspaceStatus } from "./WorkspacePanel.js";
import { ChatsPanel } from "./ChatsPanel.js";
import { canStartSession, familyOf } from "./family.js";
import { PanelSection } from "./PanelSection.js";
import { contribPanels } from "./contribManifest.js";
import { ContribPanelBody } from "./contribPanels.js";
import { useCurrentUser, useSessions } from "./sessions.js";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

function TabButton({
  active,
  onClick,
  label,
  count,
  alert,
  anchor,
}: {
  active: boolean;
  onClick: () => void;
  label: string;
  count: number;
  /** Render the count badge as a red alert rather than a neutral grey count. */
  alert?: boolean;
  /** Its UI anchor id. */
  anchor: string;
}) {
  return (
    <Button
      variant="ghost"
      size="sm"
      role="tab"
      aria-selected={active}
      data-testid={`right-panel-tab-${label.toLowerCase()}`}
      data-tour={anchor}
      onClick={onClick}
      className={cn(
        "flex-1 rounded-none border-b-2",
        active
          ? "border-foreground font-medium text-foreground"
          : "border-transparent text-muted-foreground hover:bg-transparent hover:text-foreground"
      )}
    >
      {label}
      {count > 0 && (
        <span
          data-testid={`right-panel-badge-${label.toLowerCase()}`}
          data-alert={alert ? "true" : undefined}
          className={
            "inline-flex min-w-5 items-center justify-center rounded-full px-1.5 text-xs " +
            (alert
              ? "bg-destructive font-semibold text-white dark:bg-destructive/60"
              : "bg-muted text-muted-foreground")
          }
        >
          {count}
        </span>
      )}
    </Button>
  );
}

/** The Session tab's body: workspace status, then Chats and each contrib's panel. */
export function SessionPanel() {
  const sandbox = useWorkspaceStatus();
  const { sessions, currentId } = useSessions();
  const user = useCurrentUser();
  const family = useMemo(() => familyOf(sessions, currentId), [sessions, currentId]);
  // Shown once there is another chat, or one could start.
  const showChats = family.length > 1 || canStartSession(family[0]?.session, user);
  const panels = Object.values(contribPanels()).sort(
    (a, b) => a.order - b.order || a.contrib.localeCompare(b.contrib),
  );
  const [panelCounts, setPanelCounts] = useState<Record<string, number | null>>({});
  // One setter per contrib, stable across renders, so a panel's effects do not re-run.
  const counters = useRef(new Map<string, (n: number | null) => void>());
  const counterFor = (contrib: string) => {
    let set = counters.current.get(contrib);
    if (!set) {
      set = (n) => setPanelCounts((c) => (c[contrib] === n ? c : { ...c, [contrib]: n }));
      counters.current.set(contrib, set);
    }
    return set;
  };
  return (
    <WorkspacePanel status={sandbox}>
      {showChats && (
        <PanelSection id="chats" label="Chats" count={family.length - 1}>
          <ChatsPanel members={family} />
        </PanelSection>
      )}
      {panels.map((p) => (
        <PanelSection
          key={p.contrib}
          id={`contrib-${p.contrib}`}
          anchor={`panel.${p.contrib}`}
          label={p.label}
          count={panelCounts[p.contrib] ?? 0}
        >
          <div data-testid={`contrib-panel-${p.contrib}`}>
            <ContribPanelBody panel={p} setCount={counterFor(p.contrib)} />
          </div>
        </PanelSection>
      ))}
    </WorkspacePanel>
  );
}

/** The Approvals tab's body: pending approvals, then the grants left standing. */
export function ApprovalsPanel() {
  const { interrupts, conversationId, baseUrl } = useApprovalInterrupts();
  const nInterrupts = interrupts.length;
  return (
    <>
      {nInterrupts > 0 ? (
        <InterruptList />
      ) : (
        <p className="text-sm text-muted-foreground" data-testid="approvals-empty">
          No pending approvals.
        </p>
      )}
      {/* Answering an approval may create a grant. */}
      <GrantsPanel conversationId={conversationId} baseUrl={baseUrl} refreshKey={nInterrupts} />
    </>
  );
}

/** How far (px) a drag on the sheet's handle must pull it down to close it. */
const SHEET_CLOSE_DRAG = 80;

/** Drag-to-close for the phone sheet: the downward offset to draw, and handlers for the handle. */
function useSheetDrag(onClose: () => void) {
  const [offset, setOffset] = useState(0);
  const start = useRef<{ y: number; t: number } | null>(null);
  const end = (e: PointerEvent) => {
    const from = start.current;
    start.current = null;
    if (!from) return;
    const dy = e.clientY - from.y;
    // A quick flick closes it too, short of the distance.
    const fast = dy > 24 && dy / Math.max(1, e.timeStamp - from.t) > 0.5;
    setOffset(0);
    if (dy > SHEET_CLOSE_DRAG || fast) onClose();
  };
  return {
    offset,
    handlers: {
      onPointerDown: (e: PointerEvent) => {
        start.current = { y: e.clientY, t: e.timeStamp };
        e.currentTarget.setPointerCapture?.(e.pointerId);
      },
      onPointerMove: (e: PointerEvent) => {
        if (start.current) setOffset(Math.max(0, e.clientY - start.current.y));
      },
      onPointerUp: end,
      onPointerCancel: () => {
        start.current = null;
        setOffset(0);
      },
    },
  };
}

export function RightPanel() {
  const { interrupts } = useApprovalInterrupts();
  const { currentId } = useSessions();
  const nInterrupts = interrupts.length;

  const active = usePanelTab();
  const setActive = (t: PanelTab) => panelTab.set(t);

  // Below desk the panel is an overlay toggled from the header: a right drawer on a
  // tablet, a bottom sheet on a phone. Desktop (≥1200px) pins it in-flow regardless.
  const drawer = useDrawer();
  const phone = useIsPhone();
  const sheetOpen = phone && drawer === "panel";
  const drag = useSheetDrag(() => mobileNav.close());

  // Auto-focus Approvals whenever the pending-interrupt count rises; tracking the count
  // keeps re-renders from re-stealing focus.
  const prevInterrupts = useRef(nInterrupts);
  useEffect(() => {
    if (nInterrupts > prevInterrupts.current) setActive("approvals");
    prevInterrupts.current = nInterrupts;
  }, [nInterrupts]);

  useEffect(() => {
    if (!sheetOpen) return;
    const onKey = (e: KeyboardEvent) => {
      // An open menu or popover inside the sheet takes the Escape for itself.
      if (e.key !== "Escape" || e.defaultPrevented || document.querySelector("[data-radix-popper-content-wrapper]")) return;
      mobileNav.close();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [sheetOpen]);

  // Only an app with no conversation hides the panel.
  if (!currentId) return null;

  const tabs = (
    <>
      <TabButton
        active={active === "session"}
        onClick={() => setActive("session")}
        label="Session"
        count={0}
        anchor="panel.session"
      />
      <TabButton
        active={active === "approvals"}
        onClick={() => setActive("approvals")}
        label="Approvals"
        count={nInterrupts}
        anchor="panel.approvals"
        alert // a pending approval is a gate, so its badge is red
      />
    </>
  );
  const close = (
    <button
      type="button"
      data-testid="mobile-panel-close"
      aria-label="Close panel"
      onClick={() => mobileNav.close()}
      className="flex size-11 shrink-0 items-center justify-center text-muted-foreground hover:text-foreground"
    >
      <X className="size-4" aria-hidden />
    </button>
  );
  const body = (
    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3">
      {/* Session stays mounted while hidden, so contrib sections keep their counts. */}
      <div hidden={active !== "session"}>
        <SessionPanel />
      </div>
      {active === "approvals" ? <ApprovalsPanel /> : null}
    </div>
  );

  if (phone) {
    return (
      <>
        {sheetOpen && (
          <div
            data-testid="right-panel-backdrop"
            aria-hidden
            onClick={() => mobileNav.close()}
            className="fixed inset-0 z-40 bg-black/40 animate-in fade-in duration-200"
          />
        )}
        <aside
          role="dialog"
          aria-label="Session and approvals"
          data-testid="right-panel"
          data-sheet={sheetOpen ? "open" : "closed"}
          // Closed, it sits below the screen; inert keeps its controls out of the tab order.
          inert={!sheetOpen}
          style={{
            transform: sheetOpen ? `translateY(${drag.offset}px)` : "translateY(100%)",
            // Hidden only once it has slid away; a finger on the handle moves it directly.
            visibility: sheetOpen ? "visible" : "hidden",
            transition: drag.offset ? "none" : `transform 200ms ease-out, visibility 0s linear ${sheetOpen ? "0s" : "200ms"}`,
          }}
          className={cn(
            "fixed inset-x-0 bottom-0 z-50 flex max-h-[85dvh] min-h-[50dvh] flex-col rounded-t-2xl border-t bg-background pb-[env(safe-area-inset-bottom)] shadow-2xl",
          )}
        >
          <div
            data-testid="right-panel-handle"
            {...drag.handlers}
            className="flex h-6 shrink-0 cursor-grab touch-none items-center justify-center active:cursor-grabbing"
          >
            <span aria-hidden className="h-1 w-10 rounded-full bg-muted-foreground/40" />
          </div>
          <div className="flex border-b" role="tablist">
            {tabs}
            {close}
          </div>
          {body}
        </aside>
      </>
    );
  }

  return (
    <aside
      className={cn(
        "flex flex-col border-l bg-background",
        // Tablet: off-canvas right drawer over the thread, below the h-11 header.
        "fixed bottom-0 right-0 top-11 z-40 w-[86vw] max-w-80 translate-x-full shadow-xl transition-transform duration-200 ease-out",
        // Desktop (≥1200px): a static, in-flow column.
        "desk:static desk:h-full desk:w-80 desk:max-w-none desk:translate-x-0 desk:shadow-lg desk:transition-none",
        drawer === "panel" && "translate-x-0",
      )}
      data-testid="right-panel"
      aria-label="Session and approvals"
    >
      <div className="flex border-b" role="tablist">{tabs}</div>
      {body}
    </aside>
  );
}
