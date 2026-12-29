/**
 * Production SandboxApiClient over the Kubernetes exec API (pods/exec). There is no
 * in-pod server: commands run via the exec subresource and file ops use cat.
 * Requires `get,create pods/exec` (plus get pods) RBAC on the agent-host SA.
 */

import { Writable, Readable, PassThrough } from "node:stream";
import { randomUUID } from "node:crypto";
import { debugError } from "../debug.js";
import { logger } from "../log.js";
import { existsSync } from "node:fs";
import net from "node:net";
import http from "node:http";
import https from "node:https";

import { KubeConfig, Exec, CoreV1Api, type V1Pod, type V1Status } from "@kubernetes/client-node";
import { WebSocketHandler } from "@kubernetes/client-node/dist/web-socket-handler.js";
import WebSocket from "ws";

import type { ExecRequest, ExecResult, SandboxRef } from "../types.js";
import type { SandboxApiClient } from "./workspaceExec.js";
import { describeContainerDown, describeWorkspaceDisruption, describeWorkspaceDown, workspaceOomKilledSince } from "./podDisruption.js";
import { CGROUP_ROOT, OOM_NOTE_HEAD, OOM_NOTE_SH, oomKillsFn, oomLimitFn } from "./oomKills.js";
import { podWaitStatus, setPodWaitStatus } from "./podReadiness.js";
import { diagnosePodWait } from "./podDiagnosis.js";
import { gateCheck, gatedTag, GATE_SH, GATE_TAIL } from "./hostGen.js";

const log = logger("k8sExec");

const SANDBOX_LABEL = "agents.x-k8s.io/sandbox-name";

const DEFAULT_CONTAINER = "sandbox";

/** Thrown when ensureRunning declines on purpose, e.g. a suspended conversation. */
export class ResumeRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResumeRefusedError";
  }
}

/** Collects a Writable's chunks into a string. */
function sink(): { stream: Writable; text: () => string } {
  const chunks: Buffer[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(Buffer.from(chunk));
      cb();
    },
  });
  return { stream, text: () => Buffer.concat(chunks).toString("utf8") };
}

function exitCodeFromStatus(status: V1Status | undefined): number {
  if (!status) return 0;
  if (status.status === "Success") return 0;
  // Non-zero exit is reported in causes as { reason: "ExitCode", message: "N" }.
  const cause = status.details?.causes?.find((c) => c.reason === "ExitCode");
  if (cause?.message) return Number.parseInt(cause.message, 10) || 1;
  return 1;
}

/** A k8s exec failure as an Error whose message carries the Status, so no caller prints `[object Object]`. */
export class K8sExecError extends Error {
  constructor(
    message: string,
    readonly status?: V1Status,
    readonly wsClose?: { code: number; reason: string },
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "K8sExecError";
  }

  /** A refused upgrade's HTTP status; ws puts it only in the message. */
  get httpStatus(): number | undefined {
    const m = /Unexpected server response: (\d{3})/.exec((this.cause as Error | undefined)?.message ?? "");
    return m ? Number(m[1]) : undefined;
  }
}

/** Backoff between opens; a failed open never ran its command. */
const OPEN_RETRY_DELAYS_MS = [250, 1_000];

/** One-second pod reads while waiting for kubelet to record a kill. */
const DISRUPTION_POLLS = 10;

/** TCP+TLS connect deadline; the kernel default is ~130s. */
const CONNECT_TIMEOUT_MS = 5_000;

/** A failed connect sent no request, so retrying is safe. */
function isConnectFailure(err: K8sExecError): boolean {
  return (err.cause as NodeJS.ErrnoException | undefined)?.syscall === "connect";
}

/** An exec refused because the workspace container is down and stayed down. */
export class WorkspaceDownError extends K8sExecError {
  constructor(err: K8sExecError, why: string) {
    super(`${err.message}. ${why} Call wait_for_workspace, then retry.`, err.status, err.wsClose, { cause: err.cause });
    this.name = "WorkspaceDownError";
  }
}

/** What a 5xx-refused open learned about the workspace container. */
export type ContainerCheck = { down: false } | { down: true; back: boolean; why: string };

