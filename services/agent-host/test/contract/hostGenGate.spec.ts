/** A takeover kills older hosts' commands; a stale command refuses to run. */

import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { wrapCommand } from "../../src/exec/k8sExec.js";
import {
  MARK_DIR,
  SUPERSEDED_EXIT,
  SUPERSEDED_MSG,
  gateCheck,
  gatedTag,
  parseTakeover,
  takeoverScript,
} from "../../src/exec/hostGen.js";

const SH = spawnSync("sh", ["-c", "command -v sh"], { encoding: "utf8" }).stdout.trim();

describe("workspace generation gate", () => {
  let dir: string;
  // Point the scripts at a scratch mark dir.
  const local = (s: string) => s.replaceAll(MARK_DIR, dir);
  const gated = (gen: number, command: string) =>
    wrapCommand({ command, args: [] }, gatedTag(gen, randomUUID()), undefined, true).map(local);
  const run = (argv: string[]) => spawnSync(SH, argv.slice(1), { encoding: "utf8" });
  const takeover = (gen: number) => run(["sh", "-c", local(takeoverScript(gen))]);

  beforeEach(() => {
    dir = join(mkdtempSync(join(tmpdir(), "host-gen-")), "marks");
  });
  afterEach(() => rmSync(join(dir, ".."), { recursive: true, force: true }));

  it("runs a gated command before any takeover", () => {
    const res = run(gated(1, "echo hi; exit 3"));
    expect(res.stdout).toBe("hi\n");
    expect(res.status).toBe(3);
  });

  it("refuses a command below the mark, and runs one at it @proves", () => {
    expect(takeover(2).status).toBe(0);
    const stale = run(gated(1, "echo ran"));
    expect(stale.status).toBe(SUPERSEDED_EXIT);
    expect(stale.stdout).toBe("");
    expect(stale.stderr).toContain(SUPERSEDED_MSG);
    expect(run(gated(2, "echo ran")).stdout).toBe("ran\n");
    expect(run(gated(3, "echo ran")).stdout).toBe("ran\n");
  });

  it("refuses a stale file write", () => {
    takeover(2);
    const res = run(["sh", "-c", local(`${gateCheck(1)}echo wrote`)]);
    expect(res.status).toBe(SUPERSEDED_EXIT);
    expect(run(["sh", "-c", local(`${gateCheck(2)}echo wrote`)]).stdout).toBe("wrote\n");
  });

  it("kills an older host's running command and names it @proves", async () => {
    const [cmd, ...args] = gated(1, "sleep 30 # old-host-marker");
    const child = spawn(cmd === "sh" ? SH : cmd!, args, { stdio: "ignore" });
    const exited = new Promise<number | null>((r) => child.on("exit", (code, sig) => r(code ?? (sig ? -1 : null))));
    // Wait until the inner shell is up.
    for (let i = 0; i < 50 && !spawnSync("pgrep", ["-f", "old-host-marker"]).stdout.length; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const res = takeover(2);
    expect(res.status).toBe(0);
    expect(parseTakeover(res.stdout)).toEqual(["sleep 30 # old-host-marker"]);
    await expect(Promise.race([exited, new Promise((r) => setTimeout(() => r("alive"), 10_000))])).resolves.not.toBe("alive");
  });

  it("spares commands at or above its generation", async () => {
    const [cmd, ...args] = gated(2, "sleep 30 # same-gen-marker");
    const child = spawn(cmd === "sh" ? SH : cmd!, args, { stdio: "ignore" });
    try {
      for (let i = 0; i < 50 && !spawnSync("pgrep", ["-f", "same-gen-marker"]).stdout.length; i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(parseTakeover(takeover(2).stdout)).toEqual([]);
      expect(child.exitCode).toBeNull();
    } finally {
      child.kill("SIGKILL");
      spawnSync("pkill", ["-KILL", "-f", "same-gen-marker"]);
    }
  });

  it("never lowers the mark, and prunes the files below it", () => {
    takeover(2);
    takeover(3);
    takeover(1);
    expect(run(gated(2, "echo ran")).status).toBe(SUPERSEDED_EXIT);
    expect(readdirSync(dir).sort()).toEqual(["1", "3"]);
  });
});
