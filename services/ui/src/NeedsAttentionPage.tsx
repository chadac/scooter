/**
 * The Needs attention page: every conversation of the user's where the agent is waiting on
 * them, a question or an approval, longest-waiting first. The sidebar marks these with "!".
 */

import { useMemo, useState } from "react";
import { BellRing, Lock } from "lucide-react";

import { EmptyState } from "@/components/ui/empty-state";
import { shortSpan } from "./ApprovalsPage.js";
import { StatusDot } from "./Sidebar.js";
import { linkName, needsAttention, sessionLabel, sessionStore, useSessions, type Session } from "./sessions.js";
import { viewStore } from "./view.js";

export function matches(s: Session, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return [s.title, s.origin, ...(s.links ?? []).map(linkName)].some((v) => v?.toLowerCase().includes(q));
}

export function NeedsAttentionPage() {
  const state = useSessions();
  const [query, setQuery] = useState("");
  const rows = useMemo(() => needsAttention(state).filter((s) => matches(s, query)), [state, query]);
  return (
    <div className="h-full overflow-y-auto" data-testid="attention-page">
      <div className="mx-auto max-w-4xl px-4 py-6 desk:px-8">
        <h1 className="text-xl font-semibold">Needs attention</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Your conversations where the agent asked a question or is waiting on an approval.
        </p>
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Filter by title or linked resource"
          aria-label="Filter conversations"
          className="mt-4 h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
        />
        {rows.length === 0 ? (
          <EmptyState
            className="mt-10"
            icon={<BellRing className="size-8" />}
            title={query ? "No matching conversations" : "Nothing waiting on you"}
            description={query ? undefined : "Conversations where the agent needs your answer show up here."}
          />
        ) : (
          <ul className="mt-6 flex flex-col gap-2">
            {rows.map((s) => (
              <Row key={s.id} s={s} />
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

function Row({ s }: { s: Session }) {
  const open = () => {
    viewStore.set("chat");
    sessionStore.switchTo(s.id);
  };
  return (
    <li data-testid="attention-row" data-conversation-id={s.serverId ?? s.id}>
      <button
        type="button"
        onClick={open}
        className="flex w-full items-start gap-3 rounded-lg border bg-card p-3 text-left hover:bg-accent"
      >
        <span className="mt-1 flex shrink-0">
          <StatusDot dot="question" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium">{sessionLabel(s, "title")}</span>
          <span className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            {s.visibility === "private" && (
              <span className="inline-flex items-center gap-1 rounded bg-muted px-1.5 text-foreground">
                <Lock className="size-3" aria-hidden /> Private
              </span>
            )}
            {s.kind === "subagent" && <span>Subagent</span>}
            {s.links?.slice(0, 3).map((l) => (
              <span key={`${l.source}:${l.url ?? linkName(l)}`}>{linkName(l)}</span>
            ))}
            {s.origin && <span>{s.origin}</span>}
            <span>Waiting {shortSpan(Date.now() - (s.awaitingInputAt ?? Date.now()))}</span>
          </span>
        </span>
      </button>
    </li>
  );
}
