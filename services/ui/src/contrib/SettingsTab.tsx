// Lazy, so the SDK doesn't bundle the Settings page.

import { createContext, lazy, Suspense, useContext } from "react";

import { Spinner } from "@/components/ui/spinner";

const Body = lazy(() => import("../SettingsPage.js").then((m) => ({ default: m.SettingsTabBody })));

const ReportContext = createContext<((summary: string) => void) | undefined>(undefined);
const FocusContext = createContext<string | undefined>(undefined);
const noReport = () => {};

/** Any settings tab by id, as the Settings page draws it. */
export function SettingsTab({
  id,
  focus,
  onReport,
}: {
  id: string;
  /** A section for the tab to show, read with useSettingsFocus. */
  focus?: string;
  /** Gets the tab's change summaries, sent with useSettingsReport. */
  onReport?: (summary: string) => void;
}) {
  return (
    <ReportContext.Provider value={onReport}>
      <FocusContext.Provider value={focus}>
        <Suspense
          fallback={
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Spinner /> Loading…
            </div>
          }
        >
          <Body id={id} />
        </Suspense>
      </FocusContext.Provider>
    </ReportContext.Provider>
  );
}

/** Reports a short change summary to whoever embedded this tab. */
export function useSettingsReport(): (summary: string) => void {
  return useContext(ReportContext) ?? noReport;
}

/** The section the embedder asked this tab to show. */
export function useSettingsFocus(): string | undefined {
  return useContext(FocusContext);
}