/** Open an exec stream, retrying failed connects and 5xx upgrades. */
export async function openExecWithRetry<T>(
  open: () => Promise<T>,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  /** Waits out a restarting container once the quick retries run out. */
  awaitContainer?: () => Promise<ContainerCheck>,
): Promise<T> {
  let waited = false;
  for (let attempt = 0; ; attempt++) {
    try {
      return await open();
    } catch (e) {
      const err = toExecError(e);
      const status = err.httpStatus;
      const retryable = isConnectFailure(err) || (status !== undefined && status >= 500);
      if (!retryable) throw err;
      if (attempt >= OPEN_RETRY_DELAYS_MS.length) {
        // Kubelet answers 500 while the container restarts.
        if (waited || !awaitContainer || status === undefined) throw err;
        waited = true;
        const check = await awaitContainer();
        if (!check.down) throw err;
        if (!check.back) throw new WorkspaceDownError(err, check.why);
        attempt = -1;
        continue;
      }
      log.info("exec open failed; retrying", {
        http_status: status ?? null,
        code: (err.cause as NodeJS.ErrnoException | undefined)?.code ?? null,
        attempt: attempt + 1,
      });
      await sleep(OPEN_RETRY_DELAYS_MS[attempt]!);
    }
  }
}

/** Outlasts the first CrashLoopBackOff delays (10s, 20s). */
const CONTAINER_RESTART_WAIT_MS = 45_000;

/** Poll the workspace pod until `container` is up again, or the wait runs out. */
export async function waitForContainer(deps: {
  readPod: () => Promise<V1Pod | undefined>;
  container: string;
  signal?: AbortSignal;
  onDown?: (why: string) => void;
  sleep?: (ms: number) => Promise<void>;
  waitMs?: number;
}): Promise<ContainerCheck> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const check = async () => describeContainerDown(await deps.readPod(), deps.container);
  let why: string | undefined;
  try {
    why = await check();
  } catch {
    return { down: false }; // can't tell, so keep the original error
  }
  if (!why) return { down: false };
  deps.onDown?.(why);
  const until = Date.now() + (deps.waitMs ?? CONTAINER_RESTART_WAIT_MS);
  while (Date.now() < until && !deps.signal?.aborted) {
    await sleep(2_000);
    const now = await check().catch(() => why);
    if (!now) return { down: true, back: true, why };
    why = now;
  }
  return { down: true, back: false, why };
}

/** Fail a plain http(s).Agent connect slower than `timeoutMs`. */
export function boundAgentConnect(agent: unknown, timeoutMs = CONNECT_TIMEOUT_MS): void {
  // Proxy agents return already-connected sockets, so skip them.
  const proto = agent ? Object.getPrototypeOf(agent) : undefined;
  const readyEvent = proto === https.Agent.prototype ? "secureConnect" : proto === http.Agent.prototype ? "connect" : undefined;
  if (!readyEvent) return;
  const a = agent as { createConnection: (o: { host?: string; port?: number }, cb?: unknown) => net.Socket };
  const connect = a.createConnection.bind(a);
  a.createConnection = (o, cb) => {
    const socket = connect(o, cb);
    const timer = setTimeout(() => {
      const msg = `connect ETIMEDOUT ${o.host}:${o.port} (no answer in ${timeoutMs}ms)`;
      socket.destroy(Object.assign(new Error(msg), { code: "ETIMEDOUT", syscall: "connect" }));
    }, timeoutMs);
    socket.once(readyEvent, () => clearTimeout(timer));
    socket.once("close", () => clearTimeout(timer));
    return socket;
  };
}

/** An Exec whose connect gives up instead of hanging. */
function boundedExec(kc: KubeConfig): Exec {
  // client-node makes a fresh agent per connect, wrapped once.
  const handler = new WebSocketHandler(kc, (uri, protocols, opts) => {
    boundAgentConnect(opts.agent);
    return new WebSocket(uri, protocols, opts as WebSocket.ClientOptions) as never;
  });
  return new Exec(kc, handler);
}

const isStatus = (v: unknown): v is V1Status =>
  !!v && typeof v === "object" && ((v as V1Status).kind === "Status" || ("status" in v && "reason" in v));

/** One line for a k8s Status: `reason: message (code N) [cause; cause]`. */
export function describeStatus(s: V1Status): string {
  const causes = (s.details?.causes ?? [])
    .map((c) => [c.reason, c.field, c.message].filter(Boolean).join(" "))
    .filter(Boolean);
  return [
    [s.reason, s.message].filter(Boolean).join(": ") || s.status || "Failure",
    s.code !== undefined ? `(code ${s.code})` : "",
    causes.length ? `[${causes.join("; ")}]` : "",
  ].filter(Boolean).join(" ");
}

