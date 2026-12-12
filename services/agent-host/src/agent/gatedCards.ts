// GATED_CARD_KINDS_JSON: card kinds only the broker may raise.

/** The kinds in `raw`; throws when malformed, to fail closed. */
export function parseGatedCardKinds(raw: string | undefined): ReadonlySet<string> {
  if (!raw || !raw.trim()) return new Set();
  const doc: unknown = JSON.parse(raw);
  if (!Array.isArray(doc) || !doc.every((k) => typeof k === "string")) {
    throw new Error("GATED_CARD_KINDS_JSON must be a JSON list of card kinds");
  }
  return new Set(doc);
}
