// @vitest-environment jsdom
/** The Chats list: a row's age, touch drops, and focus after a menu hands off. */

import { describe, it, expect, vi, beforeEach } from "vitest";

const moveTo = vi.fn(async () => true);
vi.mock("./folders.js", async (orig) => ({ ...(await orig<typeof import("./folders.js")>()), moveTo }));

const { ago, dropConversation, keepHandedOffFocus } = await import("./Sidebar.js");
const { sessionStore } = await import("./sessions.js");

const withTarget = (v: string) => {
  const el = document.createElement("div");
  el.setAttribute("data-drop-target", v);
  return el;
};

describe("ago", () => {
  it("says now under a minute, then the short span", () => {
    expect(ago(1_000, 30_000)).toBe("now");
    expect(ago(0, 3 * 60_000)).toBe("3m");
    expect(ago(0, 2 * 3_600_000)).toBe("2h");
  });
});

describe("dropConversation", () => {
  beforeEach(() => moveTo.mockClear());

  it("moves the dropped conversation into the target folder, or Recent", () => {
    const id = sessionStore.newSession();
    const s = sessionStore.get().sessions.find((x) => x.id === id)!;
    dropConversation(id, withTarget("f1"));
    expect(moveTo).toHaveBeenLastCalledWith(s, "f1");
    dropConversation(id, withTarget("recent"));
    expect(moveTo).toHaveBeenLastCalledWith(s, null);
  });

  it("ignores an unknown conversation or a target without a folder", () => {
    dropConversation("nope", withTarget("f1"));
    const id = sessionStore.newSession();
    dropConversation(id, document.createElement("div"));
    expect(moveTo).not.toHaveBeenCalled();
  });
});

describe("keepHandedOffFocus", () => {
  const close = () => new Event("focusScope.autoFocusOnUnmount", { cancelable: true });

  it("returns focus to the trigger when nothing else holds it", () => {
    (document.activeElement as HTMLElement | null)?.blur();
    const e = close();
    keepHandedOffFocus(e);
    expect(e.defaultPrevented).toBe(false);
  });

  it("keeps focus in a surface the menu opened before it closed", () => {
    const input = document.body.appendChild(document.createElement("input"));
    input.focus();
    const e = close();
    keepHandedOffFocus(e);
    expect(e.defaultPrevented).toBe(true);
    input.remove();
  });
});
