import { describe, expect, it } from "vitest";

import { canScroll, dropTargetAt, dropTargetOf, edgeScrollStep, EDGE_PX, MAX_SCROLL_STEP, scrollableAncestor } from "./touchDrag.js";

type Fake = {
  nodeType: number;
  parentElement: Fake | null;
  attrs: Record<string, string>;
  style: { overflowX: string; overflowY: string };
  scrollWidth: number;
  clientWidth: number;
  scrollHeight: number;
  clientHeight: number;
  closest: (sel: string) => Fake | null;
};

/** A minimal element: `closest` understands only `[attr]` selectors. */
function node(parent: Fake | null, init: Partial<Omit<Fake, "closest" | "parentElement">> = {}): Fake {
  const n: Fake = {
    nodeType: 1,
    parentElement: parent,
    attrs: {},
    style: { overflowX: "visible", overflowY: "visible" },
    scrollWidth: 100,
    clientWidth: 100,
    scrollHeight: 100,
    clientHeight: 100,
    ...init,
    closest(sel) {
      const attr = sel.slice(1, -1);
      for (let c: Fake | null = n; c; c = c.parentElement) if (attr in c.attrs) return c;
      return null;
    },
  };
  return n;
}
const styleOf = (el: Element) => (el as unknown as Fake).style as unknown as CSSStyleDeclaration;

describe("drop target resolution", () => {
  const strip = node(null);
  const column = node(strip, { attrs: { "data-drop-target": "" } });
  const card = node(column);
  const inner = node(card);
  const asEl = (f: Fake) => f as unknown as Element;

  it("finds the enclosing drop target", () => {
    expect(dropTargetOf(asEl(inner))).toBe(column);
    expect(dropTargetOf(asEl(column))).toBe(column);
  });
  it("is null outside any target or with nothing under the finger", () => {
    expect(dropTargetOf(asEl(strip))).toBeNull();
    expect(dropTargetOf(null)).toBeNull();
  });
  it("resolves the element under a point", () => {
    const doc = { elementFromPoint: (x: number) => (x < 50 ? asEl(inner) : null) };
    expect(dropTargetAt(10, 10, doc)).toBe(column);
    expect(dropTargetAt(90, 10, doc)).toBeNull();
  });
});

describe("edge auto-scroll", () => {
  it("does nothing away from the edges", () => {
    expect(edgeScrollStep(200, 0, 400)).toBe(0);
    expect(edgeScrollStep(EDGE_PX, 0, 400)).toBe(0);
  });
  it("scrolls toward the near edge, faster closer to it", () => {
    expect(edgeScrollStep(0, 0, 400)).toBe(-MAX_SCROLL_STEP);
    expect(edgeScrollStep(400, 0, 400)).toBe(MAX_SCROLL_STEP);
    const near = edgeScrollStep(395, 0, 400);
    const far = edgeScrollStep(370, 0, 400);
    expect(near).toBeGreaterThan(far);
    expect(far).toBeGreaterThan(0);
    expect(edgeScrollStep(5, 0, 400)).toBeLessThan(0);
  });
  it("clamps past the edge and respects the container offset", () => {
    expect(edgeScrollStep(-30, 0, 400)).toBe(-MAX_SCROLL_STEP);
    expect(edgeScrollStep(1010, 600, 1000)).toBe(MAX_SCROLL_STEP);
    expect(edgeScrollStep(800, 600, 1000)).toBe(0);
  });
  it("shrinks the edge zone for small containers so the middle never scrolls", () => {
    expect(edgeScrollStep(30, 0, 60)).toBe(0);
    expect(edgeScrollStep(2, 0, 60)).toBeLessThan(0);
    expect(edgeScrollStep(0, 0, 0)).toBe(0);
  });
});

describe("scrollable ancestor", () => {
  const page = node(null, { style: { overflowX: "hidden", overflowY: "auto" }, scrollHeight: 900, clientHeight: 800 });
  const strip = node(page, { style: { overflowX: "auto", overflowY: "hidden" }, scrollWidth: 1600, clientWidth: 390 });
  const lane = node(strip, { style: { overflowX: "visible", overflowY: "auto" }, scrollHeight: 100, clientHeight: 100 });
  const card = node(lane);
  const asEl = (f: Fake) => f as unknown as Element;

  it("needs overflow that scrolls and content past the box", () => {
    expect(canScroll(asEl(strip) as HTMLElement, "x", styleOf)).toBe(true);
    expect(canScroll(asEl(strip) as HTMLElement, "y", styleOf)).toBe(false);
    expect(canScroll(asEl(lane) as HTMLElement, "y", styleOf)).toBe(false);
  });
  it("picks the nearest per axis, skipping ones with nothing to scroll", () => {
    expect(scrollableAncestor(asEl(card), "x", styleOf)).toBe(strip);
    expect(scrollableAncestor(asEl(card), "y", styleOf)).toBe(page);
    expect(scrollableAncestor(null, "x", styleOf)).toBeNull();
  });
});
