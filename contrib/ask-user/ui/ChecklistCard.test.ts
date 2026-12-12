/** The checklist card reads the agent's groups defensively and starts from its suggestions. */

import { describe, it, expect } from "vitest";

import { checklistOf, initialChosen } from "./ChecklistCard.js";

describe("checklistOf", () => {
  it("keeps well-formed items, defaults the rest and drops empty groups", () => {
    const c = checklistOf({
      question: "Turn on which?",
      groups: [
        { label: "Data", items: [{ id: "snowflake", label: "Snowflake", checked: true }, { id: 3, label: "bad" }] },
        { label: "Empty", items: [] },
        { items: [{ id: "kagi", label: "Kagi", description: "search" }] },
      ],
    });
    expect(c).toEqual({
      question: "Turn on which?",
      submit_label: "Send",
      groups: [
        { label: "Data", items: [{ id: "snowflake", label: "Snowflake", description: "", checked: true }] },
        { label: "", items: [{ id: "kagi", label: "Kagi", description: "search", checked: false }] },
      ],
    });
    expect(initialChosen(c!)).toEqual(["snowflake"]);
  });
  it("is undefined for anything that isn't a checklist", () => {
    expect(checklistOf(null)).toBeUndefined();
    expect(checklistOf({ question: "Q", groups: [{ items: [] }] })).toBeUndefined();
    expect(checklistOf({ groups: [] })).toBeUndefined();
  });
});
