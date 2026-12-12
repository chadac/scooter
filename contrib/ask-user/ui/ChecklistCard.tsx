/**
 * ChecklistCard: an `ask-user.checklist` request under the chat. Headed groups of items
 * the user ticks, any number of them, with the agent's suggestions pre-ticked; it resolves
 * with `{ chosen, note }`, the ticked ids and an optional typed note.
 */

import { Check } from "lucide-react";

import { Button, cn, useRequestDraft, type InterruptRendererProps } from "@/src/contrib/sdk";

export interface Item {
  id: string;
  label: string;
  description: string;
  checked: boolean;
}

export interface Checklist {
  question: string;
  groups: Array<{ label: string; items: Item[] }>;
  submit_label: string;
}

/** The checklist in `data`, or undefined when it isn't one. */
export function checklistOf(data: unknown): Checklist | undefined {
  const d = data as Partial<Checklist> | null | undefined;
  if (typeof d?.question !== "string" || !Array.isArray(d.groups)) return undefined;
  const groups = d.groups
    .filter((g) => Array.isArray(g?.items))
    .map((g) => ({
      label: typeof g.label === "string" ? g.label : "",
      items: g.items
        .filter((i) => typeof i?.id === "string" && typeof i?.label === "string")
        .map((i) => ({ id: i.id, label: i.label, description: typeof i.description === "string" ? i.description : "", checked: i.checked === true })),
    }))
    .filter((g) => g.items.length > 0);
  if (groups.length === 0) return undefined;
  return { question: d.question, groups, submit_label: typeof d.submit_label === "string" && d.submit_label ? d.submit_label : "Send" };
}

/** The ids ticked to begin with: the agent's suggestions. */
export function initialChosen(c: Checklist): string[] {
  return c.groups.flatMap((g) => g.items.filter((i) => i.checked).map((i) => i.id));
}

export default function ChecklistCard({ data, busy, blocked, choose, dismiss }: InterruptRendererProps) {
  const c = checklistOf(data);
  if (!c) throw new Error("not a checklist");
  // Shared with the request's other view, so switching keeps the ticks.
  const [draft, setDraft] = useRequestDraft<{ chosen: string[]; note: string } | null>(null);
  const chosen = new Set(draft?.chosen ?? initialChosen(c));
  const note = draft?.note ?? "";
  const set = (next: Set<string>, n = note) => setDraft({ chosen: [...next], note: n });
  const flip = (id: string) => {
    const next = new Set(chosen);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    set(next);
  };

  return (
    <form
      className="flex flex-col gap-4 rounded-lg border border-status-question/40 bg-muted/40 p-3"
      data-testid="checklist-request"
      onSubmit={(e) => {
        e.preventDefault();
        if (!busy) choose("submit", { chosen: [...chosen], note: note.trim() });
      }}
    >
      <div className="whitespace-pre-wrap text-base" data-testid="checklist-question">
        {c.question} <span className="text-xs text-muted-foreground">(pick any)</span>
      </div>
      {c.groups.map((g, gi) => (
        <fieldset key={gi} disabled={busy} data-testid="checklist-group">
          {g.label && (
            <legend className="mb-2 rounded bg-status-question/15 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-status-question">
              {g.label}
            </legend>
          )}
          <div className="grid gap-2 sm:grid-cols-2">
            {g.items.map((i) => {
              const on = chosen.has(i.id);
              return (
                <button
                  key={i.id}
                  type="button"
                  role="checkbox"
                  aria-checked={on}
                  data-testid="checklist-item"
                  data-id={i.id}
                  onClick={() => flip(i.id)}
                  className={cn(
                    "flex gap-2 rounded-lg border px-3 py-2 text-left text-sm transition-colors hover:bg-accent disabled:opacity-50",
                    on && "border-status-question bg-status-question/10",
                  )}
                >
                  <span
                    aria-hidden
                    className={cn(
                      "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded border",
                      on && "border-status-question bg-status-question text-background",
                    )}
                  >
                    {on && <Check className="size-3" strokeWidth={3} />}
                  </span>
                  <span>
                    <span className="font-medium">{i.label}</span>
                    {i.description && <span className="mt-0.5 block text-xs text-muted-foreground">{i.description}</span>}
                  </span>
                </button>
              );
            })}
          </div>
        </fieldset>
      ))}
      <input
        type="text"
        value={note}
        placeholder="Anything to add? (optional)"
        aria-label="A note for the agent"
        data-testid="checklist-note"
        disabled={busy}
        onChange={(e) => set(chosen, e.target.value)}
        className="rounded-md border border-input bg-card px-2.5 py-1.5 text-sm placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
      />
      <div className="flex items-center gap-2">
        <Button type="submit" size="sm" disabled={busy || blocked !== undefined} data-testid="checklist-submit">
          {c.submit_label}
        </Button>
        <span className="text-xs text-muted-foreground" data-testid="checklist-count">
          {chosen.size} picked
        </span>
        <Button type="button" variant="ghost" size="sm" disabled={busy} data-testid="interrupt-cancel" className="ml-auto text-muted-foreground" onClick={dismiss}>
          Dismiss
        </Button>
      </div>
    </form>
  );
}
