/** The Workspace panel view (pure): pod status plus the web services when running, or a Start prompt when the pod is down. */

import { describe, it, expect } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { WorkspacePanelView } from "./WorkspacePanel.js";

const noop = () => {};
const base = { services: [], busy: {}, onStartWorkspace: noop, onStartService: noop, onStopService: noop };

describe("WorkspacePanelView", () => {
  it("running: shows Running, no Start-workspace button", () => {
    const html = renderToStaticMarkup(createElement(WorkspacePanelView, { ...base, state: "running" }));
    expect(html).toContain('data-state="running"');
    expect(html).not.toContain('data-testid="sandbox-start"');
  });

  it("running with services: lists them (start/stop rows)", () => {
    const html = renderToStaticMarkup(
      createElement(WorkspacePanelView, {
        ...base,
        state: "running",
        services: [
          { name: "marimo", displayName: "marimo", url: "/c/x/marimo/", running: true },
          { name: "vscode", displayName: "VS Code", url: "/c/x/vscode/", running: false },
        ],
      }),
    );
    expect(html).toContain("service-list");
    expect(html).toContain("service-stop"); // marimo running
    expect(html).toContain("service-start"); // vscode stopped
  });

  it("suspended: shows Suspended + a Start-workspace button, no service list", () => {
    const html = renderToStaticMarkup(createElement(WorkspacePanelView, { ...base, state: "suspended" }));
    expect(html).toContain('data-state="suspended"');
    expect(html).toContain('data-testid="sandbox-start"');
    expect(html).toMatch(/data-testid="sandbox-start"[^>]*>Start</);
    expect(html).not.toContain("service-list");
  });

  it("starting: the Start button is disabled + shows Starting…", () => {
    const html = renderToStaticMarkup(createElement(WorkspacePanelView, { ...base, state: "starting" }));
    expect(html).toContain('data-state="starting"');
    expect(html).toContain("disabled");
    expect(html).toContain("Starting…");
  });

  it("ended: no Start button", () => {
    const html = renderToStaticMarkup(createElement(WorkspacePanelView, { ...base, state: "ended" }));
    expect(html).toContain('data-state="ended"');
    expect(html).not.toContain('data-testid="sandbox-start"');
  });

  it("shows the owner when the conversation is owned", () => {
    const html = renderToStaticMarkup(
      createElement(WorkspacePanelView, { ...base, state: "running", owner: "alice@x.io" }),
    );
    expect(html).toContain('data-testid="sandbox-owner"');
    expect(html).toContain("alice@x.io");
  });

  it("hides the owner field when unowned (no meaningless blank)", () => {
    for (const owner of [undefined, null, ""]) {
      const html = renderToStaticMarkup(
        createElement(WorkspacePanelView, { ...base, state: "running", owner }),
      );
      expect(html).not.toContain('data-testid="sandbox-owner"');
    }
  });

  it("shows the limits, falling back to requests for an unset limit", () => {
    const html = renderToStaticMarkup(
      createElement(WorkspacePanelView, {
        ...base,
        state: "running",
        resources: { requests: { cpu: "500m", memory: "1Gi" }, limits: { memory: "4Gi" } },
      }),
    );
    expect(html).toContain('data-testid="sandbox-resources"');
    expect(html).toMatch(/data-testid="sandbox-resources-cpu"[\s\S]*>500m CPU</);
    expect(html).toMatch(/data-testid="sandbox-resources-memory"[\s\S]*>4Gi</);
    expect(html).not.toContain("1Gi");
  });

  it("shows resources even while SUSPENDED (the size applies to the next pod)", () => {
    const html = renderToStaticMarkup(
      createElement(WorkspacePanelView, {
        ...base,
        state: "suspended",
        resources: { requests: { cpu: "2", memory: "2Gi", gpu: 1 } },
      }),
    );
    expect(html).toContain('data-testid="sandbox-resources"');
    expect(html).toContain("2 CPU");
    expect(html).toContain("1 GPU");
  });

  it("hides the resources section when absent or all-empty (fake mode / no broker)", () => {
    for (const resources of [undefined, null, {}, { requests: {}, limits: {} }] as const) {
      const html = renderToStaticMarkup(
        createElement(WorkspacePanelView, { ...base, state: "running", resources }),
      );
      expect(html).not.toContain('data-testid="sandbox-resources"');
    }
  });

  it("shows the workspace size, and a resize in flight", () => {
    const at = (workspace: { requested: string; capacity?: string }) =>
      renderToStaticMarkup(createElement(WorkspacePanelView, { ...base, state: "running", workspace }));
    expect(at({ requested: "10Gi", capacity: "10Gi" })).toMatch(/data-testid="sandbox-resources-workspace"[\s\S]*>10Gi</);
    expect(at({ requested: "20Gi", capacity: "10Gi" })).toContain("10Gi (resizing to 20Gi)");
  });
});

