/**
 * Interrupt panel: renders the agent's pending option/permission requests and resumes
 * the run with the user's pick, in two views of the same request.
 *
 * - brief: the Approvals-tab card (InterruptList), narrow, enough for the common case.
 * - detail: the central column (ApprovalDetail), opened from a card's "Details", with
 *   room for the whole request, e.g. an AWS grant's full permission set.
 *
 * The agent-host pauses a run with an AG-UI interrupt (RUN_FINISHED outcome
 * "interrupt") that rides the per-conversation integrity log, so pending interrupts
 * are read and answered through the IntegrityAgent (useConversationInterrupts), not
 * the runtime's interrupt API. The answer is a POST /agui with resume[], and the
 * continuation streams back through the same log. Each interrupt's metadata.options
 * carries { optionId, name, kind } choices.
 */

import { useEffect, useState } from "react";
import { ArrowLeft, ChevronLeft, ChevronRight } from "lucide-react";
import { createPortal } from "react-dom";
import { hasId, type MaybeConversationId } from "./conversation.js";

import { useConversationInterrupts } from "./RuntimeProvider.js";
import type { PendingInterrupt } from "./integrityAgent.js";
import { contribApprovals, contribInterruptRenderers } from "./contribManifest.js";
import type { ContribApproval } from "./contribTypes.js";
import { ContribInterruptCard } from "./contribInterrupts.js";
import { approvalFocus, pruneApprovals, RequestIdContext, useFocusedApproval } from "./approvalFocus.js";
import type { ApprovalView, BlockedOption, InterruptOption } from "./contrib/sdk.js";
import { SourceBadge, sourceLabel } from "./sourceIcon.js";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export function optionsOf(intr: PendingInterrupt): InterruptOption[] {
  const raw = intr.metadata?.options;
  return Array.isArray(raw) ? (raw as InterruptOption[]) : [];
}

/** The request kind and data an interrupt carries for a contrib renderer, or undefined for a plain choice. */
export function requestOf(intr: PendingInterrupt): { kind: string; data: unknown } | undefined {
  const kind = intr.metadata?.kind;
  return typeof kind === "string" && kind ? { kind, data: intr.metadata?.data } : undefined;
}

/** Where the request's card is drawn. */
export function placementOf(intr: PendingInterrupt): "approvals" | "thread" | "overlay" {
  const kind = requestOf(intr)?.kind;
  return (kind && contribInterruptRenderers()[kind]?.placement) || "approvals";
}

/** Whether the request's card is drawn in the thread. */
export const inThread = (intr: PendingInterrupt): boolean => placementOf(intr) === "thread";

/** Whether the request's card is drawn over the app. */
export const inOverlay = (intr: PendingInterrupt): boolean => placementOf(intr) === "overlay";

/** The interrupts Approvals shows: neither thread nor overlay cards. */
export function useApprovalInterrupts(): ReturnType<typeof useConversationInterrupts> {
  const all = useConversationInterrupts();
  return { ...all, interrupts: all.interrupts.filter((i) => placementOf(i) === "approvals") };
}

/** The contrib name and requestId an approval interrupt carries in its metadata, or
 *  undefined for a non-approval interrupt (exported for unit testing). */
export function approvalOf(intr: PendingInterrupt): { contrib: string; requestId: string } | undefined {
  const m = intr.metadata;
  if (!m || typeof m.contrib !== "string" || !m.contrib) return undefined;
  return {
    contrib: m.contrib,
    requestId: typeof m.requestId === "string" ? m.requestId : intr.id,
  };
}

/** The contrib that owns an interrupt, for its brand row: the approval tag, else the kind's prefix. */
export function ownerOf(intr: PendingInterrupt): string | undefined {
  return approvalOf(intr)?.contrib ?? requestOf(intr)?.kind.split(".")[0];
}

/** Why a viewer may not approve, as the host reports it. */
const REASONS = ["not_pending", "already_approved", "not_eligible", "error"] as const;
type CanApproveReason = (typeof REASONS)[number];

/** The host's can-approve answer; `pending` is false once the request is gone. */
interface CanApprove {
  canApprove: boolean;
  pending: boolean;
  reason?: CanApproveReason;
}

