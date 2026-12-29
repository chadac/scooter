/**
 * The show_workspace_resources and set_workspace_resources MCP tool handlers. Validation
 * lives here (a bad quantity is refused before reaching the broker); the wiring's
 * setResources writes the size spec, applied on the next restart.
 */

import { describe, it, expect, vi } from "vitest";

import {
  handleShowWorkspaceResources,
  handleSetWorkspaceResources,
  handleRestartWorkspace,
  handleStopWorkspace,
  handleWaitForWorkspace,
  WEB_ACTIVE_WINDOW_MS,
  type WorkspaceResourceToolsWiring,
} from "../../src/agent/resourceTools.js";
import type { WorkspaceResources } from "../../src/session/resources.js";

function wiring(over: Partial<WorkspaceResourceToolsWiring> = {}): {
  deps: WorkspaceResourceToolsWiring;
  set: Array<[string, WorkspaceResources]>;
} {
  const set: Array<[string, WorkspaceResources]> = [];
  const deps: WorkspaceResourceToolsWiring = {
    currentResources: async () => ({ requests: { cpu: "500m", memory: "1Gi" }, limits: { memory: "4Gi" } }),
    setResources: vi.fn(async (id: string, r: WorkspaceResources) => {
      set.push([id, r]);
      return true;
    }),
    ...over,
  };
  return { deps, set };
}

describe("show_workspace_resources", () => {
  it("renders the current cpu / memory (requests + limits)", async () => {
    const res = await handleShowWorkspaceResources(wiring().deps, "c1");
    const text = res.content[0].text;
    expect(text).toContain("500m");
    expect(text).toContain("1Gi");
    expect(text).toContain("4Gi");
  });

  it("renders (default) when nothing is stored", async () => {
    const res = await handleShowWorkspaceResources(wiring({ currentResources: async () => ({}) }).deps, "c1");
    expect(res.content[0].text).toContain("(default)");
  });
});

describe("set_workspace_resources", () => {
  it("maps flat args → WorkspaceResources and calls setResources, noting the next-restart apply", async () => {
    const { deps, set } = wiring();
    const res = await handleSetWorkspaceResources(deps, "c1", { limitMemory: "8Gi", requestCpu: "2" });
    expect(res.isError).toBeFalsy();
    expect(set).toHaveLength(1);
    expect(set[0][0]).toBe("c1");
    expect(set[0][1]).toEqual({ requests: { cpu: "2" }, limits: { memory: "8Gi" } });
    expect(res.content[0].text.toLowerCase()).toContain("restart");
  });

  it("maps gpu args on both sides", async () => {
    const { deps, set } = wiring();
    await handleSetWorkspaceResources(deps, "c1", { requestGpu: 1, limitGpu: 1 });
    expect(set[0][1]).toEqual({ requests: { gpu: 1 }, limits: { gpu: 1 } });
  });

  it("REFUSES a bad quantity (isError, names the field) and never calls setResources", async () => {
    const { deps, set } = wiring();
    const res = await handleSetWorkspaceResources(deps, "c1", { limitMemory: "8gb" });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/memory|8gb/i);
    expect(set).toEqual([]);
  });

  it("surfaces a setResources rejection (e.g. the broker write failed) as an error", async () => {
    const { deps } = wiring({
      setResources: vi.fn(async () => {
        throw new Error("broker set size failed: 500");
      }),
    });
    const res = await handleSetWorkspaceResources(deps, "c1", { limitMemory: "8Gi" });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("broker set size failed");
  });
});

