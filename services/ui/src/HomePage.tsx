/**
 * Home, after GitHub's: a search field that opens Chats with the query, then "My work"
 * (Conversations, Needs attention, each listed view, Starred), the starred conversations
 * and the recent ones. The phone's landing screen; on wider screens it fills the content
 * column, as GitHub's dashboard does.
 */

import type { ReactNode } from "react";
import { BellRing, ChevronRight, LayoutGrid, MessagesSquare, Search, Star, type LucideIcon } from "lucide-react";

import { Box } from "@/components/ui/box";
import { Counter } from "@/components/ui/underline-nav";
import { cn } from "@/lib/utils";
import { attentionCount, useAttention } from "./attention.js";
import { contribViews } from "./contribManifest.js";
import { StatusDot, ago } from "./Sidebar.js";
import { navViews } from "./SidebarNav.js";
import { isDraft, sessionLabel, sessionStore, turnDot, useSessions, visibleSessions, type Session } from "./sessions.js";
import { viewStore } from "./view.js";

const RECENT = 8;
const STARRED = 5;

/** The coloured square behind a My work icon, as on GitHub. */
const TILE = "flex size-7 shrink-0 items-center justify-center rounded-md text-white [&_svg]:size-4";

function WorkRow({
  id,
  icon: Icon,
  tile,
  label,
  count,
  onClick,
}: {
  id: string;
  icon: LucideIcon;
  tile: string;
  label: string;
  count?: number;
  onClick: () => void;
}) {
  return (
    <li>
      <button
        type="button"
        data-testid={`home-work-${id}`}
        onClick={onClick}
        className="flex min-h-12 w-full items-center gap-3 px-3 py-2 text-left text-sm hover:bg-accent/60 focus-visible:bg-accent focus-visible:outline-none"
      >
        <span className={cn(TILE, tile)} aria-hidden>
          <Icon />
        </span>
        <span className="min-w-0 flex-1 truncate font-medium">{label}</span>
        {count !== undefined && count > 0 && <Counter data-testid={`home-work-${id}-count`}>{count}</Counter>}
        <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      </button>
    </li>
  );
}

/** Contrib views take the chart palette in nav order. */
const VIEW_TILES = ["bg-chart-2", "bg-chart-3", "bg-chart-4", "bg-chart-5"];

function open(s: Session) {
  sessionStore.switchTo(s.id);
  viewStore.set("chat");
}

/** A conversation row: status dot, title, how long ago it was active. */
function ConversationRow({ s, testId, now }: { s: Session; testId: string; now: number }) {
  const dot = turnDot(s);
  return (
    <li>
      <button
        type="button"
        data-testid={testId}
        data-conversation-id={s.serverId ?? s.id}
        onClick={() => open(s)}
        className="flex min-h-11 w-full items-center gap-3 px-3 py-2 text-left text-sm hover:bg-accent/60 focus-visible:bg-accent focus-visible:outline-none"
      >
        <span className="flex size-4 shrink-0 items-center justify-center">
          {dot ? <StatusDot dot={dot} /> : <MessagesSquare className="size-4 text-muted-foreground" aria-hidden />}
        </span>
        <span className="min-w-0 flex-1 truncate">{sessionLabel(s, "title")}</span>
        {s.starred && testId !== "home-starred-row" && <Star className="size-3.5 shrink-0 fill-current text-warning" aria-label="Starred" />}
        <time className="shrink-0 text-xs text-muted-foreground" dateTime={new Date(s.lastActivityAt).toISOString()}>
          {ago(s.lastActivityAt, now)}
        </time>
      </button>
    </li>
  );
}

function Section({ id, title, action, children }: { id: string; title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section aria-labelledby={`home-${id}-title`}>
      <div className="mb-2 flex items-center">
        <h2 id={`home-${id}-title`} className="flex-1 text-base font-semibold">
          {title}
        </h2>
        {action}
      </div>
      {children}
    </section>
  );
}

function Empty({ testId, children }: { testId: string; children: ReactNode }) {
  return (
    <Box data-testid={testId} className="px-3 py-6 text-center text-sm text-muted-foreground">
      {children}
    </Box>
  );
}

export function HomePage({ now = Date.now() }: { now?: number }) {
  const state = useSessions();
  const waiting = attentionCount(useAttention());
  // Subagents sit under their parent in Chats, and an unsent draft is not work yet.
  const mine = visibleSessions(state).filter((s) => !s.parentId && !isDraft(s));
  const byRecent = [...mine].sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  const starred = byRecent.filter((s) => s.starred);
  const recent = byRecent.slice(0, RECENT);
  const views = navViews(contribViews());
  const showChats = () => viewStore.set("chats");
  return (
    <div data-testid="home-page" className="h-full overflow-y-auto">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-6 px-4 py-4 sm:py-6">
        <h1 className="sr-only">Home</h1>
        <label className="relative flex items-center">
          <Search className="pointer-events-none absolute start-3 size-4 text-muted-foreground" aria-hidden />
          <input
            data-testid="home-search"
            type="search"
            placeholder="Search conversations"
            aria-label="Search conversations"
            defaultValue=""
            onChange={(e) => {
              sessionStore.setQuery(e.target.value);
              showChats();
            }}
            className="h-10 w-full rounded-md border border-input bg-muted/40 ps-9 pe-3 text-base outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 sm:h-9 sm:text-sm"
          />
        </label>

        <Section id="work" title="My work">
          <Box>
            <ul className="divide-y" data-testid="home-work">
              <WorkRow id="chats" icon={MessagesSquare} tile="bg-brand" label="Conversations" count={mine.length} onClick={showChats} />
              <WorkRow
                id="attention"
                icon={BellRing}
                tile="bg-status-question"
                label="Needs attention"
                count={waiting}
                onClick={() => viewStore.set("attention")}
              />
              {views.map(([id, v], i) => (
                <WorkRow
                  key={id}
                  id={id}
                  icon={LayoutGrid}
                  tile={VIEW_TILES[i % VIEW_TILES.length]}
                  label={v.label}
                  onClick={() => viewStore.openView(id)}
                />
              ))}
              {starred.length > 0 && (
                <WorkRow id="starred" icon={Star} tile="bg-warning" label="Starred" count={starred.length} onClick={showChats} />
              )}
            </ul>
          </Box>
        </Section>

        <Section
          id="starred"
          title="Starred"
          action={
            starred.length > STARRED ? (
              <button type="button" onClick={showChats} className="text-sm text-brand hover:underline">
                See all
              </button>
            ) : undefined
          }
        >
          {starred.length === 0 ? (
            <Empty testId="home-starred-empty">Star a conversation to keep it here.</Empty>
          ) : (
            <Box>
              <ul data-testid="home-starred" className="divide-y">
                {starred.slice(0, STARRED).map((s) => (
                  <ConversationRow key={s.id} s={s} testId="home-starred-row" now={now} />
                ))}
              </ul>
            </Box>
          )}
        </Section>

        <Section
          id="recent"
          title="Recent"
          action={
            <button type="button" data-testid="home-recent-all" onClick={showChats} className="text-sm text-brand hover:underline">
              See all
            </button>
          }
        >
          {recent.length === 0 ? (
            <Empty testId="home-recent-empty">No conversations yet. Start one from Chats.</Empty>
          ) : (
            <Box>
              <ul data-testid="home-recent" className="divide-y">
                {recent.map((s) => (
                  <ConversationRow key={s.id} s={s} testId="home-recent-row" now={now} />
                ))}
              </ul>
            </Box>
          )}
        </Section>
      </div>
    </div>
  );
}
