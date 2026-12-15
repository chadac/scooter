/**
 * Tier 2: the broker credential flow with per-conversation identity.
 *
 * A per-conversation Sandbox pod calls the broker via the in-pod `agent-broker` shim with its
 * projected broker-audience SA token; the broker validates it with a K8s TokenReview and
 * confirms the caller is sandbox-{conversationId}. Gated on RUN_CLUSTER_TESTS=1 and
 * RUN_BROKER_TESTS=1, with the broker deployed and its `test` provider enabled.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";

import { withCluster, clusterTestsEnabled, type Cluster } from "../support/cluster.js";
import { createK8sProvisioner } from "../../services/agent-host/src/session/k8sProvisioner.js";
import type { WorkspaceProvisioner } from "../../services/agent-host/src/session/manager.js";
import type { SandboxRef } from "../../services/agent-host/src/types.js";

const enabled = clusterTestsEnabled() && process.env.RUN_BROKER_TESTS === "1";
const maybe = enabled ? describe : describe.skip;

const NS = process.env.BROKER_NS ?? "scooter";
const IMAGE = process.env.WORKSPACE_IMAGE ?? "agent-workspace-os:latest";
const SELECTOR = (id: string) => `agents.x-k8s.io/sandbox-name=conv-${id}`;
const ready = (s: { status?: { conditions?: Array<{ type: string; status: string }> } }) =>
  !!s.status?.conditions?.some((c) => c.type === "Ready" && c.status === "True");

maybe("broker credential flow (IRSA)", () => {
  let cluster: Cluster;
  let provisioner: WorkspaceProvisioner;
  let ref: SandboxRef;
  const id = "brkr01";

  beforeAll(async () => {
    cluster = await withCluster({ namespace: NS });
    provisioner = createK8sProvisioner({ namespace: NS, workspaceImage: IMAGE });
    ref = await provisioner.create(id);
    await cluster.waitFor("Sandbox", `conv-${id}`, ready, 180_000, NS);
  }, 240_000);

  afterAll(async () => {
    await provisioner?.destroy(ref).catch(() => {});
  });

  it("the broker authenticates the pod as its per-conversation identity", async () => {
    const { stdout, exitCode } = await cluster.exec(
      SELECTOR(id),
      ["agent-broker", "test/whoami"],
      NS,
    );
    expect(exitCode).toBe(0);
    const identity = JSON.parse(stdout);
    expect(identity.conversation_id).toBe(id);
    expect(identity.namespace).toBe(NS);
    expect(identity.service_account).toBe(`system:serviceaccount:${NS}:sandbox-${id}`);
  });

  it("rejects a request with no/garbage token", async () => {
    const { stdout } = await cluster.exec(
      SELECTOR(id),
      ["sh", "-c", "curl -s -o /dev/null -w '%{http_code}' -H 'Authorization: Bearer bogus' \"$BROKER_URL/test/whoami\""],
      NS,
    );
    expect(stdout.trim()).toBe("401");
  });
});