// Shown instead of the contrib's admin wording when that is not why.
const ALREADY_TITLE = "You already approved this.";
const ALREADY_HINT = "It is waiting on other approvers.";
const ERROR_TITLE = "Couldn't check your approval rights.";
const ERROR_HINT = "Retrying in a few seconds.";

// How soon a can-approve check that errored is asked again.
const RETRY_MS = 5_000;

/** A request the contrib no longer has; hidden, not greyed. */
export function isGone(can: CanApprove | undefined): boolean {
  return !!can && (!can.pending || can.reason === "not_pending");
}

/** The option to grey and why; only an explicit no blocks. */
export function blockedFor(gating: ContribApproval | undefined, can: CanApprove | undefined): BlockedOption | undefined {
  if (!gating || !can || can.canApprove || isGone(can)) return undefined;
  const block = (title: string, hint: string) => ({ optionId: gating.gatedOption, title, hint });
  if (can.reason === "already_approved") return block(ALREADY_TITLE, ALREADY_HINT);
  if (can.reason === "error") return block(ERROR_TITLE, ERROR_HINT);
  return block(gating.blockedTitle, gating.blockedHint);
}

/**
 * Whether this viewer may approve an approval interrupt, asked live from the host;
 * undefined while loading or for a non-approval interrupt, which the caller treats
 * as allowed. A check that errored is retried.
 */
function useCanApprove(
  approval: { contrib: string; requestId: string } | undefined,
  conversationId: MaybeConversationId,
  baseUrl: string,
): CanApprove | undefined {
  const [can, setCan] = useState<CanApprove | undefined>(undefined);
  const [attempt, setAttempt] = useState(0);
  // Depend on the fields, not the object, which `approvalOf` rebuilds every render.
  const contrib = approval?.contrib;
  const requestId = approval?.requestId;
  useEffect(() => {
    if (!contrib || !requestId || !hasId(conversationId)) return;
    let cancelled = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const settle = (next: CanApprove) => {
      if (cancelled) return;
      setCan(next);
      if (next.reason === "error") retry = setTimeout(() => setAttempt((n) => n + 1), RETRY_MS);
    };
    fetch(
      `${baseUrl}/conversations/${encodeURIComponent(conversationId)}/approvals/${encodeURIComponent(contrib)}/${encodeURIComponent(requestId)}/can-approve`,
      { credentials: "include" },
    )
      .then((r) => (r.ok ? r.json() : { canApprove: false, reason: "error" }))
      .then((j: { canApprove?: boolean; pending?: boolean; reason?: string }) => {
        const reason = REASONS.find((r) => r === j.reason);
        settle({ canApprove: j.canApprove !== false, pending: j.pending !== false, ...(reason ? { reason } : {}) });
      })
      .catch(() => settle({ canApprove: false, pending: true, reason: "error" })); // fail closed → greyed
    return () => {
      cancelled = true;
      clearTimeout(retry);
    };
  }, [contrib, requestId, conversationId, baseUrl, attempt]);
  return can;
}

type Answer = (
  intr: PendingInterrupt,
  status: "resolved" | "cancelled",
  optionId?: string,
  result?: Record<string, unknown>,
) => void;

/** Resume wiring shared by both views: which request is sending, and how to answer one. */
function useAnswer(): { submitting: string | null; answer: Answer } {
  const { submitResume } = useConversationInterrupts();
  const [submitting, setSubmitting] = useState<string | null>(null);
  const answer: Answer = async (intr, status, optionId, result) => {
    setSubmitting(intr.id);
    try {
      await submitResume([
        { interruptId: intr.id, status, payload: optionId ? { optionId, ...(result ? { result } : {}) } : undefined },
      ]);
    } catch {
      // The banner shows failure; the card stays pending for retry.
    } finally {
      setSubmitting(null);
    }
  };
  return { submitting, answer };
}