describe("show_workspace_resources — the deployment's size presets", () => {
  const sizes = {
    small: { cpu: "1", memory: "2Gi", hint: "A single service, small repos." },
    large: { cpu: "4", memory: "16Gi", hint: "Parallel builds, large test runs." },
    "gpu-small": { cpu: "4", memory: "16Gi", gpu: 1 },
    burst: { cpu: "8", memory: "16Gi", requests: { cpu: "1", memory: "4Gi" } },
  };

  it("lists the presets, marks the default, and carries each deployment hint", async () => {
    const { deps } = wiring({ availableSizes: async () => ({ sizes, default: "small" }) });
    const text = (await handleShowWorkspaceResources(deps, "c1")).content[0].text;
    expect(text).toContain("small: 1 CPU, 2Gi");
    expect(text).toContain("large: 4 CPU, 16Gi");
    // Without the hint the model picks by guessing at numbers.
    expect(text).toContain("Parallel builds, large test runs.");
    expect(text).toMatch(/small:.*\(default\)/);
  });

  it("renders a GPU preset's gpu count, and omits the dash when a preset has no hint", async () => {
    const { deps } = wiring({ availableSizes: async () => ({ sizes, default: "small" }) });
    const line = (await handleShowWorkspaceResources(deps, "c1")).content[0].text
      .split("\n")
      .find((l) => l.startsWith("- gpu-small:"))!;
    expect(line).toContain("1 GPU");
    expect(line).not.toContain("—");
  });

  it("says how much a preset with lowered requests reserves, beside each limit", async () => {
    const { deps } = wiring({ availableSizes: async () => ({ sizes, default: "small" }) });
    const text = (await handleShowWorkspaceResources(deps, "c1")).content[0].text;
    expect(text).toContain("burst: 8 CPU (1 reserved), 16Gi (4Gi reserved)");
    expect(text).toContain("small: 1 CPU, 2Gi");
  });

  it("still reports the CURRENT size when the preset lookup fails (advice is not load-bearing)", async () => {
    const { deps } = wiring({
      availableSizes: async () => {
        throw new Error("broker unreachable");
      },
    });
    const res = await handleShowWorkspaceResources(deps, "c1");
    expect(res.isError).toBeUndefined();
    expect(res.content[0].text).toContain("500m");
  });

  it("omits the preset block entirely when the deployment configured none", async () => {
    const { deps } = wiring({ availableSizes: async () => ({ sizes: {}, default: null }) });
    const text = (await handleShowWorkspaceResources(deps, "c1")).content[0].text;
    expect(text).not.toContain("Available size presets");
  });
});

describe("restart_workspace / stop_workspace handlers", () => {
  const text = (r: { content: Array<{ type: string; text?: string }> }) => r.content.map((c) => c.text ?? "").join("\n");

  it("restart_workspace reports the image swap and size, and reminds what stopped", async () => {
    const { deps } = wiring({
      restartWorkspace: async () => ({ fromImage: "os:old", toImage: "os:new", imageCurrent: true, sizeApplied: true, ready: true }),
    });
    const r = await handleRestartWorkspace(deps, "c1");
    expect(r.isError).toBeFalsy();
    expect(text(r)).toContain("from_image: os:old");
    expect(text(r)).toContain("to_image: os:new");
    expect(text(r)).toContain("size_applied: true");
    expect(text(r)).toMatch(/background jobs or web services/);
  });

  it("restart_workspace says so when the image update failed", async () => {
    const { deps } = wiring({
      restartWorkspace: async () => ({ fromImage: "os:old", toImage: "os:old", imageCurrent: false, sizeApplied: false, ready: true }),
    });
    expect(text(await handleRestartWorkspace(deps, "c1"))).toMatch(/image update failed/);
  });

  it("restart_workspace surfaces a 409 (another run in the workspace) as a tool error", async () => {
    const { deps } = wiring({
      restartWorkspace: async () => {
        throw Object.assign(new Error("conversation c2 is running in this workspace; restart after it finishes"), { code: 409 });
      },
    });
    const r = await handleRestartWorkspace(deps, "c1");
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("c2 is running");
  });

  it("stop_workspace returns what the next start picks up", async () => {
    const { deps } = wiring({
      stopWorkspace: async () => ({ deferred: true, pending: { image: { from: "os:old", to: "os:new" }, size: true } }),
    });
    const t = text(await handleStopWorkspace(deps, "c1"));
    expect(t).toContain("Workspace stopped");
    expect(t).toMatch(/pending_restart: a newer workspace image \(os:old -> os:new\), your recorded size change/);
  });

  it("set_workspace_resources points at restart_workspace only when restart is wired", async () => {
    const withRestart = wiring({ restartWorkspace: vi.fn() });
    expect(text(await handleSetWorkspaceResources(withRestart.deps, "c1", { requestCpu: "2", limitCpu: "2" }))).toContain("restart_workspace");
    const without = wiring();
    expect(text(await handleSetWorkspaceResources(without.deps, "c1", { requestCpu: "2", limitCpu: "2" }))).not.toContain("restart_workspace");
  });
});

