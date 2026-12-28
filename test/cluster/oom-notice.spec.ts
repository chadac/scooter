/**
 * Tier 2: an OOM kill in a real workspace pod reaches the agent as an "OUT OF MEMORY" note.
 *
 * Drives the production exec client and jobManager against a memory-limited pod. With
 * memory.oom.group=0 the kernel kills only the hog, so the wrapper's cgroup counter must name
 * it; with oom.group=1 the whole container dies, so the kubelet's OOMKilled status must.
 * Gated on RUN_CLUSTER_TESTS=1.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";

import { withCluster, clusterTestsEnabled, type Cluster } from "../support/cluster.js";
import { createK8sSandboxApiClient } from "../../services/agent-host/src/exec/k8sExec.js";
import { OOM_NOTE_HEAD } from "../../services/agent-host/src/exec/oomKills.js";
import { createJobManager, type JobRecord } from "../../services/agent-host/src/session/jobManager.js";
import type { SandboxApiClient } from "../../services/agent-host/src/exec/k8sExec.js";
import type { ExecResult } from "../../services/agent-host/src/types.js";

const maybe = clusterTestsEnabled() ? describe : describe.skip;
const NS = "agent-sandbox-oom-test";
const IMAGE = process.env.SANDBOX_OS_IMAGE ?? "agent-workspace-os:latest";
const POD = "oom-boot";
const LIMIT = "512Mi";
// `tail` buffers the newline-free stream, so it grows past any limit. CI gives every
// process oom_score_adj -997, ranking daemons (-900) above it; production execs run at 1.
const HOG = "echo 1 > /proc/self/oom_score_adj; head -c 4G /dev/zero | tail";

// CI's privileged pod shares the node's cgroup namespace, unlike production's crun pods.
const OWN_CGROUP =
  `p=$(sed -n 's/^0:://p' /proc/self/cgroup); while [ -n "$p" ]; do ` +
  `case $(cat /sys/fs/cgroup$p/memory.max 2>/dev/null) in ''|*[!0-9]*) p=\${p%/*};; *) break;; esac; done; ` +
  `echo /sys/fs/cgroup$p`;

const sh = (script: string) => ({ command: "sh", args: ["-c", script] });

/** The text an agent sees, whether the exec resolved or rejected. */
const seen = (p: Promise<ExecResult>) =>
  p.then(
    (r) => ({ text: `${r.stdout}\n${r.stderr}`, exitCode: r.exitCode as number | undefined }),
    (e: unknown) => ({ text: e instanceof Error ? e.message : String(e), exitCode: undefined }),
  );

