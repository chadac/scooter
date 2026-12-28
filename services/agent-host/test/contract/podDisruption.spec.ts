/** describeWorkspaceDisruption turns a workspace pod's status into a reason the agent can act on. */

import { describe, it, expect } from "vitest";
import type { V1Pod } from "@kubernetes/client-node";

import { describeContainerDown, describeWorkspaceDisruption, describeWorkspaceDown, workspaceOomKilledSince } from "../../src/exec/podDisruption.js";

const since = new Date("2026-11-02T05:00:00Z");

function pod(over: { terminated?: { reason: string; exitCode: number; finishedAt: Date }; status?: V1Pod["status"]; deleting?: boolean } = {}): V1Pod {
  return {
    metadata: { name: "conv-abc", deletionTimestamp: over.deleting ? new Date() : undefined },
    spec: { containers: [{ name: "workspace", resources: { limits: { memory: "4Gi" } } }] },
    status: {
      containerStatuses: [
        {
          name: "workspace",
          image: "img",
          imageID: "id",
          ready: true,
          restartCount: over.terminated ? 1 : 0,
          lastState: over.terminated ? { terminated: over.terminated } : {},
        },
      ],
      ...over.status,
    },
  };
}

describe("describeWorkspaceDisruption", () => {
  it("names an OOM kill and the memory limit", () => {
    const note = describeWorkspaceDisruption(
      pod({ terminated: { reason: "OOMKilled", exitCode: 137, finishedAt: new Date("2026-11-02T05:00:30Z") } }),
      "workspace",
      since,
    );
    expect(note).toContain("ran out of memory (limit 4Gi)");
    expect(note).toContain("set_workspace_resources, then restart_workspace");
  });

  it("reports a non-OOM container restart with its reason", () => {
    const note = describeWorkspaceDisruption(
      pod({ terminated: { reason: "Unknown", exitCode: 255, finishedAt: new Date("2026-11-02T05:00:30Z") } }),
      "workspace",
      since,
    );
    expect(note).toContain("restarted (reason Unknown, exit code 255)");
  });

  it("ignores a restart that predates the command", () => {
    const old = pod({ terminated: { reason: "OOMKilled", exitCode: 137, finishedAt: new Date("2026-11-02T04:00:00Z") } });
    expect(describeWorkspaceDisruption(old, "workspace", since)).toBeUndefined();
  });

  it("is silent when nothing happened to the workspace", () => {
    expect(describeWorkspaceDisruption(pod(), "workspace", since)).toBeUndefined();
  });

  it("explains a disruption condition such as consolidation", () => {
    const evicted = pod({
      deleting: true,
      status: { conditions: [{ type: "DisruptionTarget", status: "True", reason: "EvictionByEvictionAPI" }] },
    });
    expect(describeWorkspaceDisruption(evicted, "workspace", since)).toContain("evicted (a node drain or consolidation)");
  });

  it("explains a lost node", () => {
    const tainted = pod({ status: { conditions: [{ type: "DisruptionTarget", status: "True", reason: "DeletionByTaintManager" }] } });
    expect(describeWorkspaceDisruption(tainted, "workspace", since)).toContain("its node became unreachable");
  });

  it("explains a deleted pod", () => {
    expect(describeWorkspaceDisruption(undefined, "workspace", since)).toContain("workspace pod was deleted");
  });
});

describe("describeWorkspaceDown", () => {
  const oom = { reason: "OOMKilled", exitCode: 137, finishedAt: new Date("2026-11-02T04:59:00Z") };
  const withState = (p: V1Pod, state: NonNullable<V1Pod["status"]>["containerStatuses"] extends (infer S)[] | undefined ? S["state"] : never) => {
    p.status!.containerStatuses![0]!.state = state;
    return p;
  };

  it("names an earlier OOM kill while the container is still restarting", () => {
    const p = withState(pod({ terminated: oom }), { waiting: { reason: "CrashLoopBackOff" } });
    const note = describeWorkspaceDown(p, "workspace");
    expect(note).toContain("OUT OF MEMORY");
    expect(note).toContain("OOM-killed it (limit 4Gi) at 2026-11-02T04:59:00.000Z");
    expect(note).toContain("restart_workspace");
  });

  it("is silent once the container runs again", () => {
    const p = withState(pod({ terminated: oom }), { running: { startedAt: new Date("2026-11-02T04:59:05Z") } });
    expect(describeWorkspaceDown(p, "workspace")).toBeUndefined();
  });

  it("is silent when the last restart was not an OOM kill", () => {
    const p = withState(pod({ terminated: { ...oom, reason: "Error" } }), { waiting: { reason: "CrashLoopBackOff" } });
    expect(describeWorkspaceDown(p, "workspace")).toBeUndefined();
  });
});

describe("workspaceOomKilledSince", () => {
  const oomAt = (finishedAt: string) => pod({ terminated: { reason: "OOMKilled", exitCode: 137, finishedAt: new Date(finishedAt) } });

  it("returns the memory limit for an OOM kill after `since`", () => {
    expect(workspaceOomKilledSince(oomAt("2026-11-02T05:00:30Z"), "workspace", since)).toEqual({ limit: "4Gi" });
  });

  it("ignores an OOM kill before `since`", () => {
    expect(workspaceOomKilledSince(oomAt("2026-11-02T04:00:00Z"), "workspace", since)).toBeNull();
  });

  it("ignores a restart for another reason", () => {
    const p = pod({ terminated: { reason: "Error", exitCode: 1, finishedAt: new Date("2026-11-02T05:00:30Z") } });
    expect(workspaceOomKilledSince(p, "workspace", since)).toBeNull();
    expect(workspaceOomKilledSince(pod(), "workspace", since)).toBeNull();
  });
});

describe("describeContainerDown", () => {
  const crashLooping = (reason: string): V1Pod => {
    const p = pod({ terminated: { reason, exitCode: 137, finishedAt: since } });
    const s = p.status!.containerStatuses![0]!;
    s.ready = false;
    s.state = { waiting: { reason: "CrashLoopBackOff" } };
    return p;
  };

  it("is undefined for a running, ready container", () => {
    const p = pod();
    p.status!.containerStatuses![0]!.state = { running: {} };
    expect(describeContainerDown(p, "workspace")).toBeUndefined();
  });

  it("names an OOM crash loop and the memory limit", () => {
    const why = describeContainerDown(crashLooping("OOMKilled"), "workspace");
    expect(why).toContain("OOM-killed it (limit 4Gi)");
    expect(why).toContain("set_workspace_resources");
  });

  it("names another exit without the memory advice", () => {
    const why = describeContainerDown(crashLooping("Error"), "workspace");
    expect(why).toContain("reason Error, exit code 137");
    expect(why).not.toContain("set_workspace_resources");
  });
});
