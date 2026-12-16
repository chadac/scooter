/**
 * Routes `<message>…</message>` spans to the user as chat text. The model is asked to
 * wrap user-facing remarks in these tags, because it sometimes writes them inside a
 * thinking block, which the UI folds into reasoning. Whatever sits inside the tags
 * goes out as `agent_message_chunk` whichever block it came from, minus the tags;
 * everything else keeps its kind. Deltas can split a tag, so a trailing prefix of one
 * is held until the next delta settles it.
 */

import type { SessionUpdate } from "../acp/client.js";

const OPEN = "<message>";
const CLOSE = "</message>";

type Channel = "agent_message_chunk" | "agent_thought_chunk";

/** The channel and text of a text chunk, or undefined for any other update. */
function textChunk(u: SessionUpdate): { channel: Channel; text: string } | undefined {
  if (u.sessionUpdate !== "agent_message_chunk" && u.sessionUpdate !== "agent_thought_chunk") return undefined;
  const c = u.content as { type?: string; text?: string };
  if (c.type !== "text" || typeof c.text !== "string") return undefined;
  return { channel: u.sessionUpdate, text: c.text };
}

/** Length of the longest proper prefix of `tag` that `s` ends with. */
function partialTagSuffix(s: string, tag: string): number {
  for (let k = Math.min(tag.length - 1, s.length); k > 0; k--) {
    if (s.endsWith(tag.slice(0, k))) return k;
  }
  return 0;
}

/** One per query stream: it carries tag state across deltas. */
export class MessageTagRouter {
  private channel: Channel | undefined;
  private inside = false;
  private pending = "";

  /** Route one update; a text chunk may come back split, retyped or held. */
  push(u: SessionUpdate): SessionUpdate[] {
    const chunk = textChunk(u);
    // Any other update, or a switch of channel, ends the current block.
    if (!chunk) return [...this.flush(), u];
    const out = chunk.channel === this.channel ? [] : this.flush();
    this.channel = chunk.channel;
    let s = this.pending + chunk.text;
    this.pending = "";
    while (s) {
      const tag = this.inside ? CLOSE : OPEN;
      const i = s.indexOf(tag);
      if (i >= 0) {
        this.emit(out, s.slice(0, i));
        s = s.slice(i + tag.length);
        this.inside = !this.inside;
        continue;
      }
      const keep = partialTagSuffix(s, tag);
      this.emit(out, s.slice(0, s.length - keep));
      this.pending = s.slice(s.length - keep);
      break;
    }
    return out;
  }

  /** Release held text and close any open tag, at a block's or the stream's end. */
  flush(): SessionUpdate[] {
    const out: SessionUpdate[] = [];
    this.emit(out, this.pending);
    this.pending = "";
    this.inside = false;
    this.channel = undefined;
    return out;
  }

  private emit(out: SessionUpdate[], text: string): void {
    if (!text || !this.channel) return;
    const sessionUpdate = this.inside ? "agent_message_chunk" : this.channel;
    out.push({ sessionUpdate, content: { type: "text", text } });
  }
}
