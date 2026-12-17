/** The keep-awake row in the Session tab and its formatting helpers. */

import { describe, it, expect } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { formatIdle, formatUntil, KeepAwakeRow, parseHours } from "./KeepAwake.js";
import { WorkspacePanelView } from "./WorkspacePanel.js";

const noop = () => {};
const row = { choices: [6, 12, 24, 48], idleSuspendMs: 30 * 60_000, saving: false, error: null, onHold: noop, onRelease: noop };

describe("KeepAwakeRow", () => {
  it("not held: warns about the idle window and offers each duration", () => {
    const html = renderToStaticMarkup(createElement(KeepAwakeRow, row));
    expect(html).toContain("Suspends after 30 min idle");
    for (const h of row.choices) expect(html).toContain(`data-testid="keep-awake-${h}"`);
    expect(html).not.toContain("keep-awake-release");
  });

  it("held: shows the end and a Release button instead of the warning", () => {
    const html = renderToStaticMarkup(createElement(KeepAwakeRow, { ...row, until: Date.now() + 3_600_000 }));
    expect(html).toContain("Kept awake until");
    expect(html).toContain('data-testid="keep-awake-release"');
    expect(html).not.toContain("keep-awake-idle-hint");
  });

  it("an expired hold reads as not held", () => {
    const html = renderToStaticMarkup(createElement(KeepAwakeRow, { ...row, until: Date.now() - 1 }));
    expect(html).not.toContain("Kept awake until");
  });

  it("shows the server's error", () => {
    const html = renderToStaticMarkup(createElement(KeepAwakeRow, { ...row, error: "hours must be a whole number from 1 to 48" }));
    expect(html).toContain("hours must be a whole number from 1 to 48");
  });

  it("is drawn in the Session tab only while the workspace runs", () => {
    const base = { services: [], busy: {}, onStartWorkspace: noop, onStartService: noop, onStopService: noop, keepAwake: row };
    expect(renderToStaticMarkup(createElement(WorkspacePanelView, { ...base, state: "running" }))).toContain('data-testid="keep-awake"');
    expect(renderToStaticMarkup(createElement(WorkspacePanelView, { ...base, state: "suspended" }))).not.toContain('data-testid="keep-awake"');
  });
});

describe("formatting", () => {
  it("formats the idle window", () => {
    expect(formatIdle(30 * 60_000)).toBe("30 min");
    expect(formatIdle(60 * 60_000)).toBe("1h");
    expect(formatIdle(90 * 60_000)).toBe("1h 30 min");
  });

  it("names the weekday only when the hold ends on another day", () => {
    const now = new Date(2026, 11, 17, 9, 0).getTime();
    expect(formatUntil(new Date(2026, 11, 17, 15, 0).getTime(), now)).not.toMatch(/[A-Za-z]{3} /);
    expect(formatUntil(new Date(2026, 11, 18, 15, 0).getTime(), now)).toMatch(/^\S+ /);
  });

  it("parses a list of hours", () => {
    expect(parseHours("6, 12 24h")).toEqual([6, 12, 24]);
    expect(parseHours("6, soon")).toBeNull();
    expect(parseHours("1.5")).toBeNull();
  });
});