/** Normalize whatever exec() / the WebSocket rejected with into a K8sExecError. */
export function toExecError(e: unknown, wsClose?: { code: number; reason: string }): K8sExecError {
  if (e instanceof K8sExecError) return e;
  const closeNote = wsClose ? ` (ws close ${wsClose.code}${wsClose.reason ? ` ${wsClose.reason}` : ""})` : "";
  // ApiException-style errors carry the Status as `body` (possibly as JSON text).
  let body: unknown = (e as { body?: unknown } | undefined)?.body;
  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch {
      /* not JSON */
    }
  }
  const status = isStatus(e) ? e : isStatus(body) ? body : undefined;
  if (status) return new K8sExecError(`k8s exec failed: ${describeStatus(status)}${closeNote}`, status, wsClose, { cause: e });
  // A ws ErrorEvent wraps the real error.
  const inner = (e as { error?: unknown } | undefined)?.error;
  if (inner instanceof Error) return new K8sExecError(`k8s exec failed: ${inner.message}${closeNote}`, undefined, wsClose, { cause: inner });
  if (e instanceof Error) return new K8sExecError(`k8s exec failed: ${e.message}${closeNote}`, undefined, wsClose, { cause: e });
  const msg = (e as { message?: unknown } | undefined)?.message;
  let text: string;
  if (typeof msg === "string" && msg) text = msg;
  else {
    try {
      text = JSON.stringify(e) ?? String(e);
    } catch {
      text = String(e);
    }
  }
  if (!text || text === "{}") text = "no error detail";
  return new K8sExecError(`k8s exec failed: ${text}${closeNote}`, undefined, wsClose, { cause: e });
}

export interface K8sExecOptions {
  kubeConfig?: KubeConfig;
  container?: string;
  /** Explicit pod name; otherwise resolved from the Sandbox's labelled pod. */
  podName?: string;
  /** Called once when the pod-readiness poll finds no pod at all, to resume a workspace suspended out from under a live bridge; absent means no self-heal. */
  ensureRunning?: () => Promise<void>;
  /** How long to wait for a Ready pod (ms); defaults to 90s. */
  readyDeadlineMs?: number;
  /** The workspace's own cgroup; differs only without a private cgroup namespace. */
  cgroupRoot?: string;
  /** The generation commands present to the workspace gate; none skips it. */
  generation?: () => number | undefined;
}

/** Resolves a SandboxRef to a connected pod-exec client. */
export async function connectWorkspace(
  ref: SandboxRef,
  opts: K8sExecOptions = {},
): Promise<SandboxApiClient> {
  const kc = opts.kubeConfig ?? defaultKubeConfig();
  // Prefer a pod name the caller already knows (the controller names the pod after the
  // Sandbox, so ref.name is the pod name), which needs no `get/list pods` RBAC.
  const podName = opts.podName ?? (ref.podIP ? ref.name : await resolvePodName(kc, ref, opts.ensureRunning, opts.readyDeadlineMs));
  return createK8sSandboxApiClient(ref, { ...opts, kubeConfig: kc, podName });
}

/** Container's memory limit if OOM-killed since `since`, else null. */
export async function workspaceContainerOomSince(
  ref: SandboxRef,
  since: Date,
  opts: Pick<K8sExecOptions, "kubeConfig" | "container"> = {},
): Promise<{ limit?: string } | null> {
  const core = (opts.kubeConfig ?? defaultKubeConfig()).makeApiClient(CoreV1Api);
  // The controller names the pod after the Sandbox.
  const pod = await core.readNamespacedPod({ namespace: ref.namespace, name: ref.name });
  return workspaceOomKilledSince(pod, opts.container ?? DEFAULT_CONTAINER, since);
}

/** The conversation pod's address for direct in-cluster HTTP/WS; `podIP` changes across suspend/resume, so re-resolve rather than cache it. */
export interface PodTarget {
  name: string;
  podIP: string;
}

type Pod = Awaited<ReturnType<CoreV1Api["readNamespacedPod"]>>;

/** Injectable options for the ready-pod poll, so a test can collapse it without a real k8s client. */
export interface ResolveReadyPodDeps {
  listCandidates: () => Promise<Pod[]>;
  ensureRunning?: () => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  deadlineMs?: number;
  /** Why the candidates aren't Ready; absent means the wait carries no reason. */
  diagnose?: (pods: Pod[]) => Promise<string>;
}

/** How often a wait re-reads the pod's events for its reason. */
const DIAGNOSE_EVERY_MS = 15_000;

/** Running, every container ready, and not terminating (those still report ready). */
export function isReadyPod(p: Pod): boolean {
  return (
    !p.metadata?.deletionTimestamp &&
    p.status?.phase === "Running" &&
    (p.status?.containerStatuses ?? []).every((c) => c.ready)
  );
}

