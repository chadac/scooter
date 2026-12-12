/** A coachmark: dims the app around one UI anchor and shows the agent's text. */

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";

import { Button, Markdown, revealAnchor, type InterruptRendererProps } from "@/src/contrib/sdk";

/** The highlight, as tour's broker half sends it. */
export interface Highlight {
  anchor: string;
  label: string;
  text: string;
  next_label: string;
}

/** The highlight in `data`, or undefined when it isn't one. */
export function highlightOf(data: unknown): Highlight | undefined {
  const d = data as Partial<Highlight> | null | undefined;
  if (typeof d?.anchor !== "string" || !d.anchor || typeof d.text !== "string") return undefined;
  return {
    anchor: d.anchor,
    label: typeof d.label === "string" ? d.label : d.anchor,
    text: d.text,
    next_label: typeof d.next_label === "string" && d.next_label ? d.next_label : "Got it",
  };
}

const PAD = 6;
const GAP = 10;
const WIDTH = 320;

/** Where the callout goes: below the target, else above, kept on screen. */
export function calloutPosition(r: DOMRect, vw: number, vh: number, height: number): { left: number; top: number } {
  const width = Math.min(WIDTH, vw - 2 * GAP);
  const left = Math.min(Math.max(GAP, r.left + r.width / 2 - width / 2), vw - width - GAP);
  const below = r.bottom + PAD + GAP;
  const top = below + height <= vh - GAP ? below : Math.max(GAP, r.top - PAD - GAP - height);
  return { left, top };
}

export default function Coachmark({ data, busy, choose }: InterruptRendererProps) {
  const h = highlightOf(data);
  const [el, setEl] = useState<HTMLElement | null>(null);
  const [rect, setRect] = useState<DOMRect | null>(null);
  const [callout, setCallout] = useState<HTMLElement | null>(null);

  useEffect(() => {
    if (!h) return;
    let live = true;
    void revealAnchor(h.anchor).then((found) => {
      if (!live) return;
      if (found) setEl(found);
      else choose("not-found");
    });
    return () => {
      live = false;
    };
    // Only the anchor decides the reveal; `choose` changes each render.
  }, [h?.anchor]);

  // Follow the target through scrolling, resizing and layout shifts.
  useEffect(() => {
    if (!el) return;
    let frame = 0;
    const tick = () => {
      const r = el.getBoundingClientRect();
      setRect((p) => (p && p.x === r.x && p.y === r.y && p.width === r.width && p.height === r.height ? p : r));
      frame = requestAnimationFrame(tick);
    };
    tick();
    return () => cancelAnimationFrame(frame);
  }, [el]);

  if (!h || !el || !rect) return null;
  const pos = calloutPosition(rect, window.innerWidth, window.innerHeight, callout?.offsetHeight ?? 120);

  return createPortal(
    <div data-testid="tour-coachmark" data-anchor={h.anchor} className="pointer-events-none fixed inset-0 z-[60]">
      <div
        data-testid="tour-spotlight"
        aria-hidden
        className="absolute rounded-lg ring-2 ring-primary transition-all duration-150"
        style={{
          left: rect.left - PAD,
          top: rect.top - PAD,
          width: rect.width + 2 * PAD,
          height: rect.height + 2 * PAD,
          boxShadow: "0 0 0 9999px rgb(0 0 0 / 0.45)",
        }}
      />
      <div
        ref={setCallout}
        role="dialog"
        aria-label={h.label}
        data-testid="tour-callout"
        className="pointer-events-auto absolute flex flex-col gap-2 rounded-lg border bg-popover p-3 text-sm text-popover-foreground shadow-lg"
        style={{ left: pos.left, top: pos.top, width: Math.min(WIDTH, window.innerWidth - 2 * GAP) }}
      >
        <Markdown text={h.text} />
        <div className="flex justify-end">
          <Button size="sm" data-testid="tour-next" disabled={busy} onClick={() => choose("ack")}>
            {h.next_label}
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
