/**
 * Primer's UnderlineNav: a row of tabs, the open one underlined in the brand colour, each
 * with an optional Counter. The tab list is a `tablist`; items are `tab`s.
 */
import * as React from "react";

import { cn } from "@/lib/utils";

function UnderlineNav({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div role="tablist" data-slot="underline-nav" className={cn("flex items-stretch gap-1 border-b px-2", className)} {...props} />;
}

interface UnderlineNavItemProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  active: boolean;
  icon?: React.ReactNode;
  count?: number;
  /** Draw the count as an alert, not a neutral counter. */
  alert?: boolean;
}

function UnderlineNavItem({ className, active, icon, count, alert, children, ...props }: UnderlineNavItemProps) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      data-slot="underline-nav-item"
      className={cn(
        "relative flex items-center gap-2 rounded-md px-2 py-2 text-sm whitespace-nowrap outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring",
        // The underline sits on the nav's border, so it is a pseudo-element, not a border.
        "after:absolute after:inset-x-2 after:-bottom-px after:h-0.5 after:rounded-full after:bg-transparent",
        active ? "font-semibold text-foreground after:bg-brand" : "text-muted-foreground",
        className,
      )}
      {...props}
    >
      {icon && (
        <span className="flex shrink-0 items-center [&_svg]:size-4" aria-hidden>
          {icon}
        </span>
      )}
      {children}
      {count !== undefined && count > 0 && <Counter alert={alert}>{count}</Counter>}
    </button>
  );
}

/** Primer's Counter: a small rounded count beside a label. */
function Counter({ className, alert, ...props }: React.HTMLAttributes<HTMLSpanElement> & { alert?: boolean }) {
  return (
    <span
      data-slot="counter"
      data-alert={alert ? "true" : undefined}
      className={cn(
        "inline-flex min-w-5 items-center justify-center rounded-full px-1.5 text-xs leading-[18px] tabular-nums",
        alert ? "bg-destructive font-semibold text-white" : "bg-foreground/10 font-medium text-foreground",
        className,
      )}
      {...props}
    />
  );
}

export { Counter, UnderlineNav, UnderlineNavItem };
