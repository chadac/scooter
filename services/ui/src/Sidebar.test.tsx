// @vitest-environment jsdom
/** The phone Chats list: a row's age, and where a touch drop files a conversation. */

import { describe, it, expect, vi, beforeEach } from "vitest";

const moveTo = vi.fn(async () => true);
vi.mock("./folders.js", async (orig) => ({ ...(await orig<typeof import("./folders.js")>()), moveTo }));

const { ago, dropConversation } = await import("./Sidebar.js");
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
