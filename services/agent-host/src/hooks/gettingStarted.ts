/** Asks the broker whether a conversation is its owner's Getting started one. */

export interface GettingStartedReaderDeps {
  /** The broker's base URL. */
  brokerUrl: string;
  /** The route answering `{getting_started}` for `?conversation_id=`. */
  path: string;
  headers: () => Promise<Record<string, string>>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export function createGettingStartedReader(deps: GettingStartedReaderDeps): (conversationId: string) => Promise<boolean> {
  const base = deps.brokerUrl.replace(/\/$/, "");
  const doFetch = deps.fetchImpl ?? fetch;
  return async (conversationId) => {
    const url = `${base}${deps.path}?conversation_id=${encodeURIComponent(conversationId)}`;
    const res = await doFetch(url, { headers: await deps.headers(), signal: AbortSignal.timeout(deps.timeoutMs ?? 3000) });
    if (!res.ok) throw new Error(`getting-started lookup returned ${res.status}`);
    const body = (await res.json()) as { getting_started?: unknown };
    return body.getting_started === true;
  };
}
