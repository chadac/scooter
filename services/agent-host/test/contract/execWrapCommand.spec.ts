/** Sandbox commands run under `timeout`, and a tag kill ends their whole process tree. */

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { killCommand, wrapCommand } from "../../src/exec/k8sExec.js";
import type { ExecRequest } from "../../src/types.js";

const SH = spawnSync("sh", ["-c", "command -v sh"], { encoding: "utf8" }).stdout.trim();

function run(argv: string[], env: NodeJS.ProcessEnv = process.env) {
  const [cmd, ...args] = argv;
  return spawnSync(cmd === "sh" ? SH : cmd!, args, { encoding: "utf8", env });
}

const tagged = (tag: string) => spawnSync("pgrep", ["-f", tag], { encoding: "utf8" }).stdout.trim();

describe("wrapCommand", () => {
  let root: string;
  let n = 0;
  const tag = () => `scooter-exec-test-${process.pid}-${++n}`;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "wrap-command-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("runs a shell line in cwd with env, keeping its exit code", () => {
    const req: ExecRequest = { command: 'pwd; echo "$GREETING"; exit 3', args: [], cwd: root, env: { GREETING: "it's me" } };
    const res = run(wrapCommand(req, tag()));
    expect(res.stdout).toBe(`${root}\nit's me\n`);
    expect(res.status).toBe(3);
  });

  it("quotes argv-form requests per token", () => {
    const res = run(wrapCommand({ command: "printf", args: ["%s|", "a b", "c'd"] }, tag()));
    expect(res.stdout).toBe("a b|c'd|");
  });

  it("gives the pod a deadline past agent-host's", () => {
    expect(wrapCommand({ command: "true", args: [], timeoutMs: 300_000 }, tag())[2]).toContain("timeout -k 5 310 ");
    expect(wrapCommand({ command: "true", args: [] }, tag())[2]).toContain("timeout -k 5 0 ");
  });

  it("runs the command bare where timeout is missing", () => {
    const bin = join(root, "bin");
    mkdirSync(bin);
    symlinkSync(SH, join(bin, "sh"));
    const res = run(wrapCommand({ command: "echo bare", args: [] }, tag()), { PATH: bin });
    expect(res.stdout).toBe("bare\n");
    expect(res.status).toBe(0);
  });

  it("killCommand ends the command and its children", async () => {
    const t = tag();
    const marker = join(root, "survived");
    const [cmd, ...args] = wrapCommand({ command: `sleep 30; touch ${marker}`, args: [], timeoutMs: 60_000 }, t);
    const child = spawn(cmd === "sh" ? SH : cmd!, args, { stdio: "ignore" });
    const exited = new Promise<number | null>((r) => child.on("exit", (code) => r(code)));
    for (let i = 0; i < 50 && !tagged(t); i++) await new Promise((r) => setTimeout(r, 20));
    expect(tagged(t)).not.toBe("");

    expect(run(killCommand(t)).status).toBe(0);
    expect(await exited).not.toBe(0);
    // timeout took the spawned pid and leads the command's process group.
    const group = () => spawnSync("pgrep", ["-g", String(child.pid)], { encoding: "utf8" }).stdout.trim();
    for (let i = 0; i < 50 && (tagged(t) || group()); i++) await new Promise((r) => setTimeout(r, 20));
    expect(tagged(t)).toBe("");
    expect(group()).toBe("");
    expect(existsSync(marker)).toBe(false);
  });
});
