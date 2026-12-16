// useAgentImage: the chat's image policy, as contrib UI sees it.

import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

import { remoteImageConsent, useAgentImage, type AgentImage } from "./markdownImagePolicy.js";

function seen(src: string | undefined, base = ""): AgentImage {
  let out: AgentImage | undefined;
  const Probe = () => {
    out = useAgentImage(src, base);
    return null;
  };
  renderToStaticMarkup(<Probe />);
  return out!;
}

describe("useAgentImage", () => {
  it("shows the conversation's assets under the API base, and raster data", () => {
    expect(seen("/conversations/c1/assets/a.png", "/api")).toEqual({ status: "show", src: "/api/conversations/c1/assets/a.png" });
    expect(seen("data:image/png;base64,QUJD").status).toBe("show");
  });

  it("asks before a remote image, and load() records the reader's choice", () => {
    const src = "https://example.com/salmon.jpg";
    const img = seen(src);
    expect(img).toMatchObject({ status: "ask", host: "example.com" });
    expect(remoteImageConsent.has(src)).toBe(false);
    if (img.status === "ask") img.load();
    expect(remoteImageConsent.has(src)).toBe(true);
  });

  it("blocks workspace paths, svg and other schemes", () => {
    for (const src of ["/workspace/a.png", "https://x.io/a.svg", "javascript:alert(1)", "data:image/svg+xml;base64,AA", undefined]) {
      expect(seen(src).status).toBe("blocked");
    }
  });
});
