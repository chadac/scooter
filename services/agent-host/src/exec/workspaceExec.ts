/**
 * ExecBackend: services ACP terminal/* and fs/* by running commands in the
 * session's workspace pod via the Kubernetes exec API, with no in-pod HTTP server.
 * `run` execs and collects output, `readTextFile`/`writeTextFile` exec `cat`,
 * and `spawn` execs with streamed output. `connectWorkspace` resolves a SandboxRef to
 * a pod-exec client; the unit tier injects a fake SandboxApiClient directly.
 */

import type {
  ExecBackend,
  ExecRequest,
  ExecResult,
  SandboxRef,
  TerminalHandle,
} from "../types.js";
import { debugError } from "../debug.js";
import { formatError, logger } from "../log.js";
import { WorkspaceDownError } from "./k8sExec.js";

const log = logger("exec");

/** Thin exec client for one workspace pod; production wraps pods/exec and tests inject a fake. */
export interface SandboxApiClient {
  execute(req: ExecRequest, signal?: AbortSignal): Promise<ExecResult>;
  download(path: string): Promise<string>;
  upload(path: string, content: string): Promise<void>;
  /** Write raw bytes (base64-encoded) to `path`, creating parent dirs, streaming the base64 over stdin so it survives the single-argv limit. */
  uploadBinary(path: string, base64: string): Promise<void>;
  /** How the exec stream is reached. "k8s-exec" in production. */
  readonly mode: "k8s-exec" | "direct";
  /** Set while commands can't start because the workspace pod isn't Ready; undefined once it is. */
  waitingFor?(): string | undefined;
}

/** Resolves a SandboxRef to a pod-exec client; implemented in ./k8sExec.ts and re-exported here as the public seam. */
export { connectWorkspace } from "./k8sExec.js";

/** Options for the exec backend. */
export interface WorkspaceExecOptions {
  /** Default per-command deadline in ms (5 min; 0 disables); a request's `timeoutMs` overrides it. */
  commandTimeoutMs?: number;
}

const DEFAULT_COMMAND_TIMEOUT_MS = 5 * 60 * 1000;

