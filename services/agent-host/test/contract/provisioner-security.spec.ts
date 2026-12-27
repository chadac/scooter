/**
 * The workspace pod's cgroup-isolation posture. A privileged container runs in the host
 * cgroup namespace, where the workspace's systemd PID 1 would drive the host cgroup tree,
 * so the systemd workspace runs non-privileged under a cgroup-delegating runtimeClass
 * with SYS_ADMIN, and the generic image stays plain with no runtimeClass or caps.
 */

import { describe, it, expect } from "vitest";

import { workspaceManifest } from "../../src/session/k8sProvisioner.js";

type SecCtx = {
  privileged?: boolean;
  procMount?: string;
  capabilities?: { add?: string[]; drop?: string[] };
};
type Manifest = {
  spec: {
    podTemplate: {
      spec: {
        runtimeClassName?: string;
        hostUsers?: boolean;
        containers: Array<{ securityContext?: SecCtx }>;
      };
    };
  };
};

const render = (systemdImage: boolean, deploy: Record<string, unknown> = {}) =>
  workspaceManifest("abc", "conv-abc", "sandbox-abc", "img:latest", "ns", "aud", "10Gi", systemdImage, deploy) as Manifest;

const podSpec = (m: Manifest) => m.spec.podTemplate.spec;
const ctxOf = (m: Manifest) => podSpec(m).containers[0].securityContext;

describe("workspaceManifest cgroup isolation", () => {
  it("does NOT run the systemd workspace as privileged (privileged => host cgroup ns => node contention)", () => {
    expect(ctxOf(render(true))?.privileged).not.toBe(true);
  });

  it("sets the configured workspace runtimeClass on the systemd workspace (cgroup-delegating runtime, e.g. crun)", () => {
    const m = render(true, { workspaceRuntimeClass: "crun" });
    expect(podSpec(m).runtimeClassName).toBe("crun");
  });

  it("omits runtimeClassName when none is configured (cluster default runtime)", () => {
    expect(podSpec(render(true)).runtimeClassName).toBeUndefined();
  });

  it("grants SYS_ADMIN to the systemd workspace (NixOS stage-2 specialfs mounts /proc,/dev,/run) — non-privileged", () => {
    // Stage-2's `specialfs` snippet mounts /proc, /dev and /run, which needs the mount capability.
    const ctx = ctxOf(render(true, { workspaceRuntimeClass: "crun" }));
    expect(ctx?.capabilities?.add ?? []).toContain("SYS_ADMIN");
    expect(ctx?.privileged).not.toBe(true);
  });

  it("leaves the legacy generic (non-systemd) image plain: unprivileged, no runtimeClass, no caps", () => {
    const m = render(false, { workspaceRuntimeClass: "crun" });
    expect(ctxOf(m)?.privileged).not.toBe(true);
    expect(ctxOf(m)?.capabilities?.add ?? []).not.toContain("SYS_ADMIN");
    expect(podSpec(m).runtimeClassName).toBeUndefined();
  });
});

describe("workspaceManifest user namespace (workspaceUserNamespace)", () => {
  it("runs the systemd workspace with hostUsers: false and an unmasked /proc, keeping SYS_ADMIN", () => {
    const m = render(true, { workspaceRuntimeClass: "crun", userNamespace: true });
    expect(podSpec(m).hostUsers).toBe(false);
    expect(ctxOf(m)?.procMount).toBe("Unmasked");
    expect(ctxOf(m)?.capabilities?.add ?? []).toContain("SYS_ADMIN");
    expect(ctxOf(m)?.privileged).not.toBe(true);
    expect(podSpec(m).runtimeClassName).toBe("crun");
  });

  it("leaves hostUsers and procMount unset when off (the apiserver rejects Unmasked on host users)", () => {
    const m = render(true, { workspaceRuntimeClass: "crun" });
    expect(podSpec(m).hostUsers).toBeUndefined();
    expect(ctxOf(m)?.procMount).toBeUndefined();
  });

  it("ignores the flag for the generic (non-systemd) image", () => {
    const m = render(false, { userNamespace: true });
    expect(podSpec(m).hostUsers).toBeUndefined();
    expect(ctxOf(m)?.procMount).toBeUndefined();
  });
});
