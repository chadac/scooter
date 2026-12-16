/**
 * ChangeCard: the card for a `selfconfig.change` request, an agent's proposed change
 * to the user's personal skills (approvals.py's card). The agent's summary comes
 * first, labelled as its words; beneath it is exactly what Approve installs.
 */

import { Button, cn, type InterruptRendererProps } from "@/src/contrib/sdk";

export interface SkillFields {
  description: string;
  body: string;
}

export interface Change {
  op: "put" | "remove";
  name: string;
  summary: string;
  after: SkillFields | null;
  before: SkillFields | null;
}

const fields = (v: unknown): SkillFields | null => {
  const f = v as Record<string, unknown> | null | undefined;
  return typeof f?.description === "string" && typeof f?.body === "string"
    ? { description: f.description, body: f.body }
    : null;
};

/** The request's data as a skill change, or null when it is not approvals.py's shape. */
export function changeOf(data: unknown): Change | null {
  const d = data as Record<string, unknown> | null | undefined;
  if (d?.op !== "put" && d?.op !== "remove") return null;
  if (typeof d.name !== "string" || !d.name || typeof d.summary !== "string") return null;
  const after = fields(d.after);
  const before = fields(d.before);
  if (d.op === "put" ? !after : !before) return null;
  return { op: d.op, name: d.name, summary: d.summary, after, before };
}

export type DiffLine = { op: " " | "+" | "-"; text: string };

/** A line diff of `a` to `b`, by longest common subsequence. */
export function lineDiff(a: string, b: string): DiffLine[] {
  const x = a.split("\n");
  const y = b.split("\n");
  const lcs = Array.from({ length: x.length + 1 }, () => new Array<number>(y.length + 1).fill(0));
  for (let i = x.length - 1; i >= 0; i--)
    for (let j = y.length - 1; j >= 0; j--)
      lcs[i][j] = x[i] === y[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < x.length && j < y.length) {
    if (x[i] === y[j]) {
      out.push({ op: " ", text: x[i++] });
      j++;
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) out.push({ op: "-", text: x[i++] });
    else out.push({ op: "+", text: y[j++] });
  }
  while (i < x.length) out.push({ op: "-", text: x[i++] });
  while (j < y.length) out.push({ op: "+", text: y[j++] });
  return out;
}

/** A skill as its SKILL.md would read, so the diff covers the description too. */
const skillText = (f: SkillFields) => `description: ${f.description}\n\n${f.body}`;

const COLLAPSE_LINES = 30;

function Content({ change }: { change: Change }) {
  const pre = "max-h-96 overflow-auto rounded-md border bg-background px-3 py-2 font-mono text-xs whitespace-pre-wrap";
  if (change.op === "put" && change.before && change.after) {
    return (
      <pre className={pre} data-testid="selfconfig-diff">
        {lineDiff(skillText(change.before), skillText(change.after)).map((l, k) => (
          <div
            key={k}
            className={cn(l.op === "+" && "bg-green-500/15", l.op === "-" && "bg-red-500/15 line-through opacity-70")}
          >
            {l.op} {l.text}
          </div>
        ))}
      </pre>
    );
  }
  const shown = (change.after ?? change.before)!;
  const text = skillText(shown);
  const long = text.split("\n").length > COLLAPSE_LINES;
  const body = (
    <pre className={pre} data-testid="selfconfig-content">
      {text}
    </pre>
  );
  return long ? (
    <details>
      <summary className="cursor-pointer text-xs text-muted-foreground">Show the whole skill ({text.split("\n").length} lines)</summary>
      {body}
    </details>
  ) : (
    body
  );
}

export default function ChangeCard({ message, data, view, options, blocked, busy, choose, dismiss }: InterruptRendererProps) {
  const change = changeOf(data);
  // Unknown shapes fall back to the plain Approve/Deny card.
  if (!change) throw new Error(`"${message}" carries no change this card can show`);
  const detail = view === "detail";
  const title =
    change.op === "remove"
      ? `Remove your skill ${change.name}?`
      : change.before
        ? `Update your skill ${change.name}?`
        : `Add the skill ${change.name} to all your conversations?`;
  return (
    <div className={cn("space-y-3", !detail && "rounded-lg border bg-muted/40 p-3")} data-testid="selfconfig-change-card">
      <div className="flex flex-wrap items-center gap-2">
        <p className={cn("font-semibold", detail ? "text-lg" : "text-sm")}>{title}</p>
        <span className="rounded-full border border-amber-500/50 bg-amber-500/10 px-2 py-0.5 text-xs">
          Every conversation
        </span>
      </div>
      <p className="text-sm" data-testid="selfconfig-summary">
        {change.summary} <span className="text-xs text-muted-foreground">(the agent's summary)</span>
      </p>
      <Content change={change} />
      <p className="text-xs text-muted-foreground">
        What's shown is what gets {change.op === "remove" ? "removed" : "installed"}, not the summary. Edit it any
        time under Skills in Settings.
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
