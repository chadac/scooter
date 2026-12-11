/** Applies the viewer's Scooter theme and keeps it current. */
import { BASE } from "./api";
import { appearanceOf, themeUrl, type ServiceTheme } from "./appearance";

const media = window.matchMedia("(prefers-color-scheme: dark)");
let theme: ServiceTheme | null = null;

/** Puts the current theme's tokens and `.dark` on <html>. */
function apply() {
  const root = document.documentElement;
  const a = appearanceOf(theme, media.matches);
  root.classList.toggle("dark", a === "dark");
  root.style.colorScheme = a;
  for (const [k, v] of Object.entries(theme?.variants[a] ?? {})) root.style.setProperty(`--${k}`, v);
}

/** Fetches the theme; a failure keeps the last one. */
export async function loadTheme(): Promise<void> {
  try {
    const r = await fetch(themeUrl(BASE), { cache: "no-cache" });
    if (r.ok) theme = (await r.json()) as ServiceTheme;
  } catch {
    // Offline or asleep: the next focus retries.
  }
  apply();
}

/** Follows the OS, and refetches on focus to catch changes. */
export function watchTheme(): void {
  media.addEventListener("change", apply);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") void loadTheme();
  });
}
