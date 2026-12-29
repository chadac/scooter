/**
 * Every operatingMode write carries the host_generation it was made under, so the
 * conversation-controller can tell a Sandbox this claim suspended from one an older claim
 * left suspended (and must not "repair" a revive back to Suspended).
 */

import { describe, it, expect } from "vitest";

import { createK8sProvisioner, MODE_GENERATION_ANNOTATION } from "../../src/session/k8sProvisioner.js";

/** A fake Sandbox API that records patch and create bodies. */
function fakeKc() {
  const patches: Array<Record<string, any>> = [];
  const creates: Array<Record<string, any>> = [];
  const api = {
    createNamespacedServiceAccount: async () => ({}),
    createNamespacedConfigMap: async () => ({}),
    readNamespacedConfigMap: async () => {
      throw Object.assign(new Error("nf"), { code: 404 });
    },
    getNamespacedCustomObject: async () => ({ spec: { podTemplate: { spec: { volumes: [{ name: "workspace" }] } } } }),
    createNamespacedCustomObject: async (req: { body: Record<string, any> }) => {
      creates.push(req.body);
      return {};
    },
    patchNamespacedCustomObject: async (req: { body: Record<string, any> }) => {
      patches.push(req.body);
      return {};
    },
  };
  return { kc: { makeApiClient: () => api as never } as never, patches, creates };
}

const ref = { name: "conv-abc", namespace: "agent-manager" };
const modePatches = (patches: Array<Record<string, any>>) => patches.filter((p) => p.spec?.operatingMode);

describe("k8sProvisioner stamps the mode generation", () => {
  const gens: Record<string, number> = { abc: 7 };
  const stamped = (kc: never) =>
    createK8sProvisioner({ namespace: "agent-manager", workspaceImage: "img", kubeConfig: kc, modeGeneration: (id) => gens[id] });

  it("a suspend carries the conversation's generation", async () => {
    const { kc, patches } = fakeKc();
    await stamped(kc).suspend(ref);
    expect(modePatches(patches)).toEqual([
      { metadata: { annotations: { [MODE_GENERATION_ANNOTATION]: "7" } }, spec: { operatingMode: "Suspended" } },
    ]);
  });

  it("a resume carries it too", async () => {
    const { kc, patches } = fakeKc();
    await stamped(kc).resume(ref);
    const last = modePatches(patches).at(-1)!;
    expect(last.spec.operatingMode).toBe("Running");
    expect(last.metadata.annotations[MODE_GENERATION_ANNOTATION]).toBe("7");
  });

  it("a created Sandbox is born stamped", async () => {
    const { kc, creates } = fakeKc();
    await stamped(kc).create("abc");
    const sb = creates.find((c) => c.kind === "Sandbox")!;
    expect(sb.metadata.annotations[MODE_GENERATION_ANNOTATION]).toBe("7");
  });

  it("an unknown generation writes the mode alone, which the controller reads as unstamped", async () => {
    const { kc, patches } = fakeKc();
    await createK8sProvisioner({ namespace: "agent-manager", workspaceImage: "img", kubeConfig: kc }).suspend(ref);
    expect(modePatches(patches)).toEqual([{ spec: { operatingMode: "Suspended" } }]);
  });
});