maybe("an OOM kill in a real workspace pod is named to the agent", () => {
  let cluster: Cluster;
  let client: SandboxApiClient;
  let cgroupRoot: string;

  const running = () =>
    cluster.waitFor<{ status: { containerStatuses?: Array<{ ready: boolean }> } }>(
      "Pod",
      POD,
      (p) => !!p.status?.containerStatuses?.[0]?.ready,
      180_000,
      NS,
    );

  beforeAll(async () => {
    cluster = await withCluster({ installController: false, namespace: NS });
    await cluster.apply({ apiVersion: "v1", kind: "Namespace", metadata: { name: NS } }).catch(() => {});
    await cluster.deletePod(POD, NS).catch(() => {});
    for (let i = 0; i < 60; i++) {
      if (await cluster.get("Pod", POD, NS).then(() => false).catch(() => true)) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    await cluster.apply({
      apiVersion: "v1",
      kind: "Pod",
      metadata: { name: POD, namespace: NS },
      spec: {
        containers: [
          {
            name: "workspace",
            image: IMAGE,
            imagePullPolicy: "Never",
            securityContext: { privileged: true },
            resources: { requests: { cpu: "500m", memory: LIMIT }, limits: { cpu: "500m", memory: LIMIT } },
            volumeMounts: [{ name: "run", mountPath: "/run" }, { name: "jobs", mountPath: "/var/lib/oom-jobs" }],
          },
        ],
        // Disk-backed: a tmpfs would count against the memory limit.
        volumes: [{ name: "run", emptyDir: { medium: "Memory" } }, { name: "jobs", emptyDir: {} }],
      },
    });
    await running();
    const ref = { name: POD, namespace: NS };
    cgroupRoot = (await createK8sSandboxApiClient(ref, { podName: POD, container: "workspace" }).execute(sh(OWN_CGROUP))).stdout.trim();
    client = createK8sSandboxApiClient(ref, { podName: POD, container: "workspace", cgroupRoot });
    // Production workspaces cannot swap; a swapping hog grows slowly under node pressure.
    const swap = await client.execute(sh(`echo 0 > ${cgroupRoot}/memory.swap.max; cat ${cgroupRoot}/memory.swap.max`));
    expect(swap.stdout.trim()).toBe("0");
    // Execs run in init.scope; its default OOMPolicy=stop later kills them all after an OOM.
    const policy = await client.execute(
      sh(
        `mkdir -p /run/systemd/system/init.scope.d && printf '[Scope]\\nOOMPolicy=continue\\n' > ` +
          `/run/systemd/system/init.scope.d/oom.conf && systemctl daemon-reload && systemctl show init.scope -p OOMPolicy --value`,
      ),
    );
    expect(policy.stdout.trim()).toBe("continue");
  }, 240_000);

  afterAll(async () => {
    await cluster?.deletePod(POD, NS).catch(() => {});
  });

  // Sets oom.group from the exec's leaf cgroup up to the limit; any 1 widens the kill.
  const oomGroup = async (on: 0 | 1) => {
    const r = await client.execute(
      sh(
        `d=/sys/fs/cgroup$(sed -n 's/^0:://p' /proc/self/cgroup); while :; do ` +
          `[ -w "$d/memory.oom.group" ] && echo ${on} > "$d/memory.oom.group"; ` +
          `echo "$d=$(cat "$d/memory.oom.group" 2>/dev/null)"; ` +
          `[ "$d" = ${cgroupRoot} ] || [ "$d" = /sys/fs/cgroup ] && break; d=\${d%/*}; done`,
      ),
    );
    const groups = r.stdout.trim().split("\n");
    expect(groups.at(-1)).toBe(`${cgroupRoot}=${on}`);
    if (on === 0) expect(groups.filter((g) => g.endsWith("=1"))).toEqual([]);
  };

  it("names an OOM kill of one process, keeping exit 137 and the container up", async () => {
    await oomGroup(0);
    const t0 = new Date().toISOString();
    const r = await seen(client.execute({ ...sh(HOG), timeoutMs: 120_000 }));
    const t1 = new Date().toISOString();
    if (!r.text.includes(OOM_NOTE_HEAD)) {
      // Names whatever killed the hog when the note is missing.
      const d = await client.execute(
        sh(`cat ${cgroupRoot}/memory.events ${cgroupRoot}/memory.swap.max; date -Ins; journalctl -o short-precise --since -3min --no-pager | grep -v " kernel: " | tail -40; journalctl -k -o short-precise --since -3min --no-pager | grep "Killed process"; ps -eo pid,ppid,stat,lstart,args`),
      );
      console.log(`no OOM note (exit ${r.exitCode}, ran ${t0}..${t1}); diagnostics:\n${d.stdout}${d.stderr}`);
    }
    expect(r.text, `exit ${r.exitCode}`).toContain(OOM_NOTE_HEAD);
    expect(r.text).toContain(`(${LIMIT})`);
    expect(r.exitCode).toBe(137);
    const after = await client.execute(sh("echo alive"));
    expect(after.stdout.trim()).toBe("alive");
  }, 180_000);

  it("flags a background job the kernel OOM-killed", async () => {
    await oomGroup(0);
    const jobs: JobRecord[] = [];
    const m = createJobManager({
      client: () => client,
      registry: { saveJob: async (_id, j) => void jobs.push(j), listJobs: async () => jobs },
      jobsDir: "/var/lib/oom-jobs",
      cgroupRoot,
    });
    const { jobId } = await m.start("conv-oom", HOG);
    let st = await m.check("conv-oom", jobId);
    for (let i = 0; i < 120 && st.state !== "exited"; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      st = await m.check("conv-oom", jobId);
    }
    expect(st.state).toBe("exited");
    expect(st.oomKilled).toBe(true);
    expect(st.memoryLimit).toBeTruthy();
  }, 180_000);

  it("names an OOM kill of the whole container", async () => {
    await oomGroup(1);
    const r = await seen(client.execute({ ...sh(HOG), timeoutMs: 120_000 }));
    expect(r.text).toContain("OUT OF MEMORY");
    expect(r.text).toContain("set_workspace_resources");
    await running();
  }, 240_000);
});