/** One in-flight Ready-pod wait per workspace, which every caller joins. */
interface SharedPodWait {
  pod: Promise<Pod>;
  /** The latest deadline any joined caller asked for. */
  until: number;
  ensureRunning?: () => Promise<void>;
  lastRunning?: Pod;
  reason?: string;
}

const sharedPodWaits = new Map<string, SharedPodWait>();

function noReadyPodError(ref: SandboxRef, reason: string | undefined): Error {
  // The agent runs without the pod, so point it at the wait tool.
  return new Error(
    `no ready pod for workspace ${ref.namespace}/${ref.name}${reason ? `: ${reason}` : ""}; ` +
      "it may still be starting, so call wait_for_workspace, then retry",
  );
}

/** Wait for a Running and Ready pod, sharing one poll per workspace; `deadlineMs` bounds this caller only. */
export function pollForReadyPod(ref: SandboxRef, deps: ResolveReadyPodDeps): Promise<Pod> {
  const key = `${ref.namespace}/${ref.name}`;
  const until = Date.now() + (deps.deadlineMs ?? 90_000);
  let w = sharedPodWaits.get(key);
  if (w) {
    w.until = Math.max(w.until, until);
    w.ensureRunning ??= deps.ensureRunning;
  } else {
    const fresh = { until, ensureRunning: deps.ensureRunning } as SharedPodWait;
    fresh.pod = pollShared(ref, deps, fresh).finally(() => {
      if (sharedPodWaits.get(key) === fresh) sharedPodWaits.delete(key);
    });
    sharedPodWaits.set(key, (w = fresh));
  }
  const shared = w;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const mine = new Promise<Pod>((resolve, reject) => {
    timer = setTimeout(() => {
      // Not extended: the poll itself ends now, with the fuller answer.
      if (Date.now() >= shared.until) return;
      if (shared.lastRunning) return resolve(shared.lastRunning);
      // Callers that keep joining keep the shared poll from expiring, so record this failure here.
      const status = podWaitStatus(ref);
      setPodWaitStatus(ref, {
        since: status?.since ?? Date.now(),
        checkedAt: Date.now(),
        reason: shared.reason,
        failedAt: Date.now(),
      });
      reject(noReadyPodError(ref, shared.reason));
    }, Math.max(0, until - Date.now()));
    timer.unref?.();
  });
  return Promise.race([shared.pod, mine]).finally(() => clearTimeout(timer));
}

/** Poll until a Running and Ready pod backs the workspace, firing `ensureRunning` once if the first lookup finds no pod at all. */
async function pollShared(ref: SandboxRef, deps: ResolveReadyPodDeps, w: SharedPodWait): Promise<Pod> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const started = Date.now();
  let lastRunning: Pod | undefined;
  let healed = false; // ensureRunning is fired at most once
  let waitLogged = false; // one "waiting" line per call, not one per poll
  let reason: string | undefined;
  let diagnosedAt = -Infinity;
  for (;;) {
    const candidates = await deps.listCandidates();
    // No pod at all: resume once so the controller recreates it, then keep polling.
    if (candidates.length === 0 && w.ensureRunning && !healed) {
      healed = true;
      // Logged loudly because a resume fired against a just-suspended workspace leaves a
      // pod running with no conversation attached.
      log.warn("resume-on-missing-pod: no pod for this workspace; resuming it", {
        namespace: ref.namespace,
        pod_name: ref.name,
      });
      try {
        await w.ensureRunning();
      } catch (err) {
        // Expected refusal: stop polling and report why.
        if (err instanceof ResumeRefusedError) {
          log.info("resume-on-missing-pod refused", { namespace: ref.namespace, pod_name: ref.name, reason: err.message });
          throw err;
        }
        log.errorWith("resume-on-missing-pod failed", err, {
          namespace: ref.namespace,
          pod_name: ref.name,
        });
        // A 404 means the Sandbox CR itself is gone, so fail now rather than poll to the deadline.
        if ((err as { code?: number }).code === 404) {
          throw new Error(`workspace ${ref.namespace}/${ref.name} is gone (404 on resume)`);
        }
      }
      await sleep(1500);
      continue; // re-poll: the pod is now being recreated
    }
    const ready = candidates.find(isReadyPod);
    if (ready?.metadata?.name) {
      // Cleared only on success: after a failed wait it stays (for a while) for conversation_status.
      setPodWaitStatus(ref, undefined);
      const waitedMs = Date.now() - started;
      // A wait that spanned more than one poll is latency the caller's turn is eating, so record it.
      if (waitedMs > 2_000) {
        log.info("ready-pod wait ended", {
          namespace: ref.namespace,
          pod_name: ready.metadata.name,
          waited_ms: waitedMs,
          healed,
        });
      }
      return ready;
    }
    const expired = Date.now() > w.until;
    if (deps.diagnose && (expired || Date.now() - diagnosedAt >= DIAGNOSE_EVERY_MS)) {
      diagnosedAt = Date.now();
      reason = await deps.diagnose(candidates).catch(() => reason);
      w.reason = reason;
    }
    // Lets a command that times out here say it never started, and conversation_status say why.
    // An earlier failure stands until a Ready pod clears it.
    setPodWaitStatus(ref, { since: started, checkedAt: Date.now(), reason, failedAt: expired ? Date.now() : podWaitStatus(ref)?.failedAt });
    if (!waitLogged) {
      waitLogged = true;
      log.info("waiting for a ready pod", {
        namespace: ref.namespace,
        sandbox: ref.name,
        candidates: candidates.map((p) => ({
          name: p.metadata?.name,
          phase: p.status?.phase,
          ready: (p.status?.containerStatuses ?? []).map((c) => c.ready),
        })),
      });
    }
    lastRunning = candidates.find((p) => p.status?.phase === "Running") ?? lastRunning;
    w.lastRunning = lastRunning;
    if (expired) {
      // Fall back to any Running pod (or fail) rather than hang forever, warning once per workspace.
      log.warnOnce(`ready-pod:${ref.namespace}/${ref.name}`, "ready-pod deadline expired", {
        namespace: ref.namespace,
        sandbox: ref.name,
        waited_ms: Date.now() - started,
        falling_back_to: lastRunning?.metadata?.name ?? null,
        reason,
      });
      if (lastRunning) return lastRunning;
      throw noReadyPodError(ref, reason);
    }
    await sleep(1500);
  }
}

