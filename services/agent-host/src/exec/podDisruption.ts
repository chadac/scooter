/** Explains, from the workspace pod's status, why a running command was cut off. */

import type { V1Pod } from "@kubernetes/client-node";

const KEPT = "Every running process was killed; files under /workspace were kept.";
const SCALE_UP =
  "This is not a flaky failure: raise memory with set_workspace_resources, then restart_workspace, or use less.";

// DisruptionTarget condition reasons, in words an agent can act on.
const DISRUPTION_REASONS: Record<string, string> = {
  EvictionByEvictionAPI: "it was evicted (a node drain or consolidation)",
  PreemptionByScheduler: "the scheduler preempted it for a higher-priority pod",
  DeletionByTaintManager: "its node became unreachable",
  TerminationByKubelet: "its node shut down or ran short of resources",
};

/** The workspace disruption since `since`, as a note for the agent; undefined when there was none. */
export function describeWorkspaceDisruption(pod: V1Pod | undefined, container: string, since: Date): string | undefined {
  if (!pod) {
    return `The workspace pod was deleted while this ran (its node was lost, or Scooter stopped the workspace). ${KEPT}`;
  }
  const target = pod.status?.conditions?.find((c) => c.type === "DisruptionTarget" && c.status === "True");
  if (pod.metadata?.deletionTimestamp || target || pod.status?.reason === "Evicted") {
    const why =
      (target?.reason && DISRUPTION_REASONS[target.reason]) ??
      (pod.status?.reason === "Evicted" ? `it was evicted: ${pod.status.message ?? "no message"}` : undefined) ??
      "it is being deleted (Scooter stopped the workspace, or a node drain)";
    return `The workspace pod was shut down because ${why}. ${KEPT}`;
  }
  const term = terminatedSince(pod, container, since);
  if (!term) return undefined;
  if (term.reason === "OOMKilled") {
    return (
      `OUT OF MEMORY: the workspace ran out of memory${limitOf(pod, container)}: the kernel OOM-killed the whole ` +
      `workspace container and it restarted. ${KEPT} ${SCALE_UP}`
    );
  }
  return (
    `The workspace container restarted (reason ${term.reason ?? "unknown"}, exit code ${term.exitCode}), ` +
    `most likely a node or container-runtime restart rather than your command. ${KEPT}`
  );
}

/** Container's memory limit if OOM-killed since `since`, else null. */
export function workspaceOomKilledSince(pod: V1Pod | undefined, container: string, since: Date): { limit?: string } | null {
  if (terminatedSince(pod, container, since)?.reason !== "OOMKilled") return null;
  return { limit: memoryLimit(pod, container) };
}

/** Why the workspace container is down right now, when an OOM kill took it; else undefined. */
export function describeWorkspaceDown(pod: V1Pod | undefined, container: string): string | undefined {
  const status = pod?.status?.containerStatuses?.find((c) => c.name === container);
  const term = status?.lastState?.terminated;
  if (!status || status.state?.running || term?.reason !== "OOMKilled") return undefined;
  return (
    `OUT OF MEMORY: the workspace is restarting because the kernel OOM-killed it${limitOf(pod, container)}` +
    `${term.finishedAt ? ` at ${new Date(term.finishedAt).toISOString()}` : ""}. ${KEPT} ${SCALE_UP}`
  );
}

/** The container's last termination, if it ended at or after `since`. */
function terminatedSince(pod: V1Pod | undefined, container: string, since: Date) {
  const term = pod?.status?.containerStatuses?.find((c) => c.name === container)?.lastState?.terminated;
  // finishedAt has second precision, so allow a little clock skew.
  if (!term?.finishedAt || new Date(term.finishedAt).getTime() < since.getTime() - 2_000) return undefined;
  return term;
}

function memoryLimit(pod: V1Pod | undefined, container: string): string | undefined {
  return pod?.spec?.containers?.find((c) => c.name === container)?.resources?.limits?.memory;
}

function limitOf(pod: V1Pod | undefined, container: string): string {
  const limit = memoryLimit(pod, container);
  return limit ? ` (limit ${limit})` : "";
}

/** Why the workspace container can't take an exec right now; undefined when it is up. */
export function describeContainerDown(pod: V1Pod | undefined, container: string): string | undefined {
  if (!pod) return "The workspace pod is gone.";
  const status = pod.status?.containerStatuses?.find((c) => c.name === container);
  if (status?.state?.running && status.ready) return undefined;
  const oom = describeWorkspaceDown(pod, container);
  if (oom) return oom;
  const waiting = status?.state?.waiting?.reason;
  const term = status?.lastState?.terminated ?? status?.state?.terminated;
  const cause = term ? ` after it exited (reason ${term.reason ?? "unknown"}, exit code ${term.exitCode})` : "";
  const state = waiting ? ` (${waiting})` : status?.state?.running ? " (not ready yet)" : "";
  return `The workspace container is restarting${cause}${state}. ${KEPT}`;
}
