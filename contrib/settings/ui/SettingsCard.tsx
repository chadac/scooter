/**
 * The settings card: a settings tab the agent opened with settings_show, drawn at the
 * end of the thread. The owner fills it in and presses Done; the agent hears only the
 * summaries the tab reports with useSettingsReport.
 */

import { useCallback, useState } from "react";
import { Settings } from "lucide-react";

import { Button, ErrorState, SettingsTab, type InterruptRendererProps } from "@/src/contrib/sdk";

/** The card's request, as settings' broker half sends it. */
export interface Show {
  tab: string;
  label: string;
  reason: string;
  focus?: string | null;
}

/** The request in `data`, or undefined when it isn't one. */
export function showOf(data: unknown): Show | undefined {
  const d = data as Partial<Show> | null | undefined;
  if (typeof d?.tab !== "string" || !d.tab || typeof d.label !== "string" || typeof d.reason !== "string") return undefined;
  return { tab: d.tab, label: d.label, reason: d.reason, focus: typeof d.focus === "string" ? d.focus : undefined };
}

export default function SettingsCard({ data, busy, blocked, choose }: InterruptRendererProps) {
  const show = showOf(data);
  const [changed, setChanged] = useState<string[]>([]);
  const report = useCallback((summary: string) => setChanged((c) => (c.includes(summary) ? c : [...c, summary])), []);
  if (!show) return <ErrorState variant="boxed" title="This settings card is malformed." />;

  return (
    <section
      data-testid="settings-card"
      data-tab={show.tab}
      aria-label={`${show.label} settings`}
      className="flex flex-col gap-3 rounded-xl border bg-card p-4 shadow-sm"
    >
      <header className="flex items-start gap-2">
        <Settings className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
        <div className="min-w-0 flex-1">
          <p className="font-medium">{show.label} settings</p>
          <p className="text-sm text-muted-foreground">{show.reason}</p>
        </div>
      </header>
      {blocked ? (
        <p data-testid="settings-card-waiting" className="text-sm text-muted-foreground">
          {blocked.hint}
        </p>
      ) : (
        <>
          <div data-testid="settings-card-body" className="min-h-0">
            <SettingsTab id={show.tab} focus={show.focus ?? undefined} onReport={report} />
          </div>
          <footer className="flex justify-end">
            <Button data-testid="settings-card-done" disabled={busy} onClick={() => choose("done", { changed })}>
              Done
            </Button>
          </footer>
        </>
      )}
    </section>
  );
}
