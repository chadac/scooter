/** Approvals card for an agent's MCP server proposal. */

import { Button, cn, type InterruptRendererProps } from "@/src/contrib/sdk";

export interface Change {
  field: string;
  before: unknown;
  after: unknown;
}

export interface Proposed {
  action: "add" | "change" | "remove";
  name: string;
  summary: string;
  command: string | null;
  installedCommand: string | null;
  changes: Change[];
}

const ACTIONS = ["add", "change", "remove"] as const;

/** The request's data as a proposal, or null when it is not approvals.py's shape. */
export function proposedOf(data: unknown): Proposed | null {
  const d = data as Record<string, unknown> | null | undefined;
  const action = ACTIONS.find((a) => a === d?.action);
  if (!action || typeof d?.name !== "string" || !d.name || typeof d.summary !== "string") return null;
  const command = typeof d.command === "string" ? d.command : null;
  const installedCommand = typeof d.installed_command === "string" ? d.installed_command : null;
  // A card must always say what runs, or what stops.
  if (action === "remove" ? !installedCommand : !command) return null;
  const changes = Array.isArray(d.changes)
    ? d.changes.filter((c): c is Change => typeof (c as Change | null)?.field === "string")
    : [];
  return { action, name: d.name, summary: d.summary, command, installedCommand, changes };
}

const TITLES = { add: "Add to your MCP servers?", change: "Change your MCP server?", remove: "Remove your MCP server?" };

/** One value of a diff line, as the Settings form would show it. */
export function shown(v: unknown): string {
  return Array.isArray(v) ? v.map(String).join(" ") || "(none)" : String(v ?? "");
}

export default function ProposalCard({ message, data, view, options, blocked, busy, choose, dismiss }: InterruptRendererProps) {
  const p = proposedOf(data);
  // An unrecognised shape fails over to the core's plain Approve/Deny card.
  if (!p) throw new Error(`"${message}" carries no MCP server proposal this card can show`);
  const detail = view === "detail";
  return (
    <div className={cn("space-y-3", !detail && "rounded-lg border bg-muted/40 p-3")} data-testid="mcpservers-proposal-card">
      <p className={cn("font-semibold", detail ? "text-lg" : "text-sm")}>
        {TITLES[p.action]} <span className="font-mono">{p.name}</span>
      </p>
      <blockquote className="border-l-2 pl-3 text-sm" data-testid="mcpservers-proposal-summary">
        <span className="block text-xs text-muted-foreground">The agent says:</span>
        {p.summary}
      </blockquote>
      <div className="space-y-1">
        <p className="text-xs text-muted-foreground">{p.action === "remove" ? "Stops running:" : "Will run in each of your workspaces:"}</p>
        <pre
          className="overflow-x-auto whitespace-pre-wrap break-all rounded-md border bg-background px-3 py-2 font-mono text-xs"
          data-testid="mcpservers-proposal-command"
        >
          {p.action === "remove" ? p.installedCommand : p.command}
        </pre>
      </div>
      {p.action === "change" && (
        <div className="space-y-1" data-testid="mcpservers-proposal-diff">
          <p className="text-xs text-muted-foreground">Replaces what is installed:</p>
          <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded-md border bg-background px-3 py-2 font-mono text-xs">
            {p.changes.map((c) => (
              <span key={c.field} className="block">
                <span className="block text-red-600 dark:text-red-400">- {c.field}: {shown(c.before)}</span>
                <span className="block text-green-700 dark:text-green-400">+ {c.field}: {shown(c.after)}</span>
              </span>
            ))}
          </pre>
        </div>
      )}
      <p className="text-xs text-muted-foreground">
        Your own servers from MCP servers in Settings, started in every workspace of yours; not this workspace's
        or the deployment's. Nothing changes unless you approve.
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
