/**
 * The bottom tab bar below `desk`, after GitHub's app: Home, Chats, the first listed view
 * (Boards), Needs attention (with its count) and You. Shown on every screen; a
 * conversation hides it only while the keyboard is up.
 */

import { BellRing, House, LayoutGrid, MessagesSquare, UserRound, type LucideIcon } from "lucide-react";

import { attentionCount, useAttention } from "./attention.js";
import { contribViews } from "./contribManifest.js";
import { navViews } from "./SidebarNav.js";
import { useRoute, viewStore, type Route, type View } from "./view.js";
import { Counter } from "@/components/ui/underline-nav";
import { cn } from "@/lib/utils";

/** A built-in tab, or `view:<id>` for a listed contrib view's. */
type TabId = "home" | "chats" | "attention" | "you" | `view:${string}`;
/** `short` is what fits under the icon when five tabs share a phone's width. */
type Tab = { id: TabId; label: string; short?: string; icon: LucideIcon };

const HEAD: readonly Tab[] = [
  { id: "home", label: "Home", icon: House },
  { id: "chats", label: "Chats", icon: MessagesSquare },
];
const TAIL: readonly Tab[] = [
  { id: "attention", label: "Needs attention", short: "Attention", icon: BellRing },
  { id: "you", label: "You", icon: UserRound },
];

/** The tabs, with the first listed view between Chats and Needs attention; the rest stay on Home. */
export function tabsFor(view?: { id: string; label: string }): Tab[] {
  return [...HEAD, ...(view ? [{ id: `view:${view.id}` as const, label: view.label, icon: LayoutGrid }] : []), ...TAIL];
}

/** The tab a route sits under: settings under You, the tabbed view under its tab, other views under Home. */
export function tabOf({ view, viewId }: Pick<Route, "view" | "viewId">, tabbed?: string): TabId {
  if (view === "settings") return "you";
  if (view === "contrib") return viewId && viewId === tabbed ? `view:${viewId}` : "home";
  if (view === "chat") return "chats";
  return view satisfies Exclude<View, "settings" | "contrib" | "chat">;
}

const testIdOf = (id: TabId) => (id.startsWith("view:") ? `tab-view-${id.slice(5)}` : `tab-${id}`);

function select(id: TabId) {
  if (id.startsWith("view:")) viewStore.openView(id.slice(5));
  else viewStore.set(id as View);
}

export function BottomTabBarView({ tabs, current, waiting }: { tabs: readonly Tab[]; current: TabId; waiting: number }) {
  return (
    <nav
      data-testid="tab-bar"
      aria-label="Main"
      className="flex shrink-0 border-t bg-header pb-[env(safe-area-inset-bottom)]"
    >
      {tabs.map(({ id, label, short, icon: Icon }) => (
        <button
          key={id}
          type="button"
          data-testid={testIdOf(id)}
          aria-current={current === id ? "page" : undefined}
          onClick={() => select(id)}
          className={cn(
            "relative flex min-h-14 flex-1 flex-col items-center justify-center gap-0.5 text-[11px] text-muted-foreground",
            current === id && "font-semibold text-foreground",
          )}
        >
          <span className="relative">
            <Icon className="size-5" aria-hidden />
            {id === "attention" && waiting > 0 && (
              <Counter data-testid="tab-attention-count" alert className="absolute -top-1.5 left-3 min-w-4 px-1 text-[10px] leading-4">
                {waiting > 99 ? "99+" : waiting}
              </Counter>
            )}
          </span>
          {tabs.length > 4 && short ? (
            <>
              <span aria-hidden>{short}</span>
              <span className="sr-only">{label}</span>
            </>
          ) : (
            label
          )}
        </button>
      ))}
    </nav>
  );
}

export function BottomTabBar() {
  const route = useRoute();
  const waiting = attentionCount(useAttention());
  const [first] = navViews(contribViews());
  const tabbed = first && { id: first[0], label: first[1].label };
  return <BottomTabBarView tabs={tabsFor(tabbed)} current={tabOf(route, tabbed?.id)} waiting={waiting} />;
}
