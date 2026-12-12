/** The right panel's tab, a store so a reveal can switch it. */
import { useSyncExternalStore } from "react";

export type PanelTab = "session" | "approvals";

let tab: PanelTab = "session";
const listeners = new Set<() => void>();
const subscribe = (cb: () => void) => {
  listeners.add(cb);
  return () => listeners.delete(cb);
};

export const panelTab = {
  set(t: PanelTab) {
    if (t === tab) return;
    tab = t;
    listeners.forEach((l) => l());
  },
  get(): PanelTab {
    return tab;
  },
};

export function usePanelTab(): PanelTab {
  return useSyncExternalStore(subscribe, () => tab, () => tab);
}
