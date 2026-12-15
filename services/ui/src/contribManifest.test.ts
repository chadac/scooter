/**
 * UI unit test for the runtime contrib manifest loader and the three places the app
 * merges it. It guards that a deployment's contrib rows reach the UI over the wire,
 * that a missing or broken manifest never takes the app down, and that no contrib row
 * is hardcoded in the app's own tables. The loader is driven through a stubbed `fetch`
 * because the failure modes worth testing (404, timeout, malformed body) only exist
 * there; module state is per test file in vitest, so every test loads first.
 * See contrib/ui-manifest.nix for what generates the document.
 */

import { afterEach, describe, it, expect, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  loadContribManifest,
  contribSources,
  contribToolCards,
  contribToolTitles,
  contribLinkProviders,
  contribSettingsTabs,
  contribInterruptRenderers,
  contribAnchors,
  contribPanels,
  contribSidebar,
  contribThreadHeaders,
  contribMarkdownFences,
  contribViews,
} from "./contribManifest.js";
import { sourceLabel, SourceBadge } from "./sourceIcon.js";
import { matchToolCall } from "./toolCallView.js";
import { linkProviders } from "./sessions.js";

/** One contrib's worth of the served document, shaped exactly as contrib/ui-manifest.nix emits it. */
const GITLAB_PATH = "M23.955 13.587l-1.342-4.135-2.664-8.189a.455.455 0 00-.867 0L16.418 9.45H7.582L4.919 1.263a.455.455 0 00-.867 0z";
const DOC = {
  sources: {
    gitlab: {
      label: "GitLab",
      color: "#FC6D26",
      linkProvider: true,
      icon: { viewBox: "0 0 24 24", path: GITLAB_PATH },
    },
  },
  toolCards: { gitlab_comment: { provider: "gitlab", argKey: "body", action: "commented on GitLab" } },
  toolTitles: { "comment on the gitlab mr": "gitlab_comment" },
  linkProviders: ["gitlab"],
};

/** Stub the global fetch the loader calls. */
function stubFetch(impl: (url: string, init?: RequestInit) => Promise<unknown>) {
  vi.stubGlobal("fetch", vi.fn(impl) as unknown as typeof fetch);
}

/** Serve a 200 with `doc` as the body. */
const serve = (doc: unknown) => stubFetch(async () => ({ ok: true, json: async () => doc }));

/** The route a deployment without contribs has: nothing there. */
const serve404 = () => stubFetch(async () => ({ ok: false, status: 404, json: async () => ({}) }));