/** Constructs an ExecBackend bound to one workspace. */
export function createWorkspaceExecBackend(raw: SandboxApiClient, opts: WorkspaceExecOptions = {}): ExecBackend {
  const commandTimeoutMs = opts.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  // Every call waits for queued background writes, so a tool sees its uploads.
  let writes: Promise<unknown> = Promise.resolve();
  const api: SandboxApiClient = {
    mode: raw.mode,
    // Every command, run or spawned, gets its deadline here.
    async execute(req, signal) {
      await writes;
      const timeoutMs = req.timeoutMs ?? commandTimeoutMs;
      if (!(timeoutMs > 0)) return raw.execute(req, signal);
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      if (signal?.aborted) controller.abort();
      else signal?.addEventListener("abort", onAbort, { once: true });
      let timedOut = false;
      // Set only if the command never reached the pod.
      let notReady: string | undefined;
      const timer = setTimeout(() => {
        timedOut = true;
        notReady = raw.waitingFor?.();
        controller.abort();
      }, timeoutMs);
      const timedOutResult = (partial?: ExecResult): ExecResult => {
        const msg = notReady
          ? `the command never started: ${notReady}. This is the platform, not your command, and ` +
            `/workspace is safe. Tell the user, and retry in a few minutes rather than narrowing the command`
          : `command timed out after ${Math.round(timeoutMs / 1000)}s and was terminated — ` +
            `narrow it (e.g. scope the path, avoid scanning /nix/store or /) or run it in the background`;
        const stderr = partial?.stderr ?? "";
        const sep = stderr && !stderr.endsWith("\n") ? "\n" : "";
        return { stdout: partial?.stdout ?? "", stderr: `${stderr}${sep}${msg}`, exitCode: 124 }; // timeout(1)'s exit code
      };
      try {
        const res = await raw.execute({ ...req, timeoutMs }, controller.signal);
        return timedOut ? timedOutResult(res) : res;
      } catch (err) {
        if (timedOut) return timedOutResult();
        throw err;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      }
    },
    download: (path) => writes.then(() => raw.download(path)),
    upload: (path, content) => writes.then(() => raw.upload(path, content)),
    uploadBinary: (path, base64) => writes.then(() => raw.uploadBinary(path, base64)),
    ...(raw.waitingFor ? { waitingFor: () => raw.waitingFor!() } : {}),
  };
  return {
    writeBinaryFileLater(path, base64) {
      const write = writes.then(() => raw.uploadBinary(path, base64));
      writes = write.catch(() => {});
      return write;
    },

    run(req, signal) {
      return api.execute(req, signal);
    },

    readTextFile(path) {
      return api.download(path);
    },

    writeTextFile(path, content) {
      return api.upload(path, content);
    },

    writeBinaryFile(path, base64) {
      return api.uploadBinary(path, base64);
    },

    spawn(req): TerminalHandle {
      // A terminal is modelled as a single execution whose output is streamed once, then an exit.
      const outputCbs = new Set<(chunk: string) => void>();
      // A unique id per spawn, never derived from the command, since the ACP terminal id
      // keys the client's per-terminal maps and two concurrent identical commands must not collide.
      const id = `term-${nextTerminalSeq()}`;
      let exit: { exitCode: number } | undefined;
      let buffered = ""; // retain output for subscribers that attach after exec

      // Aborting closes the exec's pods/exec WebSocket, which SIGTERMs the command's shell.
      const controller = new AbortController();

      // A user kill settles the terminal at once rather than waiting for `execute` to notice
      // the abort: in production `execute` first waits (up to 90s, signal-blind) for a ready
      // workspace pod, so a Stop pressed during a cold start would otherwise do nothing until the
      // pod came up. The late execute then sees an already-aborted signal and never runs.
      let killed = false;
      let resolveKilled: (r: { exitCode: number }) => void = () => {};
      const killedPromise = new Promise<{ exitCode: number }>((r) => (resolveKilled = r));

      const execPromise = api
        .execute(req, controller.signal)
        .then((res): { exitCode: number } => {
          if (killed) return exit!;
          const chunk = res.stdout + (res.stderr ? res.stderr : "");
          buffered += chunk;
          for (const cb of outputCbs) cb(chunk);
          exit = { exitCode: res.exitCode };
          return exit;
        })
        .catch((err): { exitCode: number } => {
          if (killed) return exit!;
          // A failed exec must not reject (goose's terminal/wait_for_exit would lose the
          // run), so surface it as terminal output plus a non-zero exit.
          const formatted = formatError(err);
          const detail = String(formatted.message ?? JSON.stringify(formatted));
          // A restarting workspace is infrastructure, not a bug.
          if (err instanceof WorkspaceDownError) log.warn("spawn execute failed: workspace container down", { error: detail });
          else log.errorWith("spawn execute failed", err);
          const msg = `exec failed: ${detail}`;
          buffered += msg;
          for (const cb of outputCbs) cb(msg);
          exit = { exitCode: 1 };
          return exit;
        });
      const exitPromise = Promise.race([execPromise, killedPromise]);

      return {
        id,
        onOutput(cb) {
          outputCbs.add(cb);
          // Replay output that arrived before this subscriber attached.
          if (buffered) cb(buffered);
        },
        async waitForExit() {
          return exit ?? (await exitPromise);
        },
        async kill() {
          // Close this exec's WebSocket, which SIGTERMs the command's shell; idempotent.
          controller.abort();
          if (exit || killed) return;
          killed = true;
          // 130 = killed by SIGINT/SIGTERM-style interrupt, the same code the exec layer uses.
          exit = { exitCode: 130 };
          resolveKilled(exit);
        },
        async release() {
          outputCbs.clear();
        },
      };
    },
  };
}

// Monotonic terminal-id counter, unique per process.
let terminalSeq = 0;
function nextTerminalSeq(): number {
  return ++terminalSeq;
}

export type { ExecBackend, ExecRequest, ExecResult, TerminalHandle, SandboxRef };