/** The core card for a request no contrib draws: its message plus option buttons. */
function PlainCard({
  intr,
  view,
  options,
  blocked,
  busy,
  choose,
  dismiss,
}: {
  intr: PendingInterrupt;
  view: ApprovalView;
  options: InterruptOption[];
  blocked?: BlockedOption;
  busy: boolean;
  choose: (optionId: string) => void;
  dismiss: () => void;
}) {
  const detail = view === "detail";
  const buttons = (
    <div className={cn("flex gap-2", detail ? "flex-row-reverse flex-wrap justify-start" : "flex-col")}>
      {options.map((o) => {
        const isBlocked = blocked?.optionId === o.optionId;
        return (
          <Button
            key={o.optionId}
            variant={detail && o.kind.startsWith("allow") ? "default" : "outline"}
            size="sm"
            disabled={busy || isBlocked}
            data-testid="interrupt-option"
            data-option-id={o.optionId}
            data-blocked={isBlocked ? "true" : undefined}
            title={isBlocked ? blocked?.title : undefined}
            className={cn("phone:h-11 phone:px-4", isBlocked && "cursor-not-allowed")}
            onClick={() => !isBlocked && choose(o.optionId)}
          >
            {o.name}
          </Button>
        );
      })}
      {/* An explicit dismiss is always offered. */}
      <Button
        variant="ghost"
        size="sm"
        disabled={busy}
        data-testid="interrupt-cancel"
        className={cn("text-muted-foreground phone:h-11", detail && "mr-auto")}
        onClick={dismiss}
      >
        Dismiss
      </Button>
    </div>
  );
  const hint = blocked && (
    <p className="text-xs text-muted-foreground" data-testid="interrupt-approve-hint">
      {blocked.hint}
    </p>
  );

  if (!detail) {
    return (
      <div className="rounded-lg border bg-muted/40 p-3" data-testid="interrupt-request">
        {intr.message && (
          <p className="mb-3 line-clamp-6 whitespace-pre-wrap text-sm" data-testid="interrupt-message">
            {intr.message}
          </p>
        )}
        {buttons}
        {hint && <div className="mt-2">{hint}</div>}
      </div>
    );
  }

  // Everything but the options, which the buttons already show.
  const { options: _options, ...rest } = intr.metadata ?? {};
  return (
    <div className="flex flex-col gap-5" data-testid="interrupt-request">
      {intr.message && (
        <p className="whitespace-pre-wrap text-base leading-relaxed" data-testid="interrupt-message">
          {intr.message}
        </p>
      )}
      {intr.toolCallId && (
        <p className="text-xs text-muted-foreground">
          Tool call <code className="font-mono">{intr.toolCallId}</code>
        </p>
      )}
      {Object.keys(rest).length > 0 && (
        <details className="rounded-md border bg-muted/30 px-3 py-2 text-sm">
          <summary className="cursor-pointer select-none">Raw request</summary>
          <pre className="mt-2 max-h-96 overflow-auto font-mono text-xs">{JSON.stringify(rest, null, 2)}</pre>
        </details>
      )}
      <div className="sticky bottom-0 -mx-1 flex flex-col gap-2 border-t bg-background px-1 pb-1 pt-3">
        {hint}
        {buttons}
      </div>
    </div>
  );
}

/**
 * One pending request in either view: its contrib's renderer when it has one, else the
 * core card. Owns the per-viewer gating, so both views grey the same option.
 */
function InterruptView({
  intr,
  view,
  busy,
  answer,
  conversationId,
  baseUrl,
  onlyIfAllowed = false,
}: {
  intr: PendingInterrupt;
  view: ApprovalView;
  busy: boolean;
  answer: Answer;
  /** Undefined before the server creates the conversation. */
  conversationId: MaybeConversationId;
  baseUrl: string;
  /** Draw nothing until the host says this viewer may answer. */
  onlyIfAllowed?: boolean;
}) {
  const options = optionsOf(intr);
  const approval = approvalOf(intr);
  const canApprove = useCanApprove(approval, conversationId, baseUrl);
  // A contrib absent from the manifest has no gating; greying is a courtesy, and the
  // broker remains the enforcement point.
  const gating = approval ? contribApprovals()[approval.contrib] : undefined;
  const blocked = blockedFor(gating, canApprove);
  // The host withdraws it too and tells the agent.
  if (isGone(canApprove)) return null;
  if (onlyIfAllowed && approval && canApprove?.canApprove !== true) return null;

  const choose = (optionId: string, result?: Record<string, unknown>) => {
    if (blocked?.optionId === optionId) return;
    answer(intr, "resolved", optionId, result);
  };
  const dismiss = () => answer(intr, "cancelled");

  const plain = (
    <PlainCard
      intr={intr}
      view={view}
      options={options}
      blocked={blocked}
      busy={busy}
      choose={choose}
      dismiss={dismiss}
    />
  );
  const request = requestOf(intr);
  const renderer = request && contribInterruptRenderers()[request.kind];
  // `resolve` answers with the first option, which carries a question-style result.
  const first = options[0]?.optionId;
  const body =
    !request || !renderer || !first ? (
      plain
    ) : (
      <ContribInterruptCard
        renderer={renderer}
        fallback={plain}
        props={{
          message: intr.message ?? "",
          data: request.data,
          view,
          busy,
          options,
          blocked,
          resolve: (result) => choose(first, result),
          choose,
          dismiss,
        }}
      />
    );
  return <RequestIdContext.Provider value={intr.id}>{body}</RequestIdContext.Provider>;
}

