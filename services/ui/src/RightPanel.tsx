/**
 * RightPanel: the single right-side panel with two tabs. Session holds the workspace
 * status and collapsible sections (Services, Chats, then one per enabled contrib
 * that declares a `ui.panel`), so adding a section never widens the tab bar.
 * Approvals is a gate the user cannot miss, so a new interrupt auto-focuses that tab;
 * below the pending cards it lists the grants earlier approvals left standing.
 * (Queued messages render inline in the thread.) The tab bodies, SessionPanel and
 * ApprovalsPanel, are also what a contrib view shows for its open conversation.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { X } from "lucide-react";

import { mobileNav, useDrawer } from "./mobileNav.js";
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

export function RightPanel() {
  const { interrupts } = useApprovalInterrupts();
  const { currentId } = useSessions();
  const nInterrupts = interrupts.length;

  const active = usePanelTab();
  const setActive = (t: PanelTab) => panelTab.set(t);

  // On mobile the panel is an overlay right-drawer toggled from the header; desktop
  // (≥1200px) pins it in-flow regardless.
  const drawer = useDrawer();

  // Auto-focus Approvals whenever the pending-interrupt count rises; tracking the count
  // keeps re-renders from re-stealing focus.
  const prevInterrupts = useRef(nInterrupts);
  useEffect(() => {
    if (nInterrupts > prevInterrupts.current) setActive("approvals");
    prevInterrupts.current = nInterrupts;
  }, [nInterrupts]);

  // Only an app with no conversation hides the panel.
  if (!currentId) return null;

  return (
    <aside
      className={cn(
        "flex flex-col border-l bg-background",
        // Mobile: off-canvas right drawer over the thread, below the h-11 header.
        "fixed bottom-0 right-0 top-11 z-40 w-[86vw] max-w-80 translate-x-full shadow-xl transition-transform duration-200 ease-out",
        // Desktop (≥1200px): a static, in-flow column.
        "desk:static desk:h-full desk:w-80 desk:max-w-none desk:translate-x-0 desk:shadow-lg desk:transition-none",
        drawer === "panel" && "translate-x-0",
      )}
      data-testid="right-panel"
      aria-label="Session and approvals"
    >
      <div className="flex border-b" role="tablist">
        {/* Mobile-only: dismiss the drawer (backdrop tap also closes it). */}
        <button
          type="button"
          data-testid="mobile-panel-close"
          aria-label="Close panel"
          onClick={() => mobileNav.close()}
          className="flex w-9 shrink-0 items-center justify-center border-r text-muted-foreground hover:text-foreground desk:hidden"
        >
          <X className="size-4" aria-hidden />
        </button>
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
      </div>

      <div className="flex-1 overflow-y-auto px-4 py-3">
        {/* Session stays mounted while hidden, so contrib sections keep their counts. */}
        <div hidden={active !== "session"}>
          <SessionPanel />
        </div>
        {active === "approvals" ? <ApprovalsPanel /> : null}
      </div>
    </aside>
  );
}