describe("WorkspacePanelView — rescan services", () => {
  it("offers Rescan even when NO services are declared", () => {
    // After the agent adds the first service the panel still says "no services", so the button must be offered here.
    const html = renderToStaticMarkup(
      createElement(WorkspacePanelView, {
        ...base,
        state: "running",
        onRescanServices: noop,
      }),
    );
    expect(html).toContain('data-testid="sandbox-no-services"');
    expect(html).toContain('data-testid="sandbox-rescan-services"');
  });

  it("offers Rescan alongside an existing list", () => {
    const html = renderToStaticMarkup(
      createElement(WorkspacePanelView, {
        ...base,
        state: "running",
        services: [{ name: "marimo", displayName: "marimo", url: "/c/x/marimo/", running: true }],
        onRescanServices: noop,
      }),
    );
    expect(html).toContain('data-testid="sandbox-rescan-services"');
  });

  it("disables the button while a rescan is in flight", () => {
    const html = renderToStaticMarkup(
      createElement(WorkspacePanelView, {
        ...base,
        state: "running",
        onRescanServices: noop,
        rescanning: true,
      }),
    );
    expect(html).toContain("Rescanning");
    expect(html).toMatch(/data-testid="sandbox-rescan-services"[^>]*disabled/);
  });

  it("omits the button when no handler is wired", () => {
    const html = renderToStaticMarkup(createElement(WorkspacePanelView, { ...base, state: "running" }));
    expect(html).not.toContain('data-testid="sandbox-rescan-services"');
  });
});

