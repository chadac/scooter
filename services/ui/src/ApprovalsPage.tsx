/**
 * The Approvals page: every pending request the user owns or may decide, across
 * conversations. "Needs you" holds other people's requests; "Your conversations" holds
 * the user's own. A private conversation shows only its title and the agent's task
 * summary, and only its owner can open it.
 */

import { useMemo, useState } from "react";
import { ChevronDown, ChevronRight, Lock, ShieldCheck } from "lucide-react";

import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { cn } from "@/lib/utils";
import {
  DEFAULT_OPTIONS,
  answerInboxRequest,
  approvalInbox,
  groupInbox,
  useApprovalInbox,
  type InboxOption,
  type InboxRequest,
} from "./approvalInbox.js";
import { openInChat } from "./contrib/views.js";

/** "3m", "2h", "4d": how long ago, or how long until, `ms` from now. */
export function shortSpan(ms: number): string {
  const m = Math.max(0, Math.round(Math.abs(ms) / 60_000));
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h` : `${Math.round(h / 24)}d`;
}

/** Expiry within this is shown in red. */
const SOON_MS = 15 * 60_000;

export function matches(r: InboxRequest, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return [r.message, r.summary, r.owner, r.ownerName, r.ownerEmail, r.contrib, r.conversation?.title]
    .some((s) => s?.toLowerCase().includes(q));
}

export function ApprovalsPage() {
  const inbox = useApprovalInbox();
  const [query, setQuery] = useState("");
  const { needsYou, yours } = useMemo(
    () => groupInbox(inbox.requests.filter((r) => matches(r, query))),
    [inbox.requests, query],
  );
  return (
    <div className="h-full overflow-y-auto" data-testid="approvals-page">
      <div className="mx-auto max-w-4xl px-4 py-6 desk:px-8">
        <h1 className="text-xl font-semibold">Approvals</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Requests waiting on a decision. Requests from private conversations show only their task summary; the
          conversations themselves stay private.
        </p>
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Filter by owner, conversation or request"
          aria-label="Filter approvals"
          className="mt-4 h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
        />
        {inbox.error && <p className="mt-3 text-sm text-destructive">{inbox.error}</p>}
        {inbox.unavailable.length > 0 && (
          <p className="mt-3 text-sm text-muted-foreground" data-testid="approvals-unavailable">
            Couldn't reach {inbox.unavailable.join(", ")}; their requests may be missing.
          </p>
        )}
        {!inbox.loaded ? null : needsYou.length + yours.length === 0 ? (
          <EmptyState
            className="mt-10"
            icon={<ShieldCheck className="size-8" />}
            title={query ? "No matching requests" : "Nothing waiting on you"}
            description={query ? undefined : "Requests you can approve, and those raised in your conversations, show up here."}
          />
        ) : (
          <>
            <Group title="Needs you" hint="You are a named approver" rows={needsYou} testId="approvals-needs-you" />
            <Group title="Your conversations" hint="Raised by your agents" rows={yours} testId="approvals-yours" />
          </>
        )}
      </div>
    </div>
  );
}

export function GroupHeading({ title, hint, count }: { title: string; hint: string; count: number }) {
  return (
    <h2 className="mb-2 flex items-baseline gap-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
      {title}
      <span className="rounded-full bg-muted px-1.5 text-foreground">{count}</span>
      <span className="font-normal normal-case tracking-normal">{hint}</span>
    </h2>
  );
}

function Group({ title, hint, rows, testId }: { title: string; hint: string; rows: InboxRequest[]; testId: string }) {
  if (rows.length === 0) return null;
  return (
    <section className="mt-6" data-testid={testId}>
      <GroupHeading title={title} hint={hint} count={rows.length} />
      <ul className="flex flex-col gap-2">
        {rows.map((r) => (
          <ApprovalRow key={`${r.contrib}/${r.requestId}`} req={r} />
        ))}
      </ul>
    </section>
  );
}

/** One request and its answers; `nested` leaves out its conversation. */
export function ApprovalRow({ req, nested = false }: { req: InboxRequest; nested?: boolean }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const now = Date.now();
  const soon = req.expiresAt !== null && req.expiresAt - now < SOON_MS;
  const conv = req.conversation;
  const isPrivate = conv?.visibility === "private";
  // Others can't open a private conversation, so don't offer a link that would refuse them.
  const canOpen = conv && (!isPrivate || req.mine);

  const answer = async (o: InboxOption) => {
    setBusy(o.optionId);
    setError(null);
    const err = await answerInboxRequest(req, o.optionId);
    setBusy(null);
    if (err) {
      setError(err);
      void approvalInbox.refresh();
      return;
    }
    approvalInbox.remove(req.requestId);
  };

  return (
    <li className="rounded-lg border bg-card" data-testid="approval-row" data-request-id={req.requestId}>
      <div className="flex flex-col gap-3 p-3 desk:flex-row desk:items-start">
        <div className="min-w-0 flex-1">
          <div className="flex items-start gap-2">
            <span className="mt-0.5 shrink-0 rounded bg-muted px-1.5 text-xs text-muted-foreground">{req.contrib}</span>
            <p className="min-w-0 whitespace-pre-wrap break-words text-sm">{req.message}</p>
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            {!nested && (
              <span title={req.ownerEmail ?? req.owner}>{req.mine ? "You" : (req.ownerName ?? req.ownerEmail ?? req.owner)}</span>
            )}
            {!nested && isPrivate && (
              <span className="inline-flex items-center gap-1 rounded bg-muted px-1.5 text-foreground">
                <Lock className="size-3" aria-hidden /> Private
              </span>
            )}
            {!nested &&
              conv &&
              (canOpen ? (
                <button type="button" className="underline-offset-2 hover:underline" onClick={() => openInChat(conv.id)}>
                  “{conv.title}”
                </button>
              ) : (
                <span>“{conv.title}”</span>
              ))}
            {!nested && conv?.origin && <span>{conv.origin}</span>}
            <span>
              Waiting {shortSpan(now - req.createdAt)}
              {req.expiresAt !== null && (
                <>
                  {" · "}
                  <span className={cn(soon && "text-destructive")}>expires in {shortSpan(req.expiresAt - now)}</span>
                </>
              )}
            </span>
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2 desk:w-44 desk:flex-col desk:items-stretch">
          {req.canDecide ? (
            (req.options ?? DEFAULT_OPTIONS).map((o, i) => (
              <Button
                key={o.optionId}
                size="sm"
                variant={i === 0 && !o.kind.startsWith("reject") ? "default" : "outline"}
                className={cn(o.kind.startsWith("reject") && "text-destructive")}
                disabled={busy !== null}
                onClick={() => void answer(o)}
              >
                {busy === o.optionId ? "…" : o.name}
              </Button>
            ))
          ) : (
            <span className="text-xs text-muted-foreground">Waiting on an approver</span>
          )}
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
            className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
          >
            {open ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
            {open ? "Hide details" : "Details"}
          </button>
        </div>
      </div>
      {error && <p className="px-3 pb-3 text-sm text-destructive">{error}</p>}
      {open && (
        <dl className="grid grid-cols-[8rem_1fr] gap-x-3 gap-y-2 border-t bg-muted/30 p-3 text-sm">
          <dt className="text-muted-foreground">{req.mine ? "Approvers see" : "Task summary"}</dt>
          <dd className="whitespace-pre-wrap">{req.summary ?? <span className="text-muted-foreground">No summary given; only the title above.</span>}</dd>
          {isPrivate && !req.mine && (
            <dd className="col-span-2 inline-flex items-center gap-1.5 text-xs text-muted-foreground">
              <Lock className="size-3" aria-hidden /> Private: only {req.ownerName ?? req.owner} can open this conversation.
            </dd>
          )}
        </dl>
      )}
    </li>
  );
}
