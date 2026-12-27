/** An OOM kill inside the workspace is named as such, not left as a bare "Killed". */

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { wrapCommand } from "../../src/exec/k8sExec.js";
import { createLocalSandboxApiClient } from "../../src/exec/localExec.js";
import { oomKillNote } from "../../src/exec/oomKills.js";
import { createJobManager, type JobManagerDeps, type JobRecord } from "../../src/session/jobManager.js";

const SH = spawnSync("sh", ["-c", "command -v sh"], { encoding: "utf8" }).stdout.trim();

function run(argv: string[]) {
  const [, ...args] = argv;
  return spawnSync(SH, args, { encoding: "utf8" });
}

/** A fake cgroup v2 mount with `kills` OOM kills and a 4Gi limit. */
function cgroup(root: string, kills: number): void {
  writeFileSync(join(root, "memory.events"), `low 0\nhigh 0\nmax 3\noom 1\noom_kill ${kills}\noom_group_kill 0\n`);
  writeFileSync(join(root, "memory.max"), `${4 * 1024 ** 3}\n`);
}

/** sh that simulates the kernel OOM-killing the shell running it. */
const oomKill = (root: string) => `printf 'oom_kill 1\\n' > ${root}/memory.events; kill -9 $$`;

describe("OOM kill notes", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "oom-kills-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("wrapCommand names an OOM kill during the command, keeping its exit code", () => {
    cgroup(root, 0);
    const res = run(wrapCommand({ command: oomKill(root), args: [] }, "scooter-exec-oom-1", root));
    expect(res.status).toBe(137);
    expect(res.stderr).toContain(oomKillNote("4096Mi"));
  });

  it("wrapCommand adds nothing when no OOM kill happened", () => {
    cgroup(root, 2);
    const res = run(wrapCommand({ command: "echo hi; exit 4", args: [] }, "scooter-exec-oom-2", root));
    expect(res.stdout).toBe("hi\n");
    expect(res.status).toBe(4);
    expect(res.stderr).toBe("");
  });

  it("wrapCommand adds nothing where the cgroup is unreadable", () => {
    const res = run(wrapCommand({ command: "kill -9 $$", args: [] }, "scooter-exec-oom-3", join(root, "missing")));
    expect(res.status).toBe(137);
    expect(res.stderr).not.toContain("OUT OF MEMORY");
  });

  describe("background jobs", () => {
    const jobs = new Map<string, JobRecord>();
    const manager = (containerOom?: JobManagerDeps["containerOom"]) =>
      createJobManager({
        containerOom,
        client: () => createLocalSandboxApiClient(),
        registry: {
          async saveJob(_id, job) {
            jobs.set(job.jobId, job);
          },
          async listJobs() {
            return [...jobs.values()];
          },
        },
        jobsDir: join(root, "jobs"),
        cgroupRoot: root,
        newJobId: () => "job-oom",
      });
    const exited = async (m: ReturnType<typeof manager>) => {
      for (let i = 0; i < 100; i++) {
        const st = await m.check("conv-1", "job-oom");
        if (st.state === "exited") return st;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error("job never exited");
    };

    it("flags a job that was OOM-killed, with the memory limit", async () => {
      cgroup(root, 0);
      writeFileSync(join(root, "oom.sh"), oomKill(root));
      const m = manager();
      await m.start("conv-1", `sh ${root}/oom.sh`);
      const st = await exited(m);
      expect(st.exitCode).toBe(137);
      expect(st.oomKilled).toBe(true);
      expect(st.memoryLimit).toBe("4096Mi");
    });

    // Simulates a container OOM kill: the job dies, the counter resets.
    const containerKill = async (m: ReturnType<typeof manager>) => {
      cgroup(root, 5);
      await m.start("conv-1", "sleep 10");
      const pid = Number(readFileSync(join(root, "jobs", "job-oom", "pid"), "utf8"));
      process.kill(pid, "SIGKILL");
      spawnSync("pkill", ["-KILL", "-s", String(pid)]);
      cgroup(root, 0);
      return exited(m);
    };

    it("flags a died job when the workspace container was OOM-killed after it started", async () => {
      const asked: Date[] = [];
      const m = manager(async (_id, since) => {
        asked.push(since);
        return { limit: "4Gi" };
      });
      const st = await containerKill(m);
      expect(st.died).toBe(true);
      expect(st.oomKilled).toBe(true);
      expect(st.memoryLimit).toBe("4Gi");
      expect(asked.at(-1)?.getTime()).toBe(jobs.get("job-oom")?.startedAt);
    });

    it("leaves a died job unflagged when the container was not OOM-killed", async () => {
      const st = await containerKill(manager(async () => null));
      expect(st.died).toBe(true);
      expect(st.oomKilled).toBeUndefined();
    });

    it("leaves a clean job unflagged", async () => {
      cgroup(root, 5);
      const m = manager();
      await m.start("conv-1", "sh -c 'exit 3'");
      const st = await exited(m);
      expect(st.exitCode).toBe(3);
      expect(st.oomKilled).toBeUndefined();
    });
  });
});