/** The workspace's pods, by label selector or else direct pod name. */
async function listWorkspacePods(core: CoreV1Api, ref: SandboxRef): Promise<Pod[]> {
  const pods = await core.listNamespacedPod({
    namespace: ref.namespace,
    labelSelector: `${SANDBOX_LABEL}=${ref.name}`,
  });
  if (pods.items.length > 0) return pods.items;
  try {
    const pod = await core.readNamespacedPod({ namespace: ref.namespace, name: ref.name });
    return pod ? [pod] : [];
  } catch {
    return []; // pod not yet created
  }
}

/** Poll until a Running and Ready pod backs the workspace, since exec against a ContainerCreating pod fails. */
async function resolveReadyPod(
  kc: KubeConfig,
  ref: SandboxRef,
  ensureRunning?: () => Promise<void>,
  deadlineMs?: number,
): Promise<Pod> {
  const core = kc.makeApiClient(CoreV1Api);
  return pollForReadyPod(ref, {
    ensureRunning,
    deadlineMs,
    diagnose: (pods) => diagnosePodWait(core, ref.namespace, pods),
    listCandidates: () => listWorkspacePods(core, ref),
  });
}

/** Whether a Ready pod backs the workspace now: one lookup, no waiting. */
export async function workspacePodReady(ref: SandboxRef, opts: { kubeConfig?: KubeConfig } = {}): Promise<boolean> {
  const core = (opts.kubeConfig ?? defaultKubeConfig()).makeApiClient(CoreV1Api);
  return (await listWorkspacePods(core, ref)).some(isReadyPod);
}

/** Wait up to `timeoutMs` for a Ready pod; undefined when Ready, else why not. */
export async function waitForWorkspacePod(
  ref: SandboxRef,
  opts: { timeoutMs: number; ensureRunning?: () => Promise<void>; kubeConfig?: KubeConfig },
): Promise<string | undefined> {
  try {
    const pod = await resolveReadyPod(opts.kubeConfig ?? defaultKubeConfig(), ref, opts.ensureRunning, opts.timeoutMs);
    // A timed-out poll returns a Running, unready pod.
    if (isReadyPod(pod)) return undefined;
    return podWaitStatus(ref)?.reason ?? "pod Running but not Ready";
  } catch (e) {
    return (e as Error).message;
  }
}

async function resolvePodName(
  kc: KubeConfig,
  ref: SandboxRef,
  ensureRunning?: () => Promise<void>,
  deadlineMs?: number,
): Promise<string> {
  const pod = await resolveReadyPod(kc, ref, ensureRunning, deadlineMs);
  const name = pod.metadata?.name;
  if (!name) throw new Error(`ready pod for workspace ${ref.namespace}/${ref.name} has no name`);
  return name;
}

