/**
 * The sidebar's nav: a link per listed contrib view, Needs attention, Approvals, then
 * Settings. A view may register a badge, a hook returning a count, drawn as a red pill
 * on its link.
 */

import { Component, Suspense, lazy, type ComponentType, type ReactNode } from "react";
import { BellRing, Inbox, LayoutGrid, Settings } from "lucide-react";

import type { ContribView } from "./contribTypes.js";
import { badgeCount, useApprovalInbox } from "./approvalInbox.js";
import { contribViews } from "./contribManifest.js";
import { contribModuleLoader } from "./contribTabs.js";
import { mobileNav } from "./mobileNav.js";
import { needsAttention, useSessions } from "./sessions.js";
import { useRoute, viewStore } from "./view.js";
import { cn } from "@/lib/utils";

/** The views listed in the nav, by `order` then id. */
export function navViews(views: Record<string, ContribView>): [string, ContribView][] {
  return Object.entries(views)
    .filter(([, v]) => v.switcher)
    .sort(([a, x], [b, y]) => x.order - y.order || (a < b ? -1 : 1));
}

/** A link's count as a red pill; nothing at zero or below. */
export function NavBadge({ count }: { count: number }) {
  if (!(count > 0)) return null;
  return (
    <span
      data-testid="nav-badge"
      className="ml-auto inline-flex min-w-5 items-center justify-center rounded-full bg-destructive px-1.5 text-[10px] font-semibold leading-4 text-white"
    >
      {count > 99 ? "99+" : count}
    </span>
  );
}

/** A badge hook that fails to load or throws drops its pill only. */
class BadgeBoundary extends Component<{ children: ReactNode; entry: string }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: unknown) {
    console.warn(`[ui] the nav badge ${this.props.entry} failed:`, error);
  }

  render() {
    return this.state.failed ? null : this.props.children;
  }
}

// One lazy component per entry, so re-renders never re-suspend.
const badgeCache = new Map<string, ComponentType>();
function lazyBadge(entry: string): ComponentType | undefined {
  const load = contribModuleLoader(entry);
  if (!load) return undefined;
  let C = badgeCache.get(entry);
  if (!C) {
    C = lazy(async () => {
      const mod = (await load()) as { default?: unknown };
      if (typeof mod.default !== "function") throw new Error(`${entry} has no default-exported hook`);
      const useCount = mod.default as () => number;
      return { default: () => <NavBadge count={useCount()} /> };
    });
    badgeCache.set(entry, C);
  }
  return C;
}

function ContribBadge({ entry }: { entry: string }) {
  const Badge = lazyBadge(entry);
  if (!Badge) return null;
  return (
    <BadgeBoundary entry={entry}>
      <Suspense fallback={null}>
        <Badge />
      </Suspense>
    </BadgeBoundary>
  );
}

interface NavLinkProps {
  testId: string;
  anchor: string;
  icon: ReactNode;
  label: string;
  active: boolean;
  onClick: () => void;
  badge?: ReactNode;
}

function NavLink({ testId, anchor, icon, label, active, onClick, badge }: NavLinkProps) {
  return (
    <button
      type="button"
      data-testid={testId}
      data-tour={anchor}
      aria-current={active ? "page" : undefined}
      onClick={() => {
        mobileNav.close();
        onClick();
      }}
      className={cn(
        "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-sm text-muted-foreground hover:bg-sidebar-accent hover:text-foreground",
        active && "bg-sidebar-accent font-medium text-foreground",
      )}
    >
      <span className="flex size-4 shrink-0 items-center justify-center [&_svg]:size-4" aria-hidden>
        {icon}
      </span>
      <span className="min-w-0 truncate">{label}</span>
      {badge}
    </button>
  );
}

/** Needs attention, badged with the conversations waiting on the user. */
function AttentionLink({ active }: { active: boolean }) {
  const waiting = needsAttention(useSessions()).length;
  return (
    <NavLink
      testId="nav-attention"
      anchor="nav.attention"
      icon={<BellRing />}
      label="Needs attention"
      active={active}
      onClick={() => viewStore.set("attention")}
      badge={<NavBadge count={waiting} />}
    />
  );
}

/** Approvals, badged with the requests the user can answer. */
function ApprovalsLink({ active }: { active: boolean }) {
  const waiting = badgeCount(useApprovalInbox().requests);
  return (
    <NavLink
      testId="nav-approvals"
      anchor="nav.approvals"
      icon={<Inbox />}
      label="Approvals"
      active={active}
      onClick={() => viewStore.set("approvals")}
      badge={<NavBadge count={waiting} />}
    />
  );
}

/** The nav for `views`; `current` is a built-in page or a view id. */
export function SidebarNavView({ views, current }: { views: Record<string, ContribView>; current?: string }) {
  const listed = navViews(views);
  return (
    <nav aria-label="Views" data-testid="sidebar-nav" className="flex flex-col gap-0.5 px-2 pb-2">
      {listed.length > 0 && (
        <div data-tour="nav.views" className="flex flex-col gap-0.5">
          {listed.map(([id, v]) => (
            <NavLink
              key={id}
              testId={`nav-view-${id}`}
              anchor={`view.${id}`}
              icon={<LayoutGrid />}
              label={v.label}
              active={current === id}
              onClick={() => viewStore.openView(id)}
              badge={v.badge && <ContribBadge entry={v.badge} />}
            />
          ))}
        </div>
      )}
      <AttentionLink active={current === "attention"} />
      <ApprovalsLink active={current === "approvals"} />
      <NavLink
        testId="nav-settings"
        anchor="nav.settings"
        icon={<Settings />}
        label="Settings"
        active={current === "settings"}
        onClick={() => viewStore.set("settings")}
      />
    </nav>
  );
}

/** The nav for this deployment's views, following the route. */
export function SidebarNav() {
  const route = useRoute();
  const current = route.view === "contrib" ? route.viewId : route.view;
  return <SidebarNavView views={contribViews()} current={current} />;
}