describe("WorkspacePanelView — size picker", () => {
  const sizes = {
    small: { cpu: "1", memory: "2Gi" },
    medium: { cpu: "2", memory: "4Gi" },
    "gpu-small": { cpu: "4", memory: "16Gi", gpu: 1 },
  };

  it("renders the deployment's presets, GPU ones included", () => {
    const html = renderToStaticMarkup(
      createElement(WorkspacePanelView, { ...base, state: "running", sizes, onSelectSize: noop }),
    );
    expect(html).toContain('data-testid="sandbox-size-select"');
    expect(html).toContain("medium — 2 CPU · 4Gi");
    expect(html).toContain("gpu-small — 4 CPU · 16Gi · 1 GPU");
  });

  it("selects the preset matching the CURRENT allotment", () => {
    const html = renderToStaticMarkup(
      createElement(WorkspacePanelView, {
        ...base,
        state: "running",
        sizes,
        onSelectSize: noop,
        resources: { requests: { cpu: "1", memory: "2Gi" }, limits: { cpu: "1", memory: "2Gi" } },
      }),
    );
    // renderToStaticMarkup puts `selected` on the chosen <option>.
    expect(html).toMatch(/<option value="small" selected="">/);
  });

  it("does NOT match a CPU preset when the allotment carries a GPU", () => {
    // gpu-small and a cpu-only 4/16Gi preset differ only by the gpu count, so ignoring it would highlight the wrong preset.
    const html = renderToStaticMarkup(
      createElement(WorkspacePanelView, {
        ...base,
        state: "running",
        sizes: { ...sizes, big: { cpu: "4", memory: "16Gi" } },
        onSelectSize: noop,
        resources: { limits: { cpu: "4", memory: "16Gi", gpu: 1 } },
      }),
    );
    expect(html).toMatch(/<option value="gpu-small" selected="">/);
    expect(html).not.toMatch(/<option value="big" selected="">/);
  });

  it("tells apart presets that share limits but reserve different amounts", () => {
    const html = renderToStaticMarkup(
      createElement(WorkspacePanelView, {
        ...base,
        state: "running",
        sizes: { ...sizes, "medium-burst": { cpu: "2", memory: "4Gi", requests: { cpu: "500m" } } },
        onSelectSize: noop,
        resources: { requests: { cpu: "500m", memory: "4Gi" }, limits: { cpu: "2", memory: "4Gi" } },
      }),
    );
    expect(html).toMatch(/<option value="medium-burst" selected="">/);
    expect(html).not.toMatch(/<option value="medium" selected="">/);
  });

  it("shows Custom when the applied size matches no preset (agent-set raw values)", () => {
    const html = renderToStaticMarkup(
      createElement(WorkspacePanelView, {
        ...base,
        state: "running",
        sizes,
        onSelectSize: noop,
        resources: { limits: { cpu: "7", memory: "13Gi" } },
      }),
    );
    expect(html).toContain("Custom");
  });

  it("surfaces a rejection inline instead of silently reverting", () => {
    const html = renderToStaticMarkup(
      createElement(WorkspacePanelView, {
        ...base,
        state: "running",
        sizes,
        onSelectSize: noop,
        sizeError: 'Unknown size preset "huge". Available: small, medium',
      }),
    );
    expect(html).toContain('data-testid="sandbox-size-error"');
    expect(html).toContain("Unknown size preset");
  });

  it("says a recorded size waits for the next restart", () => {
    const html = renderToStaticMarkup(
      createElement(WorkspacePanelView, {
        ...base,
        state: "running",
        sizes,
        onSelectSize: noop,
        sizePendingRestart: true,
      }),
    );
    expect(html).toContain('data-testid="sandbox-size-pending"');
  });

  it("shows the selected preset's hint — the steer a first-time user needs", () => {
    const html = renderToStaticMarkup(
      createElement(WorkspacePanelView, {
        ...base,
        state: "running",
        sizes: { ...sizes, medium: { ...sizes.medium, hint: "Builds and test suites." } },
        onSelectSize: noop,
        resources: { limits: { cpu: "2", memory: "4Gi" } },
      }),
    );
    expect(html).toContain('data-testid="sandbox-size-hint"');
    expect(html).toContain("Builds and test suites.");
    // In the tooltip trigger, not inside an option label.
    expect(html).not.toMatch(/<option[^>]*>[^<]*Builds and test suites/);
  });

  it("shows no hint icon when there is nothing to say", () => {
    // No hint on the preset, no hints in the deployment, and Custom all render no icon.
    for (const props of [
      { sizes: { ...sizes, medium: { ...sizes.medium, hint: "" } }, resources: { limits: { cpu: "2", memory: "4Gi" } } },
      { sizes, resources: { limits: { cpu: "2", memory: "4Gi" } } },
      {
        sizes: { ...sizes, medium: { ...sizes.medium, hint: "Builds and test suites." } },
        resources: { limits: { cpu: "7", memory: "13Gi" } },
      },
    ]) {
      const html = renderToStaticMarkup(
        createElement(WorkspacePanelView, { ...base, state: "running", onSelectSize: noop, ...props }),
      );
      expect(html).not.toContain('data-testid="sandbox-size-hint"');
    }
  });

  it("shows the hint alongside the restart note, not instead of it", () => {
    // They answer different questions, so one must not suppress the other.
    const html = renderToStaticMarkup(
      createElement(WorkspacePanelView, {
        ...base,
        state: "running",
        sizes: { ...sizes, medium: { ...sizes.medium, hint: "Builds and test suites." } },
        onSelectSize: noop,
        resources: { limits: { cpu: "2", memory: "4Gi" } },
        sizePendingRestart: true,
      }),
    );
    expect(html).toContain('data-testid="sandbox-size-hint"');
    expect(html).toContain('data-testid="sandbox-size-pending"');
  });

  it("hides the picker when the deployment configured no presets, or no write path", () => {
    for (const props of [
      { sizes: {}, onSelectSize: noop },
      { sizes, onSelectSize: undefined }, // read-only (no broker)
    ]) {
      const html = renderToStaticMarkup(
        createElement(WorkspacePanelView, { ...base, state: "running", ...props }),
      );
      expect(html).not.toContain('data-testid="sandbox-size-select"');
    }
  });
});

