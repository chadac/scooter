/**
 * Settings → Privacy: which choice for automated senders shows as current, and when the
 * user can go back to the deployment's default.
 */

import { describe, it, expect } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { AutomatedSendersChoice } from "./PrivacySection.js";
import type { UserPrivacyView } from "./client.js";

const render = (view: UserPrivacyView) =>
  renderToStaticMarkup(createElement(AutomatedSendersChoice, { view, busy: false, onChoose: () => {} }));
const checked = (html: string) => [...html.matchAll(/aria-checked="true" data-testid="automated-(\w+)"/g)].map((m) => m[1]);

describe("AutomatedSendersChoice", () => {
  it("checks the deployment's default until the user chooses, with no reset", () => {
    const html = render({ configurable: true, default: "trust", automatedSenders: null });
    expect(checked(html)).toEqual(["trust"]);
    expect(html).not.toContain("automated-reset");
  });

  it("checks the user's choice and offers the default back", () => {
    const html = render({ configurable: true, default: "trust", automatedSenders: "hold" });
    expect(checked(html)).toEqual(["hold"]);
    expect(html).toContain("automated-reset");
  });

  it("can't be changed without a database", () => {
    const html = render({ configurable: false, default: "drop", automatedSenders: null });
    expect(html.match(/disabled=""/g)).toHaveLength(4);
    expect(html).toContain("no database");
  });
});
