/** Local composer text; store writes re-render every message, so batch them. */

import { useEffect, useRef, useState, type ChangeEvent } from "react";
import { useAui, useAuiState } from "@assistant-ui/react";

export const DRAFT_SYNC_DELAY_MS = 250;

/** Decides when the local draft is written to the store. */
export class DraftSync {
  private pushed: string;
  private draft: string;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly write: (text: string) => void,
    initial: string,
    private readonly delayMs = DRAFT_SYNC_DELAY_MS,
  ) {
    this.pushed = initial;
    this.draft = initial;
  }

  /** Records typed text; writes now when emptiness changes. */
  edit(text: string): void {
    this.draft = text;
    this.cancel();
    // Send/Stop and the welcome view read isEmpty.
    if ((text === "") !== (this.pushed === "")) this.flush();
    else this.timer = setTimeout(() => this.flush(), this.delayMs);
  }

  /** Writes any unsynced draft to the store now. */
  flush(): void {
    this.cancel();
    if (this.draft === this.pushed) return;
    this.pushed = this.draft;
    this.write(this.draft);
  }

  get pending(): boolean {
    return this.timer !== undefined;
  }

  /** Text to show for a store-side change, or null to keep. */
  external(text: string): string | null {
    if (text === this.pushed) return null;
    this.cancel();
    this.pushed = text;
    this.draft = text;
    return text;
  }

  cancel(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }
}

/** Input props, plus a flush to call before sending. */
export function useComposerDraft() {
  const aui = useAui();
  const auiRef = useRef(aui);
  const storeText = useAuiState((s) => s.composer.text);
  const [value, setValue] = useState(storeText);
  const [sync] = useState(() => new DraftSync((text) => auiRef.current.composer.setText(text), storeText));

  useEffect(() => {
    auiRef.current = aui;
  }, [aui]);

  // Adopts store-set text, e.g. the clear after a send.
  useEffect(() => {
    const next = sync.external(storeText);
    if (next !== null) setValue(next);
  }, [sync, storeText]);

  useEffect(
    () => () => {
      // A closed edit composer must not be written to.
      if (sync.pending && auiRef.current.composer.getState().isEditing) sync.flush();
      sync.cancel();
    },
    [sync],
  );

  return {
    value,
    // preventDefault skips the input's own store write.
    onChange: (e: ChangeEvent<HTMLTextAreaElement>) => {
      e.preventDefault();
      setValue(e.target.value);
      sync.edit(e.target.value);
    },
    flush: () => sync.flush(),
  };
}
