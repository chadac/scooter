/**
 * SourceCard: the card for a `skills.source` request, an agent's proposed change to
 * the user's skill sources (approvals.py's card). The agent's summary comes first,
 * labelled as its words; beneath it is exactly what Approve installs.
 */

import { Button, cn, type InterruptRendererProps } from "@/src/contrib/sdk";

export interface SourceChange {
  op: "put" | "remove";
  kind: string;
  spec: string;
  summary: string;
  skills: string[];
  before: string[] | null;
}

const names = (v: unknown): string[] | null =>
  Array.isArray(v) && v.every((s) => typeof s === "string") ? (v as string[]) : null;

/** The request's data as a source change, or null when it is not approvals.py's shape. */
export function sourceChangeOf(data: unknown): SourceChange | null {
  const d = data as Record<string, unknown> | null | undefined;
  if (d?.op !== "put" && d?.op !== "remove") return null;
  if (typeof d.kind !== "string" || typeof d.spec !== "string" || !d.spec || typeof d.summary !== "string") return null;
  const skills = names(d.skills);
  const before = d.before === null || d.before === undefined ? null : names(d.before);
  if (!skills || (d.before != null && !before) || (d.op === "remove" && !before)) return null;
  return { op: d.op, kind: d.kind, spec: d.spec, summary: d.summary, skills, before };
}

/** Where a source's skills come from, as a link the user can check. */
export function sourceUrl(kind: string, spec: string): string | null {
  if (kind === "github") {
    const bare = spec.replace(/^https:\/\/github\.com\//, "").replace(/\/$/, "");
    const [path, ref] = bare.split("@");
    const [owner, repo, ...rest] = path.split("/");
    return `https://github.com/${owner}/${repo}${ref || rest.length ? `/tree/${ref || "HEAD"}${rest.length ? `/${rest.join("/")}` : ""}` : ""}`;
  }
  if (kind === "skills.sh" && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(spec)) return `https://skills.sh/${spec}`;
  return null;
}

const filterText = (skills: string[]) => (skills.length ? skills.join(", ") : "every skill in it");

export default function SourceCard({ message, data, view, options, blocked, busy, choose, dismiss }: InterruptRendererProps) {
  const c = sourceChangeOf(data);
  // Unknown shapes fall back to the plain Approve/Deny card.
  if (!c) throw new Error(`"${message}" carries no skill source this card can show`);
  const detail = view === "detail";
  const url = sourceUrl(c.kind, c.spec);
  const title =
    c.op === "remove"
      ? "Remove this personal skill source?"
      : c.before
        ? "Change which skills this source installs?"
        : "Add this personal skill source to all your workspaces?";
  return (
    <div className={cn("space-y-3", !detail && "rounded-lg border bg-muted/40 p-3")} data-testid="skills-source-card">
      <div className="flex flex-wrap items-center gap-2">
        <p className={cn("font-semibold", detail ? "text-lg" : "text-sm")}>{title}</p>
        <span className="rounded-full border border-amber-500/50 bg-amber-500/10 px-2 py-0.5 text-xs">
          Only you · every workspace
        </span>
      </div>
      <p className="text-sm" data-testid="skills-source-summary">
        {c.summary} <span className="text-xs text-muted-foreground">(the agent's summary)</span>
      </p>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded-md border bg-background px-3 py-2 text-sm">
        <dt className="text-muted-foreground">{c.kind}</dt>
        <dd className="font-mono break-all" data-testid="skills-source-spec">
          {url ? (
            <a href={url} target="_blank" rel="noreferrer" className="underline">
              {c.spec}
            </a>
          ) : (
            c.spec
          )}
        </dd>
        {c.op === "put" && c.before && (
          <>
            <dt className="text-muted-foreground">Now</dt>
            <dd className="line-through opacity-70">{filterText(c.before)}</dd>
          </>
        )}
        <dt className="text-muted-foreground">{c.op === "remove" ? "Installs" : "Will install"}</dt>
        <dd>{filterText(c.op === "remove" ? c.before! : c.skills)}</dd>
      </dl>
      <p className="text-xs text-muted-foreground">
        Its skills are third-party instructions your agent will follow, in your conversations only. Manage your sources
        any time in the Skill sources section of Settings, Skills.
      </p>
      <div className={cn("flex gap-2", detail ? "flex-row-reverse justify-start" : "flex-col")}>
        {options.map((o) => (
          <Button
            key={o.optionId}
            variant={o.kind.startsWith("allow") ? "default" : "outline"}
            size="sm"
            disabled={busy || blocked?.optionId === o.optionId}
            title={blocked?.optionId === o.optionId ? blocked.title : undefined}
            data-testid="interrupt-option"
            data-option-id={o.optionId}
            onClick={() => choose(o.optionId)}
          >
            {o.name}
          </Button>
        ))}
        <Button
          variant="ghost"
          size="sm"
          disabled={busy}
          data-testid="interrupt-cancel"
          className={cn("text-muted-foreground", detail && "mr-auto")}
          onClick={dismiss}
        >
          Later
        </Button>
      </div>
      {blocked && <p className="text-xs text-muted-foreground">{blocked.hint}</p>}
    </div>
  );
}