const render = (source: string) => renderToStaticMarkup(createElement(SourceBadge, { source }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("loading the manifest", () => {
  it("fetches the same-origin route, uncached, and populates every getter", async () => {
    serve(DOC);
    await loadContribManifest();

    expect(fetch).toHaveBeenCalledWith("/contrib/manifest.json", expect.objectContaining({ cache: "no-store" }));
    expect(contribSources()).toHaveProperty("gitlab.label", "GitLab");
    expect(contribSources().gitlab.icon).toEqual({ viewBox: "0 0 24 24", path: GITLAB_PATH });
    expect(contribToolCards()).toHaveProperty("gitlab_comment.action", "commented on GitLab");
    expect(contribToolTitles()).toEqual({ "comment on the gitlab mr": "gitlab_comment" });
    expect(contribLinkProviders()).toEqual(["gitlab"]);
  });

  it("accepts a document missing every key (a deployment with no contribs)", async () => {
    serve({});
    await loadContribManifest();
    expect(contribSources()).toEqual({});
    expect(contribToolCards()).toEqual({});
    expect(contribToolTitles()).toEqual({});
    expect(contribLinkProviders()).toEqual([]);
  });

  it("drops only the rows that are malformed, keeping the rest of the document", async () => {
    serve({
      sources: {
        gitlab: DOC.sources.gitlab,
        noIcon: { label: "No Icon", color: "#000" },
        halfIcon: { label: "Half", color: "#000", icon: { viewBox: "0 0 24 24" } },
        noLabel: { color: "#000", icon: { viewBox: "0 0 24 24", path: "M0 0" } },
        notAnObject: "nope",
      },
      toolCards: {
        gitlab_comment: DOC.toolCards.gitlab_comment,
        broken: { provider: "gitlab", action: "did a thing" }, // no argKey
      },
      // A chip for a source that failed validation must not survive its row.
      linkProviders: ["gitlab", "noIcon", 7],
    });
    await loadContribManifest();

    expect(Object.keys(contribSources())).toEqual(["gitlab"]);
    expect(Object.keys(contribToolCards())).toEqual(["gitlab_comment"]);
    expect(contribLinkProviders()).toEqual(["gitlab"]);
    // The surviving row still works end to end.
    expect(sourceLabel("gitlab")).toBe("GitLab");
    expect(sourceLabel("noIcon")).toBe("noIcon");
  });
});

describe("a manifest the app cannot read leaves it on its built-ins", () => {
  /** Every getter empty, and the app's own sources still intact. */
  const expectBuiltinsOnly = () => {
    expect(contribSources()).toEqual({});
    expect(contribToolCards()).toEqual({});
    expect(contribLinkProviders()).toEqual([]);
    expect(linkProviders()).toEqual(["github", "slack"]);
    expect(sourceLabel("github")).toBe("GitHub");
    expect(render("github")).toContain("<svg");
    expect(matchToolCall("Respond in the Slack thread", { text: "hi" })).toMatchObject({ provider: "slack" });
  };

  it("a 404 (no contribs deployed)", async () => {
    serve404();
    await expect(loadContribManifest()).resolves.toBeUndefined();
    expectBuiltinsOnly();
  });

  it("a network error", async () => {
    stubFetch(async () => {
      throw new TypeError("Failed to fetch");
    });
    await expect(loadContribManifest()).resolves.toBeUndefined();
    expectBuiltinsOnly();
  });

  it("a body that is not JSON", async () => {
    stubFetch(async () => ({
      ok: true,
      json: async () => {
        throw new SyntaxError("Unexpected token < in JSON");
      },
    }));
    await expect(loadContribManifest()).resolves.toBeUndefined();
    expectBuiltinsOnly();
  });

  it("a JSON document of the wrong shape entirely", async () => {
    serve(["not", "an", "object"]);
    await loadContribManifest();
    expectBuiltinsOnly();
  });

  it("a hung fetch — the timeout is what makes main.tsx safe to block on", async () => {
    vi.useFakeTimers();
    stubFetch(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    );
    const load = loadContribManifest();
    // Before the load resolves the getters are empty rather than undefined.
    expect(contribSources()).toEqual({});
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(load).resolves.toBeUndefined();
    expectBuiltinsOnly();
  });
});

describe("the app merges a loaded manifest in", () => {
  it("resolves a contrib's label and DRAWS its icon through sourceIcon", async () => {
    serve(DOC);
    await loadContribManifest();

    expect(sourceLabel("gitlab")).toBe("GitLab");
    const html = render("gitlab");
    expect(html).toContain("source-icon");
    expect(html).toContain("<svg"); // the row's icon data, not a bundled component
    expect(html).toContain(GITLAB_PATH);
    expect(html).toContain('viewBox="0 0 24 24"');
    expect(html).toContain("#FC6D26");
  });

  it("resolves a contrib's tool card through toolCallView, by name AND by title", async () => {
    serve(DOC);
    await loadContribManifest();

    expect(matchToolCall("Scooter-env: Gitlab Comment", { body: "nit: rename" })).toEqual({
      provider: "gitlab",
      body: "nit: rename",
      action: "commented on GitLab",
    });
    expect(matchToolCall("Comment on the GitLab MR", { body: "hi" })).toMatchObject({ provider: "gitlab" });
  });

  it("offers a contrib's chip in the sidebar filter list, after the app's own", async () => {
    serve(DOC);
    await loadContribManifest();
    expect(linkProviders()).toEqual(["github", "slack", "gitlab"]);
  });
});

describe("the app no longer hardcodes a contrib's row", () => {
  it("keeps contrib names OUT of the app's own tables", async () => {
    serve404();
    await loadContribManifest();
    // With nothing served, what remains is the app's own list.
    expect(linkProviders()).toEqual(["github", "slack"]);
    expect(matchToolCall("Comment on the GitLab MR", { body: "x" })).toBeNull();
  });

  it("drops a contrib's row entirely when the manifest does not carry it", async () => {
    serve404();
    await loadContribManifest();
    // An absent contrib falls back to a neutral glyph with the raw name as its label.
    expect(render("gitlab")).toContain("lucide-link");
    expect(sourceLabel("gitlab")).toBe("gitlab");
  });

  it("still falls back for a source nobody declares", async () => {
    serve(DOC);
    await loadContribManifest();
    expect(render("datadog")).toContain("lucide-link");
    expect(sourceLabel("datadog")).toBe("datadog");
  });
});

describe("settings tabs", () => {
  const TAB = { contrib: "echo", label: "Echo", section: "integrations", order: 60, entry: "echo/ui/SettingsTab.tsx" };

  it("keeps a well-formed row, keyed by its id", async () => {
    serve({ settingsTabs: { echo: TAB, "echo-more": { ...TAB, label: "More" } } });
    await loadContribManifest();
    expect(contribSettingsTabs()).toEqual({ echo: TAB, "echo-more": { ...TAB, label: "More" } });
  });

  it("drops a malformed row without costing its neighbours", async () => {
    serve({
      settingsTabs: {
        echo: TAB,
        "no-label": { ...TAB, label: "" },
        "no-order": { ...TAB, order: "60" },
        "no-section": { ...TAB, section: undefined },
        "both-places": { ...TAB, parent: "skills" },
        "Bad_Id": TAB,
        // An entry outside the declaring contrib's ui/ could load another contrib's module.
        "foreign-entry": { ...TAB, entry: "aws/ui/SettingsTab.tsx" },
        "not-an-object": "echo",
      },
    });
    await loadContribManifest();
    expect(Object.keys(contribSettingsTabs())).toEqual(["echo"]);
  });

  it("keeps a row drawn inside a built-in, with no section", async () => {
    // The eval writes the unused one of section and parent as null.
    serve({ settingsTabs: { echo: { ...TAB, section: null, parent: "skills" } } });
    await loadContribManifest();
    const { section: _, ...rest } = TAB;
    expect(contribSettingsTabs()).toEqual({ echo: { ...rest, parent: "skills" } });
  });

  it("is empty when the manifest has no settingsTabs key", async () => {
    serve({});
    await loadContribManifest();
    expect(contribSettingsTabs()).toEqual({});
  });
});

describe("interrupt renderers", () => {
  const CARD = { contrib: "ask-user", entry: "ask-user/ui/QuestionCard.tsx" };

  it("keeps a well-formed row, keyed by its request kind", async () => {
    serve({ interruptRenderers: { "ask-user.questions": CARD } });
    await loadContribManifest();
    expect(contribInterruptRenderers()).toEqual({ "ask-user.questions": { ...CARD, placement: "approvals" } });
  });

  it("keeps a thread or overlay placement and reads anything else as the Approvals tab", async () => {
    serve({
      interruptRenderers: {
        "ask-user.inline": { ...CARD, placement: "thread" },
        "ask-user.over": { ...CARD, placement: "overlay" },
        "ask-user.odd": { ...CARD, placement: "sidebar" },
      },
    });
    await loadContribManifest();
    const r = contribInterruptRenderers();
    expect([r["ask-user.inline"]?.placement, r["ask-user.over"]?.placement, r["ask-user.odd"]?.placement])
      .toEqual(["thread", "overlay", "approvals"]);
  });

  it("drops a row outside its contrib's namespace or ui/, without costing its neighbours", async () => {
    serve({
      interruptRenderers: {
        "ask-user.questions": CARD,
        // A kind another contrib owns, or an entry from another contrib's ui/, would hijack it.
        "aws.questions": CARD,
        "ask-user.foreign": { ...CARD, entry: "aws/ui/Card.tsx" },
        "no-dot": { ...CARD, contrib: "no-dot" },
        "ask-user.no-entry": { contrib: "ask-user" },
      },
    });
    await loadContribManifest();
    expect(Object.keys(contribInterruptRenderers())).toEqual(["ask-user.questions"]);
  });

  it("is empty when the manifest has no interruptRenderers key", async () => {
    serve({});
    await loadContribManifest();
    expect(contribInterruptRenderers()).toEqual({});
  });
});

describe("panels and markdown fences", () => {
  const PANEL = { contrib: "shares", label: "Shares", order: 100, entry: "shares/ui/Panel.tsx" };
  const FENCE = { contrib: "shares", entry: "shares/ui/Embed.tsx" };

  it("keeps well-formed rows", async () => {
    serve({ panels: { shares: PANEL }, markdownFences: { "scooter-embed": FENCE } });
    await loadContribManifest();
    expect(contribPanels()).toEqual({ shares: PANEL });
    expect(contribMarkdownFences()).toEqual({ "scooter-embed": FENCE });
  });

  it("drops a row naming another contrib's module, without costing its neighbours", async () => {
    serve({
      panels: { shares: PANEL, aws: PANEL, echo: { ...PANEL, contrib: "echo" } },
      markdownFences: {
        "scooter-embed": FENCE,
        "foreign": { ...FENCE, entry: "aws/ui/Embed.tsx" },
        "Bad Lang": FENCE,
      },
    });
    await loadContribManifest();
    expect(Object.keys(contribPanels())).toEqual(["shares"]);
    expect(Object.keys(contribMarkdownFences())).toEqual(["scooter-embed"]);
  });

  it("is empty when the manifest has neither key", async () => {
    serve({});
    await loadContribManifest();
    expect(contribPanels()).toEqual({});
    expect(contribMarkdownFences()).toEqual({});
  });
});

describe("sidebar items", () => {
  const ITEM = { contrib: "tour", label: "Getting started", order: 100, entry: "tour/ui/SidebarItem.tsx" };

  it("keeps well-formed rows and drops one naming another contrib's module", async () => {
    serve({ sidebar: { tour: ITEM, aws: ITEM, echo: { ...ITEM, entry: "echo/../aws/ui/X.tsx" } } });
    await loadContribManifest();
    expect(contribSidebar()).toEqual({ tour: ITEM });
  });

  it("is empty when the manifest has no sidebar key", async () => {
    serve({});
    await loadContribManifest();
    expect(contribSidebar()).toEqual({});
  });
});

describe("thread headers", () => {
  const ITEM = { contrib: "tour", label: "Welcome", order: 100, entry: "tour/ui/Welcome.tsx" };

  it("keeps well-formed rows and drops one naming another contrib's module", async () => {
    serve({ threadHeaders: { tour: ITEM, aws: ITEM } });
    await loadContribManifest();
    expect(contribThreadHeaders()).toEqual({ tour: ITEM });
  });

  it("is empty when the manifest has no threadHeaders key", async () => {
    serve({});
    await loadContribManifest();
    expect(contribThreadHeaders()).toEqual({});
  });
});

describe("views", () => {
  const ROADMAP = { contrib: "demo", label: "Roadmap", order: 100, entry: "demo/ui/Roadmap.tsx" };

  it("keeps a well-formed view, listed in the switcher unless it says otherwise", async () => {
    serve({ views: { roadmap: ROADMAP, link: { ...ROADMAP, switcher: false } } });
    await loadContribManifest();
    expect(contribViews()).toEqual({ roadmap: { ...ROADMAP, switcher: true }, link: { ...ROADMAP, switcher: false } });
  });

  it("keeps a view's badge only when it is the view's own contrib module", async () => {
    serve({
      views: {
        roadmap: { ...ROADMAP, badge: "demo/ui/useCount.tsx" },
        foreign: { ...ROADMAP, badge: "other/ui/useCount.tsx" },
        none: { ...ROADMAP, badge: null },
      },
    });
    await loadContribManifest();
    const views = contribViews();
    expect(views.roadmap.badge).toBe("demo/ui/useCount.tsx");
    expect(views.foreign).toBeDefined();
    expect("badge" in views.foreign).toBe(false);
    expect("badge" in views.none).toBe(false);
  });

  it("drops a view with a bad id, another contrib's module or no order", async () => {
    serve({
      views: {
        roadmap: ROADMAP,
        Roadmap: ROADMAP,
        foreign: { ...ROADMAP, entry: "other/ui/Roadmap.tsx" },
        unordered: { contrib: "demo", label: "X", entry: "demo/ui/Roadmap.tsx" },
      },
    });
    await loadContribManifest();
    expect(Object.keys(contribViews())).toEqual(["roadmap"]);
  });

  it("is empty when the manifest has none", async () => {
    serve({});
    await loadContribManifest();
    expect(contribViews()).toEqual({});
  });
});

describe("anchors", () => {
  const REVEAL = { route: "settings/ssh", drawer: null, panelTab: null };

  it("keeps a core and a contrib row", async () => {
    serve({
      anchors: {
        composer: { contrib: null, label: "Message box", description: "Write here.", reveal: { route: "chat", drawer: null, panelTab: null } },
        "settings.ssh": { contrib: "ssh", label: "SSH key settings", description: "", reveal: REVEAL },
      },
    });
    await loadContribManifest();
    expect(contribAnchors()).toEqual({
      composer: { contrib: null, label: "Message box", description: "Write here.", reveal: { route: "chat", drawer: null, panelTab: null } },
      "settings.ssh": { contrib: "ssh", label: "SSH key settings", description: "", reveal: REVEAL },
    });
  });

  it("drops a row with a bad id or no label, and a reveal step it does not know", async () => {
    serve({
      anchors: {
        "Bad Id": { contrib: null, label: "x", reveal: {} },
        "ssh.nolabel": { contrib: "ssh", reveal: {} },
        "ssh.key": { contrib: "ssh", label: "Key", reveal: { route: "https://evil.example", drawer: "top", panelTab: "session" } },
      },
    });
    await loadContribManifest();
    expect(contribAnchors()).toEqual({
      "ssh.key": { contrib: "ssh", label: "Key", description: "", reveal: { route: null, drawer: null, panelTab: "session" } },
    });
  });
});