describe("wait_for_workspace", () => {
  const text = (r: { content: Array<{ text: string }> }) => r.content[0].text;

  it("reports Ready, or why the pod still isn't", async () => {
    const waitForWorkspace = vi.fn(async (_id: string, ms: number) => (ms > 1000 ? "pod Pending: Insufficient cpu" : undefined));
    const { deps } = wiring({ waitForWorkspace });
    expect(text(await handleWaitForWorkspace(deps, "c1", { timeout_seconds: 1 }))).toMatch(/^Workspace ready/);
    const slow = text(await handleWaitForWorkspace(deps, "c1", {}));
    expect(slow).toContain("still starting after 120s: pod Pending: Insufficient cpu");
    expect(waitForWorkspace).toHaveBeenLastCalledWith("c1", 120_000);
  });

  it("is an error when not wired", async () => {
    expect((await handleWaitForWorkspace(wiring().deps, "c1", {})).isError).toBe(true);
  });
});

describe("stop_workspace / restart_workspace while a web service is in use", () => {
  const text = (r: { content: Array<{ type: string; text?: string }> }) => r.content.map((c) => c.text ?? "").join("\n");
  const recent = { at: Date.now() - 30_000, service: "files" };
  const guarded = (web: { at: number; service?: string } | undefined | Error) => {
    const stopWorkspace = vi.fn(async () => ({ deferred: false }));
    const restartWorkspace = vi.fn(async () => ({ fromImage: "a", toImage: "a", imageCurrent: true, sizeApplied: true, ready: true }));
    const notifyUser = vi.fn();
    const { deps } = wiring({
      stopWorkspace,
      restartWorkspace,
      notifyUser,
      webActivity: async () => {
        if (web instanceof Error) throw web;
        return web;
      },
    });
    return { deps, stopWorkspace, restartWorkspace, notifyUser };
  };

  it("refuses stop as a plain result naming the service, and stops nothing", async () => {
    const { deps, stopWorkspace, notifyUser } = guarded(recent);
    const r = await handleStopWorkspace(deps, "c1");
    expect(r.isError).toBeFalsy();
    expect(text(r)).toMatch(/^Not stopped: someone used the files service on this workspace \d+s ago/);
    expect(text(r)).toContain("force: true");
    expect(stopWorkspace).not.toHaveBeenCalled();
    expect(notifyUser).not.toHaveBeenCalled();
  });

  it("refuses restart the same way", async () => {
    const { deps, restartWorkspace } = guarded(recent);
    const r = await handleRestartWorkspace(deps, "c1");
    expect(r.isError).toBeFalsy();
    expect(text(r)).toMatch(/^Not restarted: someone used the files service/);
    expect(restartWorkspace).not.toHaveBeenCalled();
  });

  it("force stops anyway and tells the user", async () => {
    const { deps, stopWorkspace, notifyUser } = guarded(recent);
    expect(text(await handleStopWorkspace(deps, "c1", { force: true }))).toContain("Workspace stopped");
    expect(stopWorkspace).toHaveBeenCalledWith("c1");
    expect(notifyUser).toHaveBeenCalledWith("c1", "The agent force-stopped the workspace while the files service was in use.");
  });

  it("force restarts anyway and tells the user", async () => {
    const { deps, restartWorkspace, notifyUser } = guarded({ at: Date.now() });
    expect(text(await handleRestartWorkspace(deps, "c1", { force: true }))).toContain("Workspace restarted");
    expect(restartWorkspace).toHaveBeenCalled();
    expect(notifyUser).toHaveBeenCalledWith("c1", "The agent force-restarted the workspace while a web service was in use.");
  });

  it("stops without a note when the last web traffic is older than the window", async () => {
    const { deps, stopWorkspace, notifyUser } = guarded({ at: Date.now() - WEB_ACTIVE_WINDOW_MS - 1000, service: "files" });
    expect(text(await handleStopWorkspace(deps, "c1"))).toContain("Workspace stopped");
    expect(stopWorkspace).toHaveBeenCalled();
    expect(notifyUser).not.toHaveBeenCalled();
  });

  it("stops when no web traffic is recorded or the read fails", async () => {
    for (const web of [undefined, new Error("db down")]) {
      const { deps, stopWorkspace } = guarded(web);
      expect(text(await handleStopWorkspace(deps, "c1"))).toContain("Workspace stopped");
      expect(stopWorkspace).toHaveBeenCalled();
    }
  });
});
