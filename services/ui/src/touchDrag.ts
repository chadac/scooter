/**
 * Touch drag-and-drop over pointer events. HTML5 `draggable` never fires for a finger, so a
 * long press lifts the element instead: a ghost follows the finger, the `[data-drop-target]`
 * under it gets `data-drop-hover="true"`, the nearest scrollable ancestor scrolls near its
 * edges, and release over a target calls `onDrop`. The mouse keeps the HTML5 path.
 */
import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";

export interface TouchDragOptions<T> {
  payload: () => T;
  onDrop: (payload: T, target: HTMLElement) => void;
  enabled?: boolean;
  longPressMs?: number /* default 350 */;
  /** Called with true when the long press lifts the element and false when the drag ends. */
  onLiftChange?: (lifted: boolean) => void;
}

/** How far the finger may wander during the long press before it counts as a scroll. */
export const MOVE_TOLERANCE_PX = 8;
/** Distance from a scroll container's edge at which auto-scroll starts. */
export const EDGE_PX = 40;
/** Auto-scroll speed at the very edge, in pixels per frame. */
export const MAX_SCROLL_STEP = 14;

/** The drop target an element belongs to, if any. */
export function dropTargetOf(el: Element | null): HTMLElement | null {
  return (el?.closest("[data-drop-target]") as HTMLElement | null) ?? null;
}

/** The drop target under a viewport point. */
export function dropTargetAt(x: number, y: number, doc: Pick<Document, "elementFromPoint"> = document): HTMLElement | null {
  return dropTargetOf(doc.elementFromPoint(x, y));
}

/** Pixels to scroll along one axis for a finger at `pos` in a container spanning [start, end]: negative toward start. */
export function edgeScrollStep(pos: number, start: number, end: number, edge = EDGE_PX, max = MAX_SCROLL_STEP): number {
  if (end - start <= 2 * edge) edge = (end - start) / 4;
  if (edge <= 0) return 0;
  const fromStart = pos - start;
  const fromEnd = end - pos;
  if (fromStart < edge) return -Math.ceil(max * (1 - Math.max(0, fromStart) / edge));
  if (fromEnd < edge) return Math.ceil(max * (1 - Math.max(0, fromEnd) / edge));
  return 0;
}

/** Whether `el` can scroll along an axis (overflow allows it and there is content to scroll). */
export function canScroll(el: HTMLElement, axis: "x" | "y", style: (el: Element) => CSSStyleDeclaration = getComputedStyle): boolean {
  const overflow = axis === "x" ? style(el).overflowX : style(el).overflowY;
  if (overflow !== "auto" && overflow !== "scroll") return false;
  return axis === "x" ? el.scrollWidth > el.clientWidth : el.scrollHeight > el.clientHeight;
}

/** The nearest ancestor of `el` (inclusive) that scrolls along `axis`. */
export function scrollableAncestor(el: Element | null, axis: "x" | "y", style?: (el: Element) => CSSStyleDeclaration): HTMLElement | null {
  for (let n = el as HTMLElement | null; n && n.nodeType === 1; n = n.parentElement) {
    if (canScroll(n, axis, style)) return n;
  }
  return null;
}

/** The scroll steps (dx, dy) for a finger at (x, y): each axis scrolls its own nearest scrollable ancestor. */
export function autoScrollSteps(el: Element | null, x: number, y: number): Array<[HTMLElement, number, number]> {
  const out: Array<[HTMLElement, number, number]> = [];
  const sx = scrollableAncestor(el, "x");
  if (sx) {
    const r = sx.getBoundingClientRect();
    const dx = edgeScrollStep(x, r.left, r.right);
    if (dx) out.push([sx, dx, 0]);
  }
  const sy = scrollableAncestor(el, "y");
  if (sy) {
    const r = sy.getBoundingClientRect();
    const dy = edgeScrollStep(y, r.top, r.bottom);
    if (dy) out.push([sy, 0, dy]);
  }
  return out;
}

