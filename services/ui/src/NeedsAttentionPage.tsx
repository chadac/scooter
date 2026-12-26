/**
 * The Needs attention page: everything waiting on the user, longest-waiting first. "Needs
 * you" holds others' requests they may decide; "Your conversations" holds their own
 * conversations waiting on a question or approval, each with its pending requests inline.
 */

import { useState } from "react";
import { BellRing, Lock } from "lucide-react";

import { EmptyState } from "@/components/ui/empty-state";
import { useApprovalInbox, type InboxRequest } from "./approvalInbox.js";
import { ApprovalRow, GroupHeading, matches as matchesRequest, shortSpan } from "./ApprovalRow.js";
import { useAttention, type AttentionEntry } from "./attention.js";
import { StatusDot } from "./Sidebar.js";
import { linkName, serverKeyOf, sessionLabel, sessionStore, type Session } from "./sessions.js";
import { viewStore } from "./view.js";

export function matches(s: Session, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return [s.title, s.origin, ...(s.links ?? []).map(linkName)].some((v) => v?.toLowerCase().includes(q));
}

function matchesEntry(e: AttentionEntry, query: string): boolean {
  return (e.session !== undefined && matches(e.session, query)) || e.requests.some((r) => matchesRequest(r, query));
}

export function NeedsAttentionPage() {
  const all = useAttention();
  const inbox = useApprovalInbox();
  const [query, setQuery] = useState("");
  const needsYou = all.needsYou.filter((r) => matchesRequest(r, query));
  const yours = all.yours.filter((e) => matchesEntry(e, query));
  return (
    <div className="h-full overflow-y-auto" data-testid="attention-page">
      <div className="mx-auto max-w-4xl px-4 py-6 desk:px-8 phone:py-3">
        <h1 className="text-xl font-semibold phone:sr-only">Needs attention</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Approvals waiting on you, and your conversations where the agent asked a question or is waiting on an
          approval.
        </p>
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Filter by title, owner, request or linked resource"
          aria-label="Filter conversations"
          className="mt-4 h-9 w-full rounded-md border border-input bg-background px-3 text-sm phone:h-11 phone:text-base"
        />
        {inbox.error && <p className="mt-3 text-sm text-destructive">{inbox.error}</p>}
        {inbox.unavailable.length > 0 && (
          <p className="mt-3 text-sm text-muted-foreground" data-testid="attention-unavailable">
            Couldn't reach {inbox.unavailable.join(", ")}; their requests may be missing.
          </p>
        )}
        {needsYou.length + yours.length === 0 ? (
          <EmptyState
            className="mt-10"
            icon={<BellRing className="size-8" />}
            title={query ? "No matching conversations" : "Nothing waiting on you"}
            description={query ? undefined : "Questions and approvals waiting on your answer show up here."}
          />
        ) : (
          <>
            {needsYou.length > 0 && (
              <section className="mt-6" data-testid="attention-needs-you">
                <GroupHeading title="Needs you" hint="You are a named approver" count={needsYou.length} />
                <ul className="flex flex-col gap-2">
                  {needsYou.map((r) => (
                    <ApprovalRow key={`${r.contrib}/${r.requestId}`} req={r} />
                  ))}
                </ul>
              </section>
            )}
            {yours.length > 0 && (
              <section className="mt-6" data-testid="attention-yours">
                <GroupHeading title="Your conversations" hint="Waiting on your answer" count={yours.length} />
                <ul className="flex flex-col gap-2">
                  {yours.map((e) =>
                    e.session ? (
                      <Row key={e.key} s={e.session} requests={e.requests} since={e.since} />
                    ) : (
                      // Its conversation isn't listed, so the requests stand alone.
                      e.requests.map((r) => <ApprovalRow key={`${r.contrib}/${r.requestId}`} req={r} />)
                    ),
                  )}
                </ul>
              </section>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function Row({ s, requests, since }: { s: Session; requests: InboxRequest[]; since: number }) {
  const open = () => {
    viewStore.set("chat");
    sessionStore.switchTo(s.id);
  };
  return (
    <li data-testid="attention-row" data-conversation-id={serverKeyOf(s)} className="flex flex-col gap-2">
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
            <span>Waiting {shortSpan(Date.now() - since)}</span>
          </span>
        </span>
      </button>
      {requests.length > 0 && (
        <ul className="ml-6 flex flex-col gap-2" data-testid="attention-approvals">
          {requests.map((r) => (
            <ApprovalRow key={`${r.contrib}/${r.requestId}`} req={r} nested />
          ))}
        </ul>
      )}
    </li>
  );
}