describe("WorkspacePanelView — pending restart", () => {
  const pending = { image: { from: "os:old", to: "os:new" } };

  it("running with a newer image: shows Update available with a Restart button and what persists", () => {
    const html = renderToStaticMarkup(
      createElement(WorkspacePanelView, { ...base, state: "running", pendingRestart: pending, onRestartWorkspace: noop }),
    );
    expect(html).toContain('data-testid="sandbox-update-banner"');
    expect(html).toContain("Update available");
    expect(html).toContain('data-testid="sandbox-restart"');
    expect(html).toContain("/workspace");
  });

  it("a size-only change reads as a pending size, not an update", () => {
    const html = renderToStaticMarkup(
      createElement(WorkspacePanelView, { ...base, state: "running", pendingRestart: { size: true }, onRestartWorkspace: noop }),
    );
    expect(html).toContain("Size change pending");
    expect(html).not.toContain("Update available");
  });

  it("no banner unless running, since a start picks the update up", () => {
    for (const state of ["suspended", "starting", "ended", "unknown"] as const) {
      const html = renderToStaticMarkup(
        createElement(WorkspacePanelView, { ...base, state, pendingRestart: pending, onRestartWorkspace: noop }),
      );
      expect(html).not.toContain("sandbox-update-banner");
    }
  });

  it("disables Restart while a restart is in flight", () => {
    const html = renderToStaticMarkup(
      createElement(WorkspacePanelView, { ...base, state: "running", pendingRestart: pending, onRestartWorkspace: noop, restarting: true }),
    );
    expect(html).toMatch(/data-testid="sandbox-restart"[^>]*disabled/);
    expect(html).toContain("Restarting…");
  });

  it("no banner when nothing is pending", () => {
    const html = renderToStaticMarkup(
      createElement(WorkspacePanelView, { ...base, state: "running", pendingRestart: null, onRestartWorkspace: noop }),
    );
    expect(html).not.toContain("sandbox-update-banner");
  });

  it("offers Restart now on the pending-size note while running", () => {
    const html = renderToStaticMarkup(
      createElement(WorkspacePanelView, {
        ...base,
        state: "running",
        sizes: { small: { cpu: "1", memory: "2Gi" } },
        onSelectSize: noop,
        sizePendingRestart: true,
        onRestartWorkspace: noop,
      }),
    );
    expect(html).toContain('data-testid="sandbox-size-restart"');
  });

  it("offers Stop while running, and shows a lifecycle error inline", () => {
    const html = renderToStaticMarkup(
      createElement(WorkspacePanelView, { ...base, state: "running", onStopWorkspace: noop, lifecycleError: "conversation c2 is running" }),
    );
    expect(html).toContain('data-testid="sandbox-stop"');
    expect(html).toContain("conversation c2 is running");
  });
});