/** A floating copy of `el` that follows the finger; ids and test ids inside are stripped so locators stay unique. */
function makeGhost(el: HTMLElement): { node: HTMLElement; move: (x: number, y: number) => void } {
  const r = el.getBoundingClientRect();
  const node = el.cloneNode(true) as HTMLElement;
  for (const n of node.querySelectorAll("[data-testid],[id]")) {
    n.removeAttribute("data-testid");
    n.removeAttribute("id");
  }
  node.removeAttribute("id");
  node.removeAttribute("data-drop-target");
  node.setAttribute("data-testid", "touch-drag-ghost");
  node.setAttribute("aria-hidden", "true");
  Object.assign(node.style, {
    position: "fixed",
    left: `${r.left}px`,
    top: `${r.top}px`,
    width: `${r.width}px`,
    height: `${r.height}px`,
    margin: "0",
    listStyle: "none",
    pointerEvents: "none",
    zIndex: "2147483647",
    opacity: "0.9",
    boxShadow: "0 8px 24px rgba(0,0,0,.25)",
    transition: "none",
  } satisfies Partial<CSSStyleDeclaration>);
  document.body.appendChild(node);
  let originX: number | null = null;
  let originY = 0;
  return {
    node,
    move(x, y) {
      if (originX === null) {
        originX = x;
        originY = y;
      }
      node.style.transform = `translate(${x - originX}px, ${y - originY}px) scale(1.03)`;
    },
  };
}