/** Resolve a workspace to its pod name and routable pod IP for the web-service reverse proxy; throws if no ready pod has an IP. */
export async function resolvePodTarget(
  ref: SandboxRef,
  opts: { kubeConfig?: KubeConfig } = {},
): Promise<PodTarget> {
  // A pod IP the caller already knows needs no `get pods`.
  if (ref.podIP) return { name: ref.name, podIP: ref.podIP };
  const kc = opts.kubeConfig ?? defaultKubeConfig();
  const pod = await resolveReadyPod(kc, ref);
  const name = pod.metadata?.name;
  const podIP = pod.status?.podIP;
  if (!name || !podIP) {
    throw new Error(`ready pod for workspace ${ref.namespace}/${ref.name} has no name/podIP`);
  }
  return { name, podIP };
}

export function createK8sSandboxApiClient(
  ref: SandboxRef,
  opts: K8sExecOptions = {},
): SandboxApiClient {
  const container = opts.container ?? DEFAULT_CONTAINER;
  const podName = opts.podName ?? ref.name;

  // A fresh Exec per call picks up the rotating projected SA token, which the client-node
  // Exec caches at construction.
  const freshExec = (): Exec => boundedExec(opts.kubeConfig ?? defaultKubeConfig());

  const execRaw = (
    command: string[],
    stdin?: Readable,
    signal?: AbortSignal,
    /** Marks the command's processes so an abort can kill them. */
    tag?: string,
    summary = command.join(" "),
  ): Promise<ExecResult> =>
    new Promise((resolve, reject) => {
      const out = sink();
      const err = sink();
      let status: V1Status | undefined;
      // Stall watchdog: names the stage a still-running exec is stuck in (an unanswered
      // upgrade or a WS with no close frame) without ever killing it.
      const startedAt = Date.now();
      let stage = "upgrade-pending"; // -> "ws-open" -> settled
      let settled = false;
      const cmdSummary = summary.slice(0, 120);
      const watchdog = setInterval(() => {
        if (settled) return;
        log.warn("exec still running", {
          namespace: ref.namespace,
          pod_name: podName,
          stage,
          elapsed_ms: Date.now() - startedAt,
          cmd: cmdSummary,
        });
      }, 30_000);
      watchdog.unref?.();
      const settle = () => {
        settled = true;
        clearInterval(watchdog);
      };
      log.debug("exec dispatch", { namespace: ref.namespace, pod_name: podName, cmd: cmdSummary });
      /** The WebSocket close frame, kept so a property-less failure event still has something diagnosable attached. */
      let lastClose: { code: number; reason: string } | undefined;
      if (signal?.aborted) {
        // Already cancelled before we even opened the stream.
        settle();
        resolve({ stdout: out.text(), stderr: "aborted", exitCode: 130 });
        return;
      }
      openExecWithRetry(
        () =>
          freshExec().exec(
            ref.namespace,
            podName,
            container,
            command,
            out.stream,
            err.stream,
            stdin ?? null,
            false,
            (s: V1Status) => {
              status = s;
            },
          ),
        undefined,
        () => awaitContainer(signal),
      )
        .then((ws) => {
          stage = "ws-open";
          log.debug("exec ws open", {
            namespace: ref.namespace,
            pod_name: podName,
            upgrade_ms: Date.now() - startedAt,
          });
          // Closing the pods/exec WebSocket tears down the remote exec, so a cancel ends
          // a long-running command mid-flight.
          const onAbort = () => {
            // A closed stream leaves the process running, so kill it.
            if (tag) {
              execRaw(killCommand(tag)).catch((e: unknown) =>
                log.warn("kill after abort failed", { pod_name: podName, error: String(e) }),
              );
            }
            try {
              (ws as { close?: () => void }).close?.();
            } catch {
              /* already closing */
            }
            // Do not wait for the close handshake, which kubelet may not ack until the
            // exec'd process exits: resolve now and force the socket down.
            try {
              (ws as { terminate?: () => void }).terminate?.();
            } catch {
              /* already down */
            }
            settle();
            resolve({
              stdout: out.text(),
              stderr: err.text(),
              exitCode: 130,
            });
          };
          if (signal) {
            if (signal.aborted) onAbort();
            else signal.addEventListener("abort", onAbort, { once: true });
          }
          // Capture the close code/reason, since the error paths below may receive an
          // event with no own properties.
          ws.on("close", (code?: number, reason?: Buffer) => {
            if (code !== undefined) lastClose = { code, reason: reason?.toString() || "" };
            settle();
            const exit_code = signal?.aborted ? 130 : exitCodeFromStatus(status);
            log.debug("exec closed", {
              namespace: ref.namespace,
              pod_name: podName,
              exit_code,
              duration_ms: Date.now() - startedAt,
              ws_close: lastClose ?? null,
            });
            const result = { stdout: out.text(), stderr: err.text(), exitCode: exit_code };
            // Only a kill, or a close with no status, can mean the workspace died.
            // The wrapper already named an in-workspace OOM kill.
            const named = result.stderr.includes(OOM_NOTE_HEAD);
            if (signal?.aborted || named || (status && exit_code !== 137 && exit_code !== 143)) {
              resolve(result);
              return;
            }
            void explainDisruption(new Date(startedAt), true).then((note) => {
              if (!note) return resolve(result);
              const sep = result.stderr && !result.stderr.endsWith("\n") ? "\n" : "";
              resolve({
                stdout: result.stdout,
                stderr: `${result.stderr}${sep}${note}\n`,
                exitCode: exit_code === 0 ? 137 : exit_code,
              });
            });
          });
          ws.on("error", (e: unknown) => {
            settle();
            const err = toExecError(e, lastClose);
            log.errorWith("ws error", err, { status: err.status ?? null, ws_close: lastClose ?? null });
            void withDisruptionNote(err, new Date(startedAt), true).then(reject);
          });
        })
        .catch((e: unknown) => {
          settle();
          const err = toExecError(e, lastClose);
          const fields = { status: err.status ?? null, http_status: err.httpStatus ?? null, ws_close: lastClose ?? null };
          // 404: pod deleted; the disruption note tells the caller.
          if (err.httpStatus === 404) log.info("exec() rejected: pod gone", { ...fields, pod_name: podName });
          // The agent sees the reason; nothing for us to fix.
          else if (err instanceof WorkspaceDownError) log.warn("exec() rejected: workspace container down", { ...fields, pod_name: podName, error: err.message });
          else log.errorWith("exec() rejected", err, fields);
          if (err instanceof WorkspaceDownError) reject(err);
          else void withDisruptionNote(err, new Date(startedAt), false).then(reject);
        });
    });

  /** After a 5xx exec refusal: if the container is down, wait for it to come back. */
  const awaitContainer = (signal?: AbortSignal): Promise<ContainerCheck> => {
    const core = (opts.kubeConfig ?? defaultKubeConfig()).makeApiClient(CoreV1Api);
    return waitForContainer({
      readPod: async () => {
        try {
          return await core.readNamespacedPod({ namespace: ref.namespace, name: podName });
        } catch (e) {
          if ((e as { code?: number }).code === 404) return undefined;
          throw e;
        }
      },
      container,
      signal,
      onDown: (why) => log.info("workspace container down; waiting for it", { namespace: ref.namespace, pod_name: podName, why }),
    });
  };

  /** Why the workspace died under a command started at `since`, or is down, if it did. */
  const explainDisruption = async (since: Date, opened: boolean): Promise<string | undefined> => {
    const core = (opts.kubeConfig ?? defaultKubeConfig()).makeApiClient(CoreV1Api);
    // Kubelet can take seconds to record a kill; a failed open finds it settled.
    for (let attempt = 0; attempt < (opened ? DISRUPTION_POLLS : 3); attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 1_000));
      let pod: V1Pod | undefined;
      try {
        pod = await core.readNamespacedPod({ namespace: ref.namespace, name: podName });
      } catch (e) {
        if ((e as { code?: number }).code !== 404) {
          log.warn("disruption check: pod read failed", { pod_name: podName, error: String(e) });
          return undefined;
        }
      }
      const note = describeWorkspaceDisruption(pod, container, since) ?? (opened ? undefined : describeWorkspaceDown(pod, container));
      if (note) {
        log.info("workspace disrupted under a command", { namespace: ref.namespace, pod_name: podName, note });
        return note;
      }
    }
    return undefined;
  };

  const withDisruptionNote = async (err: K8sExecError, since: Date, opened: boolean): Promise<K8sExecError> => {
    const note = await explainDisruption(since, opened);
    return note ? new K8sExecError(`${err.message}. ${note}`, err.status, err.wsClose, { cause: err.cause }) : err;
  };

  const gatePrefix = (): string => {
    const gen = opts.generation?.();
    return gen === undefined ? "" : gateCheck(gen);
  };

  return {
    mode: "k8s-exec",

    execute(req: ExecRequest, signal?: AbortSignal): Promise<ExecResult> {
      const gen = opts.generation?.();
      const tag = gen === undefined ? `scooter-exec-${randomUUID()}` : gatedTag(gen, randomUUID());
      const stdin = req.stdin === undefined ? undefined : Readable.from([req.stdin]);
      return execRaw(wrapCommand(req, tag, opts.cgroupRoot, gen !== undefined), stdin, signal, tag, `sh -c ${commandLine(req)}`);
    },

    async download(path: string): Promise<string> {
      const gen = opts.generation?.();
      const res = await execRaw(gen === undefined ? ["cat", path] : ["sh", "-c", `${gateCheck(gen)}cat ${shellQuote(path)}`]);
      if (res.exitCode !== 0) throw new Error(`download ${path}: ${res.stderr}`);
      return res.stdout;
    },

    async upload(path: string, content: string): Promise<void> {
      const res = await execRaw(writeStdinCommand(path, "cat", gatePrefix()), Readable.from([content]));
      if (res.exitCode !== 0) throw new Error(`upload ${path}: ${res.stderr}`);
    },

    async uploadBinary(path: string, base64: string): Promise<void> {
      // Stream the base64 over stdin, since a single argv string is capped at MAX_ARG_STRLEN.
      const res = await execRaw(writeStdinCommand(path, "base64 -d", gatePrefix()), Readable.from([base64]));
      if (res.exitCode !== 0) throw new Error(`uploadBinary ${path}: ${res.stderr}`);
    },
  };
}

