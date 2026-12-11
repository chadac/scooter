/** Which appearance of the Scooter theme to show, and its URL. */

export type Appearance = "light" | "dark";

/** agent-host's `_scooter/theme.json` (see its serviceTheme.ts). */
export interface ServiceTheme {
  themeId: string;
  mode: Appearance | "system";
  fixed?: Appearance;
  variants: Partial<Record<Appearance, Record<string, string>>>;
}

/** `_scooter` sits beside the service: `<prefix>/files` → `<prefix>/_scooter/theme.json`. */
export const themeUrl = (base: string) => `${base.slice(0, base.lastIndexOf("/"))}/_scooter/theme.json`;

/** A fixed theme's appearance, else the mode, else the OS's. */
export function appearanceOf(t: ServiceTheme | null, osDark: boolean): Appearance {
  const os = osDark ? "dark" : "light";
  if (!t) return os;
  const want = t.fixed ?? (t.mode === "system" ? os : t.mode);
  return t.variants[want] ? want : (t.fixed ?? os);
}