/** Long-press-to-drag for touch and pen; spread the result onto the draggable element. */
export function useTouchDrag<T>(opts: TouchDragOptions<T>): {
  onPointerDown: (e: React.PointerEvent<HTMLElement>) => void;
  "data-touch-dragging"?: "true";
} {
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const [lifted, setLifted] = useState(false);
  const cleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => () => cleanupRef.current?.(), []);

  const onPointerDown = useCallback((e: React.PointerEvent<HTMLElement>) => {
    const { enabled = true, longPressMs = 350 } = optsRef.current;
    if (!enabled || (e.pointerType !== "touch" && e.pointerType !== "pen") || !e.isPrimary) return;
    cleanupRef.current?.();
    const el = e.currentTarget;
    const pointerId = e.pointerId;
    const startX = e.clientX;
    const startY = e.clientY;
    let x = startX;
    let y = startY;
    let isLifted = false;
    let ghost: ReturnType<typeof makeGhost> | null = null;
    let hover: HTMLElement | null = null;
    let frame = 0;
    const prevTouchAction = el.style.touchAction;
    // A held draggable starts the browser's own touch drag (Chrome, iOS), which cancels this pointer.
    const prevDraggable = el.draggable;
    el.draggable = false;
    const prevCallout = el.style.getPropertyValue("-webkit-touch-callout");
    el.style.setProperty("-webkit-touch-callout", "none");
    // Set once the browser cancels a lifted pointer; touch events then carry the drag.
    let pointerGone = false;

    const setHover = (t: HTMLElement | null) => {
      if (t === hover) return;
      hover?.removeAttribute("data-drop-hover");
      hover = t;
      hover?.setAttribute("data-drop-hover", "true");
    };
    const tick = () => {
      for (const [s, dx, dy] of autoScrollSteps(document.elementFromPoint(x, y), x, y)) s.scrollBy(dx, dy);
      setHover(dropTargetAt(x, y));
      frame = requestAnimationFrame(tick);
    };
    const lift = () => {
      isLifted = true;
      el.style.touchAction = "none";
      ghost = makeGhost(el);
      ghost.move(x, y);
      navigator.vibrate?.(10);
      setLifted(true);
      optsRef.current.onLiftChange?.(true);
      setHover(dropTargetAt(x, y));
      frame = requestAnimationFrame(tick);
    };
    const timer = window.setTimeout(lift, longPressMs);

    const moveTo = (nx: number, ny: number) => {
      x = nx;
      y = ny;
      if (!isLifted) {
        if (Math.hypot(x - startX, y - startY) > MOVE_TOLERANCE_PX) end();
        return;
      }
      ghost?.move(x, y);
      setHover(dropTargetAt(x, y));
    };
    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      if (isLifted) ev.preventDefault();
      moveTo(ev.clientX, ev.clientY);
    };
    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      drop(ev.clientX, ev.clientY);
    };
    const drop = (ux: number, uy: number) => {
      if (!isLifted) return end();
      const target = dropTargetAt(ux, uy);
      // The lift already claimed this gesture; a click landing after it would open the card.
      const swallow = (c: Event) => {
        c.stopPropagation();
        c.preventDefault();
      };
      window.addEventListener("click", swallow, { capture: true, once: true });
      window.setTimeout(() => window.removeEventListener("click", swallow, { capture: true }), 400);
      end();
      if (target) optsRef.current.onDrop(optsRef.current.payload(), target);
    };
    const onCancel = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      // Once lifted, the card stays in hand until the finger lifts, whatever the browser decided.
      if (isLifted) pointerGone = true;
      else end();
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") end();
    };
    // touch-action set mid-gesture does not stop a pan the browser already allows; preventing touchmove does.
    const onTouchMove = (ev: TouchEvent) => {
      if (isLifted && ev.cancelable) ev.preventDefault();
      const t = ev.touches[0];
      if (pointerGone && t) moveTo(t.clientX, t.clientY);
    };
    const onTouchEnd = (ev: TouchEvent) => {
      if (ev.touches.length > 0) return;
      // The phone's own long press (text selection, menu) cancels a finger held still: no more
      // touch events come, so the targets stay up and the next tap picks one.
      if (ev.type === "touchcancel" && isLifted) return strand();
      if (!pointerGone) return;
      const t = ev.changedTouches[0];
      if (!t) end();
      else drop(t.clientX, t.clientY);
    };
    const strand = () => {
      cancelAnimationFrame(frame);
      ghost?.node.remove();
      ghost = null;
      setHover(null);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("touchmove", onTouchMove);
      window.addEventListener("click", onTap, true);
    };
    const onTap = (ev: MouseEvent) => {
      ev.stopPropagation();
      ev.preventDefault();
      const target = dropTargetOf(ev.target as Element | null);
      end();
      if (target) optsRef.current.onDrop(optsRef.current.payload(), target);
    };
    const onBlock = (ev: Event) => ev.preventDefault();

    function end() {
      window.clearTimeout(timer);
      cancelAnimationFrame(frame);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("touchmove", onTouchMove);
      window.removeEventListener("touchend", onTouchEnd);
      window.removeEventListener("touchcancel", onTouchEnd);
      window.removeEventListener("contextmenu", onBlock, true);
      window.removeEventListener("dragstart", onBlock, true);
      window.removeEventListener("selectstart", onBlock, true);
      window.removeEventListener("click", onTap, true);
      setHover(null);
      ghost?.node.remove();
      ghost = null;
      el.draggable = prevDraggable;
      el.style.setProperty("-webkit-touch-callout", prevCallout);
      if (isLifted) {
        el.style.touchAction = prevTouchAction;
        setLifted(false);
        optsRef.current.onLiftChange?.(false);
      }
      isLifted = false;
      if (cleanupRef.current === end) cleanupRef.current = null;
    }

    window.addEventListener("pointermove", onMove, { passive: false });
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("keydown", onKey);
    window.addEventListener("touchmove", onTouchMove, { passive: false });
    window.addEventListener("touchend", onTouchEnd);
    window.addEventListener("touchcancel", onTouchEnd);
    // A long press would otherwise open the context menu, select text or start a native drag.
    window.addEventListener("contextmenu", onBlock, true);
    window.addEventListener("dragstart", onBlock, true);
    window.addEventListener("selectstart", onBlock, true);
    cleanupRef.current = end;
  }, []);

  return lifted ? { onPointerDown, "data-touch-dragging": "true" } : { onPointerDown };
}
