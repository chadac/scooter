/**
 * You, after GitHub's profile tab: who is signed in, the theme mode and theme, every
 * settings tab by section (each opens its settings page, whose back button returns
 * here), and About.
 */

import type { ReactNode } from "react";
import {
  Bot,
  CalendarClock,
  ChevronRight,
  Palette,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  SunMoon,
  User,
  Users,
  Webhook,
  type LucideIcon,
} from "lucide-react";

import { Box } from "@/components/ui/box";
import { AboutContent } from "./AboutPopover.js";
import { ModeControl } from "./AppearanceSection.js";
import { useSettingsTabList } from "./SettingsPage.js";
import { useCurrentUser } from "./sessions.js";
import { activeTheme, useThemeState } from "./theme.js";
import { settingsSections, viewStore, type TabRow } from "./view.js";

const TAB_ICONS: Record<string, LucideIcon> = {
  appearance: Palette,
  skills: Sparkles,
  hooks: Webhook,
  tasks: CalendarClock,
  claude: Bot,
  users: Users,
  roles: ShieldCheck,
};

const ROW = "flex min-h-12 w-full items-center gap-3 px-4 py-2 text-left text-sm";

function Heading({ id, children }: { id: string; children: ReactNode }) {
  return (
    <h2 id={id} className="mb-2 px-1 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
      {children}
    </h2>
  );
}

function TabLink({ tab, detail }: { tab: TabRow; detail?: string }) {
  const Icon = TAB_ICONS[tab.id] ?? SlidersHorizontal;
  return (
    <li>
      <button
        type="button"
        data-testid={`you-tab-${tab.id}`}
        onClick={() => viewStore.setTab(tab.id)}
        className={`${ROW} hover:bg-accent/60 focus-visible:bg-accent focus-visible:outline-none`}
      >
        <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 flex-1 truncate">{tab.label}</span>
        {detail && <span className="shrink-0 truncate text-muted-foreground">{detail}</span>}
        <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      </button>
    </li>
  );
}

export function YouPage() {
  const user = useCurrentUser();
  const { tabs } = useSettingsTabList();
  const theme = activeTheme(useThemeState());
  const label = user.anonymous ? undefined : user.email || user.id || undefined;
  const initial = label?.replace(/^[^a-z0-9]+/i, "")[0]?.toUpperCase();
  return (
    <div data-testid="you-page" className="h-full overflow-y-auto">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-6 px-4 py-4 sm:py-6">
        <h1 className="sr-only">You</h1>
        <div className="flex items-center gap-3 px-1">
          <span
            aria-hidden
            className="flex size-14 shrink-0 items-center justify-center rounded-full border bg-card text-xl font-semibold"
          >
            {initial ?? <User className="size-6 text-muted-foreground" />}
          </span>
          <div className="min-w-0">
            <div data-testid="you-identity" className="truncate text-lg font-semibold" title={label}>
              {label ?? "Not signed in"}
            </div>
            {label && user.email && user.id && user.email !== user.id && (
              <div className="truncate text-sm text-muted-foreground">{user.id}</div>
            )}
          </div>
        </div>

        {settingsSections(tabs).map((s) => (
          <section key={s.id} aria-labelledby={`you-section-${s.id}`} data-testid={`you-section-${s.id}`}>
            <Heading id={`you-section-${s.id}`}>{s.label}</Heading>
            <Box>
              <ul className="divide-y">
                {/* The mode is one tap here, as GitHub's profile tab keeps it; the theme opens its tab. */}
                {s.id === "appearance" && (
                  <li className={ROW}>
                    <SunMoon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                    <span className="flex-1">Mode</span>
                    <ModeControl testIdPrefix="you-theme-mode" />
                  </li>
                )}
                {s.tabs.map((t) => (
                  <TabLink key={t.id} tab={t} detail={t.id === "appearance" ? theme.name : undefined} />
                ))}
              </ul>
            </Box>
          </section>
        ))}

        <section aria-labelledby="you-about-title">
          <Heading id="you-about-title">About</Heading>
          <Box data-testid="you-about" className="flex flex-col gap-2 px-4 py-3 text-sm">
            <AboutContent />
          </Box>
        </section>
      </div>
    </div>
  );
}
