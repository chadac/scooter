/**
 * Tier 2: subagents share one workspace pod, so several agent-host bridges exec concurrently
 * into the same pod.
 *
 * A subagent reuses its parent's SandboxRef. This drives the production exec path with two
 * independent clients against one provisioned Sandbox and asserts the execs overlap in time,
 * see the same workspace, and get their own stdout. Gated on RUN_CLUSTER_TESTS=1.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";

import { withCluster, clusterTestsEnabled, type Cluster } from "../support/cluster.js";
import { createK8sProvisioner } from "../../services/agent-host/src/session/k8sProvisioner.js";
import { connectWorkspace } from "../../services/agent-host/src/exec/k8sExec.js";
import type { WorkspaceProvisioner } from "../../services/agent-host/src/session/manager.js";
import type { SandboxApiClient } from "../../services/agent-host/src/exec/workspaceExec.js";
import type { SandboxRef } from "../../services/agent-host/src/types.js";

const maybe = clusterTestsEnabled() ? describe : describe.skip;
const NS = "scooter-test";
const IMAGE = process.env.WORKSPACE_IMAGE ?? "agent-workspace-os:latest";

const sh = (script: string) => ({ command: "bash", args: ["-c", script] });

maybe("subagents share one pod — concurrent exec into a shared workspace", () => {
  let cluster: Cluster;
  let provisioner: WorkspaceProvisioner;
  let ref: SandboxRef;
  // Two independent exec clients targeting the same ref, as a parent bridge and its subagent's bridge do.
  let parentExec: SandboxApiClient;
  let subagentExec: SandboxApiClient;
  const id = "subagentexec1";

  beforeAll(async () => {
    cluster = await withCluster({ installController: true, namespace: NS });
    provisioner = createK8sProvisioner({ namespace: NS, workspaceImage: IMAGE });
    ref = await provisioner.create(id);
    // Wait for the pod to be Ready before connecting the clients.
    await cluster.waitFor<{ status: { conditions: Array<{ type: string; status: string }> } }>(
      "Sandbox",
      `conv-${id}`,
      (s) => !!s.status?.conditions?.some((c) => c.type === "Ready" && c.status === "True"),
      180_000,
      NS,
    );
    parentExec = await connectWorkspace(ref);
    subagentExec = await connectWorkspace(ref);
  }, 240_000);

  afterAll(async () => {
    await provisioner?.destroy(ref).catch(() => {});
  });

  it("two clients exec CONCURRENTLY into the one pod (overlap, not serialized)", async () => {
    // Two 2s sleeps must finish in well under 4s.
    const start = Date.now();
    const [a, b] = await Promise.all([
      parentExec.execute(sh("sleep 2 && echo parent-done")),
      subagentExec.execute(sh("sleep 2 && echo subagent-done")),
    ]);
    const elapsed = Date.now() - start;

    expect(a.exitCode).toBe(0);
    expect(b.exitCode).toBe(0);
    // Each got its own stdout.
    expect(a.stdout.trim()).toBe("parent-done");
    expect(b.stdout.trim()).toBe("subagent-done");
    expect(elapsed).toBeLessThan(3_500);
  }, 60_000);

  it("both clients see the SAME /workspace (one writes, the other reads)", async () => {
    const marker = `shared-${Date.now()}`;
    const write = await parentExec.execute(sh(`echo ${marker} > /workspace/.subagent-share`));
    expect(write.exitCode).toBe(0);

    const read = await subagentExec.execute(sh("cat /workspace/.subagent-share"));
    expect(read.exitCode).toBe(0);
    expect(read.stdout.trim()).toBe(marker);
  }, 30_000);

  it("a long-running command on one client does not block a quick one on the other", async () => {
    const slow = parentExec.execute(sh("sleep 3 && echo slow-done"));
    const quickStart = Date.now();
    const quick = await subagentExec.execute(sh("echo quick"));
    const quickElapsed = Date.now() - quickStart;

    expect(quick.exitCode).toBe(0);
    expect(quick.stdout.trim()).toBe("quick");
    // The quick command did not wait behind the 3s command.
    expect(quickElapsed).toBeLessThan(2_000);

    const slowRes = await slow;
    expect(slowRes.stdout.trim()).toBe("slow-done");
  }, 30_000);
});
