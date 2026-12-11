/** Durations like "90s", "30m", "2h", "7d", or bare seconds. */

const UNITS: Record<string, number> = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** Milliseconds, or undefined when `s` isn't a positive duration. */
export function parseDuration(s: string | number | undefined): number | undefined {
  if (s === undefined) return undefined;
  if (typeof s === "number") return s > 0 ? s * 1_000 : undefined;
  const m = /^\s*(\d+(?:\.\d+)?)\s*([smhd]?)\s*$/i.exec(s);
  if (!m) return undefined;
  const ms = Number(m[1]) * UNITS[(m[2] || "s").toLowerCase()];
  return ms > 0 ? ms : undefined;
}

/** A short human form, e.g. 1800000 -> "30m". */
export function formatDuration(ms: number): string {
  for (const [u, n] of [["d", UNITS.d], ["h", UNITS.h], ["m", UNITS.m]] as const) {
    if (ms >= n && ms % n === 0) return `${ms / n}${u}`;
  }
  return `${Math.round(ms / 1_000)}s`;
}
