/**
 * The header below `desk`, after GitHub's app. Every page but Home has Back and Home; a
 * conversation adds its title (which opens its actions) and the Session sheet's button,
 * other pages their name. Home shows the wordmark.
 */

import { ChevronLeft, House } from "lucide-react";

import { AboutPopover } from "./AboutPopover.js";
import { HeaderConversationTitle } from "./HeaderConversationTitle.js";
import { useApprovalInterrupts } from "./InterruptPanel.js";
import { mobileNav, useDrawer } from "./mobileNav.js";
import { useRoute, viewStore } from "./view.js";
import { Button } from "@/components/ui/button";

/** The way into the right panel's sheet, counting pending approvals. */
function SessionButton({ open }: { open: boolean }) {
  const waiting = useApprovalInterrupts().interrupts.length;
  return (
    <Button
      data-testid="mobile-panel-open"
      variant="outline"
      size="sm"
      aria-label={waiting > 0 ? `Session (${waiting} pending approvals)` : "Session"}
      aria-expanded={open}
      aria-haspopup="dialog"
      onClick={() => mobileNav.toggle("panel")}
      className="-mr-1 h-9 gap-1.5 px-2.5"
    >
      Session
      {waiting > 0 && (
        <span
          data-testid="mobile-panel-open-count"
          className="inline-flex min-w-5 items-center justify-center rounded-full bg-destructive px-1.5 text-xs font-semibold text-white dark:bg-destructive/60"
        >
          {waiting > 99 ? "99+" : waiting}
        </span>
      )}
    </Button>
  );
}

/** Back to the previous page, or Home when the app has none (a deep link). */
export function BackButton({ label = "Back", onClick }: { label?: string; onClick?: () => void }) {
  return (
    <Button
      data-testid="mobile-nav-open"
      variant="ghost"
      size="icon-sm"
      aria-label={label}
      title={label}
      onClick={onClick ?? (() => viewStore.back())}
      className="-ml-2 size-10 shrink-0 text-muted-foreground"
    >
      <ChevronLeft />
    </Button>
  );
}

/** Straight to Home, from any page. */
export function HomeButton() {
  return (
    <Button
      data-testid="header-home"
      variant="ghost"
      size="icon-sm"
      aria-label="Home"
      title="Home"
      onClick={() => viewStore.set("home")}
      className="size-10 shrink-0 text-muted-foreground"
    >
      <House />
    </Button>
  );
}

/** `label` names a non-chat page; without one, it is the open conversation's header. */
export function PhoneHeader({ label }: { label?: string }) {
  const chat = label === undefined;
  const home = useRoute().view === "home";
  const drawer = useDrawer();
  return (
    <header data-testid="app-header" className="flex h-11 shrink-0 items-center gap-1 border-b bg-header px-3 text-sm">
      {home ? <AboutPopover wordmark /> : <BackButton />}
      <div className="flex min-w-0 flex-1 items-center gap-2 ps-1">
        {chat ? (
          <HeaderConversationTitle actions />
        ) : (
          <h1 data-testid="page-title" className="min-w-0 truncate text-sm font-semibold">
            {label}
          </h1>
        )}
      </div>
      {!home && <HomeButton />}
      {chat && <SessionButton open={drawer === "panel"} />}
    </header>
  );
}
