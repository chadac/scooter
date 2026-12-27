/**
 * Tier 2: the workspace image in a user-namespaced pod (hostUsers: false, procMount: Unmasked), the
 * `workspaceUserNamespace` posture. systemd PID 1 boots with SYS_ADMIN that is namespaced rather than
 * host-wide, the overlay store mounts through the idmapped volume, and nix-sandbox-probe turns on
 * Nix's build sandbox so builds run isolated. Gated on RUN_CLUSTER_TESTS=1; needs Kubernetes >= 1.33.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";

import { withCluster, clusterTestsEnabled, type Cluster } from "../support/cluster.js";

const maybe = clusterTestsEnabled() ? describe : describe.skip;
const NS = "scooter-test";
const IMAGE = process.env.WORKSPACE_OS_IMAGE ?? "agent-workspace-os:latest";
/** RuntimeClass for the pod; empty runs the cluster default runtime. */
const RUNTIME_CLASS = process.env.WORKSPACE_RUNTIME_CLASS ?? "crun";
/** Per-runtime pod name, so runs under different runtimes do not collide. */
const POD = `nix-build-sandbox-${RUNTIME_CLASS || "default"}`;
const SELECTOR = `app=${POD}`;

maybe("workspace image in a user-namespaced pod runs Nix builds in Nix's build sandbox", () => {
  let cluster: Cluster;

  const sh = (script: string) => cluster.exec(SELECTOR, ["sh", "-c", script], NS);
  // A failed exec reports only through exitCode/stderr, so surface them in the assertion.
  const ok = async (script: string) => {
    const r = await sh(script);
    expect(r.exitCode, `'${script}' failed: ${r.stderr}`).toBe(0);
    return r;
  };

  beforeAll(async () => {
    cluster = await withCluster({ installController: false, namespace: NS });
    await cluster
      .apply({ apiVersion: "v1", kind: "Namespace", metadata: { name: NS } })
      .catch(() => {});

    // The provisioner's systemd-sandbox shape with workspaceUserNamespace on: no `privileged`.
    await cluster.apply({
      apiVersion: "v1",
      kind: "Pod",
      metadata: { name: POD, namespace: NS, labels: { app: POD } },
      spec: {
        hostUsers: false,
        ...(RUNTIME_CLASS ? { runtimeClassName: RUNTIME_CLASS } : {}),
        containers: [
          {
            name: "sandbox",
            image: IMAGE,
            imagePullPolicy: "Never",
            securityContext: { capabilities: { add: ["SYS_ADMIN"] }, procMount: "Unmasked" },
            volumeMounts: [
              { name: "run", mountPath: "/run" },
              { name: "tmp", mountPath: "/tmp" },
              { name: "scooter-rw", mountPath: "/nix/.scooter-rw" },
              { name: "workspace", mountPath: "/workspace" },
            ],
          },
        ],
        volumes: [
          { name: "run", emptyDir: { medium: "Memory" } },
          { name: "tmp", emptyDir: { medium: "Memory" } },
          { name: "scooter-rw", emptyDir: {} },
          { name: "workspace", emptyDir: {} },
        ],
      },
    });
  }, 60_000);

  afterAll(async () => {
    // CI keeps the pod so its failure step can describe it and read its logs.
    if (process.env.KEEP_TEST_PODS === "1") return;
    await cluster?.deletePod(POD, NS).catch(() => {});
  });

  it("reaches Running and systemd settles", async () => {
    await cluster.waitFor<{ status: { phase: string } }>(
      "Pod", POD, (p) => p.status?.phase === "Running", 180_000, NS,
    );
    const deadline = Date.now() + 180_000;
    let state = "";
    let last = { stdout: "", stderr: "", exitCode: 0 };
    for (;;) {
      last = await sh("systemctl is-system-running");
      state = last.stdout.trim();
      if (!["initializing", "starting", ""].includes(state) || Date.now() > deadline) break;
      await new Promise((res) => setTimeout(res, 2000));
    }
    if (!["running", "degraded"].includes(state)) {
      const why = await sh("systemctl --failed --no-legend; journalctl -b -p warning --no-pager | tail -60");
      console.error("systemd did not settle:", JSON.stringify(last), "\n", why.stdout, why.stderr);
    }
    expect(["running", "degraded"]).toContain(state);
  }, 400_000);

  it("pod root is not host root (uid 0 maps to a non-zero host uid)", async () => {
    const r = await ok("cat /proc/self/uid_map");
    const [inside, outside] = r.stdout.trim().split(/\s+/);
    expect(inside).toBe("0");
    expect(outside).not.toBe("0");
  });

  it("the overlay store is mounted over /nix/store through the idmapped volume", async () => {
    const r = await ok("systemctl is-active overlay-store-setup.service; grep ' /nix/store ' /proc/mounts");
    expect(r.stdout).toContain("active");
    expect(r.stdout).toMatch(/overlay/);
  });

  it("nix-sandbox-probe enabled the build sandbox", async () => {
    const r = await ok("journalctl -u nix-sandbox-probe --no-pager -o cat; nix config show sandbox");
    expect(r.stdout.trim().split("\n").pop()).toBe("true");
  });

  it("a build runs inside the build sandbox (the pod's /workspace is not visible to it)", async () => {
    const expr = [
      "derivation {",
      `  name = "userns-sandbox-probe-\${toString builtins.currentTime}";`,
      "  system = builtins.currentSystem;",
      '  builder = "/bin/sh";',
      "  args = [ \"-c\" \"if [ -e /workspace ]; then echo LEAK > $out; else echo ISOLATED > $out; fi\" ];",
      "}",
    ].join("\n");
    const r = await cluster.exec(
      SELECTOR,
      ["sh", "-c", 'out=$(nix-build --no-out-link -E "$1") && cat "$out"', "_", expr],
      NS,
    );
    expect(r.exitCode, r.stderr).toBe(0);
    expect(r.stdout).toContain("ISOLATED");
  }, 300_000);

  // Directory outputs are renamed into the store; without userxattr that's EXDEV.
  it("a build with a directory output lands in the store", async () => {
    // The sandbox's /bin/sh has no mkdir; take coreutils from the image's store.
    const expr = [
      'let cu = builtins.storePath (builtins.getEnv "CU"); in derivation {',
      `  name = "userns-dir-output-\${toString builtins.currentTime}";`,
      "  system = builtins.currentSystem;",
      '  builder = "/bin/sh";',
      '  args = [ "-c" "${cu}/bin/mkdir -p $out/sub; echo ok > $out/sub/f" ];',
      "}",
    ].join("\n");
    const script =
      'export CU=$(dirname "$(dirname "$(readlink -f "$(command -v mkdir)")")"); ' +
      'out=$(nix-build --no-out-link -E "$1") && cat "$out/sub/f"';
    const r = await cluster.exec(SELECTOR, ["sh", "-c", script, "_", expr], NS);
    expect(r.exitCode, r.stderr).toBe(0);
    expect(r.stdout.trim()).toBe("ok");
  }, 300_000);

  it("a directory can be added to the store (what lazy stubs do on first use)", async () => {
    const r = await ok(
      "d=$(mktemp -d) && mkdir -p $d/x && echo hi > $d/x/f && p=$(nix-store --add $d) && cat $p/x/f",
    );
    expect(r.stdout.trim().split("\n").pop()).toBe("hi");
  }, 300_000);

  it("the store overlay uses user xattrs inside the user namespace", async () => {
    const r = await ok("grep ' /nix/store ' /proc/self/mountinfo | grep scooter-store");
    expect(r.stdout).toContain("userxattr");
  });
});