/**
 * The pending requests in their brief view plus the resume wiring, the content of the
 * Approvals tab (RightPanel owns the chrome). Keeps the `interrupt-panel` testid the
 * e2e specs select by, and renders nothing when no interrupt is pending.
 */
export function InterruptList() {
  const { interrupts: pending, conversationId, baseUrl, syncing } = useApprovalInterrupts();
  const { submitting, answer } = useAnswer();
  const focused = useFocusedApproval();

  if (pending.length === 0) return null;

  return (
    <div data-testid="interrupt-panel" aria-label="Pending approval requests">
      <p className="mb-3 text-xs text-muted-foreground">
        The agent is waiting on your decision to continue.
      </p>
      {pending.map((intr) => {
        const open = focused === intr.id;
        return (
          <div
            key={intr.id}
            className={cn("mb-3 last:mb-0", open && "rounded-lg ring-2 ring-primary/50 ring-offset-2 ring-offset-background")}
            data-testid="interrupt-brief"
            data-focused={open ? "true" : undefined}
          >
            <InterruptView
              intr={intr}
              view="brief"
              busy={submitting === intr.id || syncing}
              answer={answer}
              conversationId={conversationId}
              baseUrl={baseUrl}
            />
            <div className="mt-1 flex justify-end">
              <button
                type="button"
                data-testid="interrupt-open-detail"
                className="rounded px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground phone:h-11 phone:px-3"
                onClick={() => (open ? approvalFocus.close() : approvalFocus.open(intr.id))}
              >
                {open ? "Close details" : <>Details <ChevronRight className="inline size-3" aria-hidden /></>}
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** Thread-placed cards, drawn below the messages. */
export function ThreadInterrupts() {
  const { interrupts, conversationId, baseUrl, syncing } = useConversationInterrupts();
  const { submitting, answer } = useAnswer();
  const cards = interrupts.filter(inThread);
  if (cards.length === 0) return null;
  return (
    <div data-testid="thread-interrupts" className="flex flex-col gap-3">
      {cards.map((intr) => (
        <InterruptView
          key={intr.id}
          intr={intr}
          view="detail"
          busy={submitting === intr.id || syncing}
          answer={answer}
          conversationId={conversationId}
          baseUrl={baseUrl}
        />
      ))}
    </div>
  );
}

/** One line naming what a thread card asks: its question if the data has one, else its heading. */
export function openQuestionText(intr: PendingInterrupt): string {
  const data = requestOf(intr)?.data as { question?: unknown; questions?: Array<{ question?: unknown }> } | undefined;
  const q = typeof data?.question === "string" ? data.question : data?.questions?.[0]?.question;
  const text = typeof q === "string" && q.trim() ? q : (intr.message ?? "");
  return text.trim().split("\n")[0] ?? "";
}

/** A chip above the composer while a thread card is scrolled out of view; clicking it scrolls back. */
export function OpenQuestionChip() {
  const { interrupts } = useConversationInterrupts();
  const cards = interrupts.filter(inThread);
  const [hidden, setHidden] = useState(false);
  const open = cards.length > 0;

  useEffect(() => {
    if (!open) return;
    const el = document.querySelector('[data-testid="thread-interrupts"]');
    if (!el) return;
    const io = new IntersectionObserver(([e]) => setHidden(!e?.isIntersecting), { threshold: 0.1 });
    io.observe(el);
    return () => io.disconnect();
  }, [open, cards.length]);

  if (!open || !hidden) return null;
  const text = openQuestionText(cards[0]!);
  return (
    <button
      type="button"
      data-testid="open-question-chip"
      onClick={() =>
        document.querySelector('[data-testid="thread-interrupts"]')?.scrollIntoView({ behavior: "smooth", block: "center" })
      }
      className="absolute -top-12 left-0 z-10 flex max-w-[40%] items-center gap-1.5 rounded-full border border-status-question/50 bg-background px-3 py-1.5 text-sm shadow-sm hover:bg-accent"
    >
      <span className="size-2 shrink-0 rounded-full bg-status-question" aria-hidden />
      <span className="shrink-0 font-medium">Open question{cards.length > 1 ? `s (${cards.length})` : ""}:</span>
      <span className="truncate text-muted-foreground">{text}</span>
    </button>
  );
}

/** Overlay cards, for a viewer who may answer them. */
export function OverlayInterrupts() {
  const { interrupts, conversationId, baseUrl, syncing } = useConversationInterrupts();
  const { submitting, answer } = useAnswer();
  const cards = interrupts.filter(inOverlay);
  if (cards.length === 0) return null;
  return createPortal(
    <div data-testid="overlay-interrupts" className="fixed right-4 bottom-4 z-50 flex max-w-sm flex-col gap-3 phone:left-3 phone:right-3 phone:bottom-[max(0.75rem,env(safe-area-inset-bottom))] phone:max-w-none">
      {cards.map((intr) => (
        <InterruptView
          key={intr.id}
          intr={intr}
          view="detail"
          busy={submitting === intr.id || syncing}
          answer={answer}
          conversationId={conversationId}
          baseUrl={baseUrl}
          onlyIfAllowed
        />
      ))}
    </div>,
    document.body,
  );
}

/**
 * The detail view of the request the user opened, drawn over the whole page so a large
 * request has room. Keeps the app mounted underneath, so closing it loses no scroll or
 * draft. Mounted wherever the conversation area is, so it also prunes stale focus and drafts.
 */
export function ApprovalDetail() {
  const { interrupts: pending, conversationId, baseUrl, syncing } = useApprovalInterrupts();
  const { submitting, answer } = useAnswer();
  const focused = useFocusedApproval();
  const ids = pending.map((p) => p.id).join("\n");

  useEffect(() => {
    pruneApprovals(ids ? ids.split("\n") : []);
  }, [ids]);

  const index = pending.findIndex((p) => p.id === focused);
  const intr = index >= 0 ? pending[index] : undefined;

  useEffect(() => {
    if (!intr) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") approvalFocus.close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [intr]);

  if (!intr) return null;
  const owner = ownerOf(intr);
  const step = (d: number) => approvalFocus.open(pending[(index + d + pending.length) % pending.length].id);

  // Portalled so no panel clips it; dialogs (z-50) stay above.
  return createPortal(
    <section
      className="fixed inset-0 z-40 flex flex-col bg-background"
      data-testid="approval-detail"
      data-interrupt-id={intr.id}
      aria-label="Approval request details"
    >
      <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b px-4 phone:h-14 phone:px-3">
        <Button variant="outline" size="sm" data-testid="approval-detail-back" onClick={() => approvalFocus.close()} className="phone:h-11">
          <ArrowLeft className="size-4" aria-hidden /> Back<span className="phone:hidden"> to conversation</span>
        </Button>
        {pending.length > 1 && (
          <div className="flex items-center gap-1 text-sm text-muted-foreground">
            <span className="mr-2" data-testid="approval-detail-position">
              Approval {index + 1} of {pending.length}
            </span>
            <Button variant="outline" size="icon-sm" aria-label="Previous request" onClick={() => step(-1)} className="phone:size-11">
              <ChevronLeft />
            </Button>
            <Button variant="outline" size="icon-sm" aria-label="Next request" onClick={() => step(1)} className="phone:size-11">
              <ChevronRight />
            </Button>
          </div>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex max-w-7xl flex-col gap-4 px-8 py-6 phone:px-4 phone:py-4">
          {owner && (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <SourceBadge source={owner} fallback={null} />
              <span>{sourceLabel(owner)}</span>
              <span aria-hidden>·</span>
              <code className="font-mono text-xs">{approvalOf(intr)?.requestId ?? intr.id}</code>
            </div>
          )}
          <InterruptView
            key={intr.id}
            intr={intr}
            view="detail"
            busy={submitting === intr.id || syncing}
            answer={answer}
            conversationId={conversationId}
            baseUrl={baseUrl}
          />
        </div>
      </div>
    </section>,
    document.body,
  );
}
