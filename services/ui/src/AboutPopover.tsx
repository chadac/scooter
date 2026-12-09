/** The header's mark and wordmark, opening Scooter's version and source link. */

import { ExternalLink } from "lucide-react";
import { Popover } from "radix-ui";

import { SCOOTER_MARK } from "./brandMark.js";

/** The header brand, as a button; `wordmark` adds the name beside the mark. */
export function AboutPopover({ wordmark = false }: { wordmark?: boolean }) {
  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <button
          type="button"
          data-testid="about-trigger"
          aria-label="About Scooter"
          title="About Scooter"
          className="-mx-1 flex shrink-0 items-center gap-2 rounded px-1 py-0.5 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="text-[15px] leading-none" aria-hidden>{SCOOTER_MARK}</span>
          {/* The wordmark gives way below sm, so the title and its actions fit a phone header. */}
          {wordmark && <span className="hidden text-[13.5px] font-semibold tracking-tight sm:inline">scooter</span>}
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          data-testid="about-panel"
          align="start"
          sideOffset={6}
          className="z-50 flex flex-col gap-2 rounded-md border bg-popover p-3 text-sm text-popover-foreground shadow-md outline-none"
        >
          <AboutContent />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

/** The release (vite.config.ts stamps it from VERSION) and the repo. */
export function AboutContent({ version = import.meta.env.VITE_SCOOTER_VERSION ?? "dev" }: { version?: string }) {
  return (
    <>
      <p className="flex items-center gap-2 font-medium">
        <span aria-hidden>{SCOOTER_MARK}</span>
        Scooter <span data-testid="about-version" className="font-mono text-muted-foreground">v{version}</span>
      </p>
      <a
        data-testid="about-repo"
        href="https://github.com/chadac-me/scooter"
        target="_blank"
        rel="noreferrer"
        className="inline-flex items-center gap-1.5 text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
      >
        <ExternalLink aria-hidden className="size-3.5" />
        github.com/chadac-me/scooter
      </a>
    </>
  );
}