/** argv piping stdin through `filter` into `path`, creating missing parent directories. */
export function writeStdinCommand(path: string, filter = "cat", prefix = ""): string[] {
  const dir = posixDirname(path);
  return ["sh", "-c", `${prefix}mkdir -p ${shellQuote(dir)} && ${filter} > ${shellQuote(path)}`];
}

/** POSIX dirname for workspace-absolute paths. */
function posixDirname(p: string): string {
  const i = p.lastIndexOf("/");
  return i <= 0 ? (i === 0 ? "/" : ".") : p.slice(0, i);
}

/** Seconds the in-pod deadline outlasts agent-host's, which fires first. */
const POD_DEADLINE_GRACE_S = 10;
/** Seconds between `timeout`'s TERM and its KILL. */
const KILL_AFTER_S = 5;

/** The request as one shell line; argv form is quoted per token. */
function commandLine(req: ExecRequest): string {
  const inner = req.args.length === 0 ? req.command : [req.command, ...req.args].map(shellQuote).join(" ");
  const cd = req.cwd ? `cd ${shellQuote(req.cwd)} && ` : "";
  return `${cd}${inner}`;
}

/** argv running `req` under `timeout`, tagged with `tag`, flagging OOM kills. */
export function wrapCommand(req: ExecRequest, tag: string, cgroupRoot = CGROUP_ROOT, gated = false): string[] {
  const env = Object.entries(req.env ?? {}).map(([k, v]) => `${k}=${shellQuote(v)}`);
  const envPrefix = env.length ? `env ${env.join(" ")} ` : "";
  const secs = req.timeoutMs && req.timeoutMs > 0 ? Math.ceil(req.timeoutMs / 1000) + POD_DEADLINE_GRACE_S : 0;
  // `tag` is the inner shell's $0, so pkill -f finds it.
  const run = `sh -c ${shellQuote(gated ? GATE_SH + commandLine(req) + GATE_TAIL : commandLine(req))} ${tag}`;
  return [
    "sh",
    "-c",
    `${oomKillsFn(cgroupRoot)}; ${oomLimitFn(cgroupRoot)}; o=$(oomk); ` +
      // timeout leads its own process group and forwards TERM to it.
      `if command -v timeout >/dev/null 2>&1; then ${envPrefix}timeout -k ${KILL_AFTER_S} ${secs} ${run}; ` +
      `else ${envPrefix}${run}; fi; rc=$?; ` +
      // A kernel OOM kill otherwise reads as a bare "Killed".
      `[ "$(oomk)" -gt "\${o:-0}" ] 2>/dev/null && { ${OOM_NOTE_SH}; }; exit $rc`,
  ];
}

/** argv sending TERM to every process carrying `tag`. */
export function killCommand(tag: string): string[] {
  return ["pkill", "-TERM", "-f", tag];
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function defaultKubeConfig(): KubeConfig {
  const kc = new KubeConfig();
  if (existsSync("/var/run/secrets/kubernetes.io/serviceaccount/token")) {
    kc.loadFromCluster();
  } else {
    kc.loadFromDefault();
  }
  return kc;
}

// Re-export for symmetry with the fake.
export type { SandboxApiClient };
export { PassThrough };
