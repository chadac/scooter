import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DRAFT_SYNC_DELAY_MS, DraftSync } from "./composerDraft";

describe("DraftSync", () => {
  let writes: string[];
  let sync: DraftSync;
  beforeEach(() => {
    vi.useFakeTimers();
    writes = [];
    sync = new DraftSync((t) => writes.push(t), "");
  });
  afterEach(() => vi.useRealTimers());

  it("writes the first character at once, so isEmpty flips", () => {
    sync.edit("h");
    expect(writes).toEqual(["h"]);
  });

  it("batches typing into one write after a pause", () => {
    sync.edit("h");
    sync.edit("he");
    sync.edit("hel");
    sync.edit("hell");
    expect(writes).toEqual(["h"]);
    vi.advanceTimersByTime(DRAFT_SYNC_DELAY_MS - 1);
    expect(writes).toEqual(["h"]);
    vi.advanceTimersByTime(1);
    expect(writes).toEqual(["h", "hell"]);
  });

  it("writes at once when the draft is cleared", () => {
    sync.edit("h");
    sync.edit("hi");
    sync.edit("");
    expect(writes).toEqual(["h", ""]);
    vi.runAllTimers();
    expect(writes).toEqual(["h", ""]);
  });

  it("flushes a pending draft before a send", () => {
    sync.edit("h");
    sync.edit("hi");
    sync.flush();
    expect(writes).toEqual(["h", "hi"]);
    expect(sync.pending).toBe(false);
    sync.flush();
    expect(writes).toEqual(["h", "hi"]);
  });

  it("ignores the store echoing its own write", () => {
    sync.edit("h");
    sync.edit("hi");
    expect(sync.external("h")).toBeNull();
    vi.runAllTimers();
    expect(writes).toEqual(["h", "hi"]);
  });

  it("adopts text the store set itself and drops the pending write", () => {
    sync.edit("h");
    sync.edit("hi");
    expect(sync.external("")).toBe("");
    vi.runAllTimers();
    expect(writes).toEqual(["h"]);
    sync.edit("n");
    expect(writes).toEqual(["h", "n"]);
  });
});
