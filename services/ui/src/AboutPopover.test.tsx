/** The header's about popover: the release and the source link. */

import { describe, it, expect } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { AboutContent } from "./AboutPopover.js";

describe("AboutContent", () => {
  it("shows the release version and links the repo in a new tab", () => {
    const html = renderToStaticMarkup(createElement(AboutContent, { version: "1.2.3" }));
    expect(html).toContain("v1.2.3");
    expect(html).toContain('href="https://github.com/chadac-me/scooter"');
    expect(html).toContain('target="_blank"');
  });
});
