/**
 * A PR or MR's state as a git icon in GitHub's colours (open green, draft grey, merged purple,
 * closed red), so a linked list shows at a glance what has landed. The forge's webhooks record
 * the state on the link; an unknown one draws nothing and the caller keeps its usual icon.
 */

import { GitMerge, GitPullRequest, GitPullRequestClosed, GitPullRequestDraft, type LucideIcon } from "lucide-react";

/** The states a forge webhook records on a PR or MR link. */
export type LinkState = "open" | "draft" | "merged" | "closed";

const STATES: Record<LinkState, { icon: LucideIcon; label: string; className: string }> = {
  open: { icon: GitPullRequest, label: "Open", className: "text-green-600 dark:text-green-400" },
  draft: { icon: GitPullRequestDraft, label: "Draft", className: "text-muted-foreground" },
  merged: { icon: GitMerge, label: "Merged", className: "text-purple-600 dark:text-purple-400" },
  closed: { icon: GitPullRequestClosed, label: "Closed", className: "text-red-600 dark:text-red-400" },
};

/** The state's label ("Merged"), or undefined for a state this UI doesn't draw. */
export function linkStateLabel(state: string | undefined): string | undefined {
  return state && state in STATES ? STATES[state as LinkState].label : undefined;
}

export function LinkStateIcon({ state, className = "size-3.5" }: { state: string | undefined; className?: string }) {
  if (!state || !(state in STATES)) return null;
  const { icon: Icon, label, className: color } = STATES[state as LinkState];
  return (
    <span
      data-testid="link-state"
      data-state={state}
      title={label}
      aria-label={label}
      className={`inline-flex shrink-0 items-center ${color}`}
    >
      <Icon aria-hidden className={className} />
    </span>
  );
}
