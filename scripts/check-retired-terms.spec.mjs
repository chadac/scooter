import { describe, expect, it } from "vitest";

import { hits, regressions } from "./check-retired-terms.mjs";

describe("hits", () => {
  it("finds our own uses, identifiers included", () => {
    expect(
      hits("stop the sandbox\nconst sandboxRef = 1;\nfine").map((h) => h.line),
    ).toEqual([1, 2]);
  });

  it("ignores the upstream API, Nix's build sandbox, iframes and kept DB names", () => {
    const text = [
      "image: agent-sandbox-controller",
      'kind: "sandboxes",',
      "GET /apis/extensions.agents.x-k8s.io/v1alpha1/sandboxclaims",
      "nix.settings.sandbox = false;",
      "turn on Nix's build sandbox",
      "systemctl status nix-sandbox-probe",
      '<iframe sandbox="allow-scripts">',
      'sandboxRef: text("sandbox_ref"),',
    ].join("\n");
    expect(hits(text).map((h) => h.line)).toEqual([8]);
  });

  it("ignores the capitalised CRD kind", () => {
    expect(hits("kind: Sandbox")).toEqual([]);
  });
});

describe("regressions", () => {
  const change = (before, after, path = "a.ts") => ({ path, before, after });

  it("passes an edit to a line that already said sandbox", () => {
    expect(
      regressions([change("the sandbox is up", "the sandbox is now up")]),
    ).toEqual([]);
  });

  it("fails a new use, counting from zero in a new file", () => {
    expect(regressions([change("x", "x sandbox")]).map((c) => c.added)).toEqual(
      [1],
    );
    expect(
      regressions([change(null, "sandbox sandbox")]).map((c) => c.added),
    ).toEqual([2]);
  });

  it("skips deletions, binaries and the CHANGELOG", () => {
    const changes = [
      change("sandbox", null),
      change(null, "sandbox\0"),
      change("", "sandbox", "CHANGELOG.md"),
    ];
    expect(regressions(changes)).toEqual([]);
  });
});
