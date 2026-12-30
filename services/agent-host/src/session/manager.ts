/**
 * Session manager: owns conversation lifecycle in the agent-host.
 *
 * Per conversation it ties together a cold per-conversation Sandbox (the
 * provisioner), a goose ACP process behind the ACP<->AG-UI bridge (SessionBridge),
 * the durable event log and metadata (the store), and the AG-UI connections to
 * the browser.
 */

import type { SessionId, ThreadId, SandboxRef } from "../types.js";
import type { JobRecord } from "./jobManager.js";
import { newMessageId, type SessionBridge, type AguiEvent, type InterruptPolicy, type PromptImage, type PromptFile, type PromptInput, type MessageSender, type QueuedPrompt, type SavedPrompt, QueuedPromptRanElsewhereError } from "../bridge.js";
import { danglingRunInfo, orphanRuns, RUN_MARKER_TYPES } from "./danglingRun.js";
import { allowAllGuard, type OwnershipGuard } from "./ownershipGuard.js";
import { noopRegistry, type ConversationRecord, type ConversationRegistry } from "./conversationRegistry.js";
import { formatError, logger } from "../log.js";
import { isDbUnavailable } from "../db/pgPool.js";
import { DERIVED_SOURCES, humanTriggerFromLog, latestTrigger } from "../acp/remoteAgentRegistry.js";
import type { AccessFacts, ConversationKind, Visibility } from "./visibility.js";

const log = logger("manager");

/** The synthetic prompt sent to resume a run interrupted by an agent-host restart: a nudge to
 *  continue rather than the user's literal prompt, which would redo work. */
const RESUME_NUDGE =
  "[System: this conversation was interrupted by a restart while you were working. " +
  "Continue where you left off — do NOT restart the task, re-introduce yourself, or " +
  "repeat a message/comment you already posted. If you had already finished, a brief " +
  "status is fine.]";

/** The resume nudge, naming the commands a takeover stopped. */
const resumeNudge = (killed: string[]): string =>
  killed.length === 0
    ? RESUME_NUDGE
    : `${RESUME_NUDGE}\n[System: the previous host was stopped mid-command; these did not finish: ` +
      `${killed.map((k) => "`" + k + "`").join(", ")}. Re-run any you still need.]`;

/** Shown to the user and the agent when a revive had to build a new Sandbox. */
export const WORKSPACE_RESET_NOTE =
  "This conversation's workspace was deleted, most likely reclaimed after sitting idle, and " +
  "has been recreated from scratch. /workspace is empty and anything installed or built " +
  "earlier is gone; re-clone or rebuild what you need before relying on it.";

/** Shown to the user and the agent when a revive kept a pod behind its template. */
export const WORKSPACE_UPDATE_NOTE =
  "A platform update for this workspace is waiting and applies when the workspace next stops " +
  "(idle suspend or restart). restart_workspace applies it now but ends running processes, " +
  "dev servers and terminal sessions; restart only when nothing running would be lost.";

/** The synthetic prompt sent after an agent-initiated model switch, whose turn was cancelled to
 *  apply it. */
const MODEL_SWITCH_NUDGE =
  "[System: your model was switched at your request; the previous turn was ended to " +
  "apply it. Continue where you left off on the new model — do NOT restart the task, " +
  "re-introduce yourself, or repeat anything you already did or posted.]";

/** The title a conversation is created with, before the agent's <title> marker names it. */
export const PLACEHOLDER_TITLE = "New chat";

/** The last web-service traffic on a conversation's workspace. */
export interface WebActivity {
  at: number;
  /** The service's name, e.g. files or notebook; absent when unknown. */
  service?: string;
}

/** The stored fields the router or another replica may change behind this one. */
export interface RouterMeta extends AccessFacts {
  title: string;
  userTitled: boolean;
  starred: boolean;
}

/** Whether a title is still the create-time placeholder, i.e. the conversation is unnamed. */
export function isPlaceholderTitle(title: string | undefined): boolean {
  return placeholderPrefix(title) !== undefined;
}

/** The placeholder for an unnamed conversation whose name must start with `prefix`. */
export function prefixedPlaceholder(prefix: string): string {
  return `${prefix}: ${PLACEHOLDER_TITLE}`;
}

/** What an unnamed conversation's name keeps ("" or "<prefix>: "); undefined once it is named. */
export function placeholderPrefix(title: string | undefined): string | undefined {
  const t = title ?? "";
  if (t.trim() === "" || t === PLACEHOLDER_TITLE) return "";
  return t.endsWith(`: ${PLACEHOLDER_TITLE}`) ? t.slice(0, -PLACEHOLDER_TITLE.length) : undefined;
}

/** An event plus the rolling integrity checksum before it (`prevChecksum`) and through it
 *  (`checksum`). */
export interface ChecksummedEvent {
  event: AguiEvent;
  prevChecksum: string;
  checksum: string;
  /** 1-based position in the log; absent from stores that cannot say. */
  seq?: number;
}

/** Events after a resume cursor, plus the cursor's stored checksum. */
export interface EventsAfter {
  /** Checksum through `afterSeq`; undefined past the log's end. */
  anchor: string | undefined;
  events: ChecksummedEvent[];
  /** More than `limit` events follow, so `events` is partial. */
  more: boolean;
}

/** A provisioned Sandbox; `fresh` means it was newly made, so /workspace is empty;
 *  `updatePending` means its running pod was kept behind a changed template. */
export type ProvisionedRef = SandboxRef & { fresh?: boolean; updatePending?: boolean };

/** Provisions, suspends, resumes and destroys the per-conversation Sandbox. */
export interface WorkspaceProvisioner {
  /** Cold-create a Sandbox named by the short DNS-1123-safe `conversationId`; `threadId` is the
   *  full conversation id used for its CONVERSATION_URL (defaults to `conversationId`). */
  create(conversationId: string, threadId?: string): Promise<ProvisionedRef>;
  /** Set operatingMode Suspended: drop the pod, keep the PVCs and the Sandbox object. */
  suspend(ref: SandboxRef): Promise<void>;
  /** Set operatingMode Running: recreate the pod and re-mount the PVCs. */
  resume(ref: SandboxRef, threadId?: string): Promise<ProvisionedRef>;
  /** Delete the Sandbox and GC its per-conversation SA/RBAC. */
  /** `volumes` also deletes the workspace and overlay PVCs rather than leaving them to the reapers. */
  destroy(ref: SandboxRef, opts?: { volumes?: boolean }): Promise<void>;
  /** List the live per-conversation Sandboxes with whether each pod is currently running, so
   *  hydrate() tracks still-running pods; optional. */
  reconcile?(): Promise<Array<{ ref: SandboxRef; running: boolean }>>;
  /** One Sandbox by name, undefined when absent; optional. */
  readSandbox?(name: string): Promise<{ ref: SandboxRef; running: boolean } | undefined>;
  /** Changes a restart would pick up; undefined when none. */
  pendingRestart?(ref: SandboxRef): Promise<PendingRestart | undefined>;
  /** Cycles the pod onto the current template and size. */
  restart?(ref: SandboxRef, hooks?: { onRunning?: () => void }): Promise<WorkspaceRestartResult>;
  /** The ref create() will return, so a bridge can be built before it does. */
  refFor?(conversationId: string): SandboxRef;
}

export interface PendingRestart {
  /** Current and target image, when they differ. */
  image?: { from: string; to: string };
  /** Platform pod-template fields a restart would change. */
  template?: string[];
  /** Conversation env (CONVERSATION_URL etc.) is stale. */
  env?: boolean;
  /** The running pod lacks the recorded size. */
  size?: boolean;
}

export interface WorkspaceRestartResult {
  /** Image before and after the restart. */
  fromImage?: string;
  toImage?: string;
  /** False when the image reconcile failed. */
  imageCurrent: boolean;
  /** The restart applied a pending size. */
  sizeApplied: boolean;
  /** The new pod became Ready in time. */
  ready: boolean;
  /** Why the pod wasn't Ready, when it wasn't. */
  notReadyReason?: string;
}

/** A subagent needs its task; a session starts idle. */
export type SpawnChildArgs =
  | { kind?: undefined; prompt: string; title?: string; model?: string }
  | { kind: "session"; title?: string; model?: string; origin?: string };

/** Who chose a conversation's model. */
export type ModelSetBy = "user" | "agent";

/** Durable, restart-surviving metadata for one conversation. */
export interface ConversationMeta {
  id: SessionId;
  threadId: ThreadId;
  title: string;
  createdAt: number;
  lastActivityAt: number;
  /** Per-conversation model override (undefined = host default). */
  model?: string;
  modelSetBy?: ModelSetBy;
  /** Creating user (ingress identity); undefined = unowned/public. */
  owner?: string;
  /** The spawning conversation when this is a subagent, which shares its parent's workspace pod. */
  parentId?: SessionId;
  /** Written by the router's insert, never by saveMeta. */
  kind?: ConversationKind;
  /** Where a session was started from, e.g. "vscode"; router-written. */
  origin?: string;
  /** Delete everything once the last run ends; written at create, never by saveMeta. */
  oneshot?: boolean;
  /** The user renamed this conversation, so the agent's <title> marker no longer overwrites
   *  `title`. */
  userTitled?: boolean;
  /** The user starred this conversation, which exempts it from retention reaping but not from
   *  idle-suspend. */
  starred?: boolean;
  /** shared (default) or private (owner only). The Postgres store never writes it from saveMeta,
   *  only from setVisibility, so a stale full-row save cannot flip a private conversation back. */
  visibility?: Visibility;
  /** Accepted prompts not yet in the log, saved before acknowledging them. */
  pendingQueue?: SavedPrompt[];
  /** The Sandbox a top-level conversation runs in; absent on older records. */
  sandboxRef?: string;
}

/** An external resource a conversation is linked to (GitHub PR/issue, GitLab MR, Slack thread, Jira
 *  ticket), pushed by the webhooks service and shown in the UI's linked-resources panel. */
export interface ConversationLink {
  /** "github" | "gitlab" | "slack" | "jira" | … (drives the icon). */
  source: string;
  /** "pull_request" | "issue" | "merge_request" | "thread" | "ticket" | … */
  resourceType: string;
  /** A clickable URL to the resource, when known. */
  url?: string;
  /** A short human label (e.g. "example-org/example-app #203", "#eng-help thread"). */
  title?: string;
  /**
   * Structured target identifiers the agent-tools use to infer where to respond, populated
   * by push_link: slack `{ channel, threadTs }`, gitlab `{ projectId, mrIid }` for a merge
   * request or `{ projectId, iid }` for an issue, github `{ owner, repo, number }`, jira
   * `{ issueKey }`.
   */
  ref?: {
    channel?: string;
    threadTs?: string;
    projectId?: string;
    mrIid?: string;
    iid?: string;
    owner?: string;
    repo?: string;
    number?: number;
    issueKey?: string;
  };
  /** A PR/MR's open, draft, merged or closed, when the forge told us; drives the UI's git icon. */
  state?: string;
}

/** A link not stored because another conversation already owns its resource. */
export interface LinkClash {
  /** Undefined when the owner could not be read back. */
  ownerConversationId?: string;
}

/** Per-append options for ConversationStore.appendEvent. */
export interface AppendOptions {
  /** The run's start generation, presented instead of the cached one. */
  generation?: Promise<number | undefined>;
}

/** Durable conversation store: event-log replay plus the goose state pointer. */
export interface ConversationStore {
  appendEvent(id: SessionId, event: AguiEvent, opts?: AppendOptions): Promise<void>;
  /** Await every append enqueued so far for `id` to be durably written, since appendEvent is
   *  fire-and-forget; optional. */
  flush?(id: SessionId): Promise<void>;
  readEvents(id: SessionId): AsyncIterable<AguiEvent>;
  /** Like readEvents, but each item carries the rolling integrity checksum computed from the
   *  persisted log order; optional. */
  readEventsWithChecksum?(id: SessionId): AsyncIterable<ChecksummedEvent>;
  /** Atomically replace a conversation's entire event log with `events`, resetting the rolling
   *  checksum; optional and reconciliation-only. */
  replaceEvents?(id: SessionId, events: AguiEvent[]): Promise<void>;
  /** The events of the last `runs` runs, read without parsing the whole log; optional. */
  readEventsTail?(id: SessionId, runs: number): Promise<AguiEvent[]>;
  /** The last `limit` events by seq; optional. */
  readEventsTailByCount?(id: SessionId, limit: number): Promise<AguiEvent[]>;
  /** Only RUN_MARKER_TYPES events in seq order; optional. */
  readRunMarkers?(id: SessionId): Promise<AguiEvent[]>;
  readEventsBefore?(
    id: SessionId,
    beforeSeq: number,
    limit: number,
  ): Promise<{ events: AguiEvent[]; firstSeq: number; done: boolean }>;
  /** Up to `limit` events after `afterSeq`; optional. */
  readEventsAfter?(id: SessionId, afterSeq: number, limit: number): Promise<EventsAfter>;
  /** Subscribe to events as they are durably appended, each carrying its rolling checksum, and get
   *  back an unsubscribe fn; optional. */
  onAppend?(cb: (id: SessionId, event: ChecksummedEvent) => void): () => void;
  /** Subscribe to durable-append failures and get back an unsubscribe fn; optional. */
  onAppendError?(cb: (id: SessionId, error: unknown) => void): () => void;
  /** Path on the conversation-state PVC where goose session data lives. */
  gooseStatePath(id: SessionId): string;
  /** Persist conversation metadata so the list survives a restart; optional. */
  saveMeta?(meta: ConversationMeta): Promise<void>;
  /** The router-owned star and title as persisted; optional. */
  readRouterMeta?(id: SessionId): Promise<Partial<RouterMeta> | undefined>;
  /** Folder lifetimes in hours, 0 = forever, for filed `ids`. */
  readLifetimes?(ids: SessionId[]): Promise<Map<SessionId, number>>;
  /** Set the visibility of `rootId` and every descendant in one write; optional. */
  setVisibility?(rootId: SessionId, visibility: Visibility): Promise<void>;
  /** Make `rootId`'s tree private and sealed for good; only the Postgres store can. */
  seal?(rootId: SessionId, reason: string, at: number): Promise<void>;
  /** Mark a conversation one-shot; the router writes it in multi-replica. Optional. */
  setOneshot?(id: SessionId): Promise<void>;
  /** Read a conversation's owner and visibility fresh from the shared store, since another
   *  replica (or the router) may have changed them; undefined when the store cannot say. */
  readAccess?(id: SessionId): Promise<AccessFacts | undefined>;
  /** Raise a conversation's persisted lastActivityAt to `at` without lowering it, whether or not
   *  this replica holds the conversation; optional. */
  touchActivity?(id: SessionId, at: number, web?: { service?: string }): Promise<void>;
  /** The persisted lastActivityAt, which another replica's touch may have raised; optional. */
  readLastActivity?(id: SessionId): Promise<number | undefined>;
  /** Persisted last web-service traffic, from any replica; optional. */
  readWebActivity?(id: SessionId): Promise<WebActivity | undefined>;
  /** Reconstruct all persisted conversations; optional. */
  listConversations?(): Promise<ConversationMeta[]>;
  /** One persisted conversation by id; throws on failed read. */
  readMeta?(id: SessionId): Promise<ConversationMeta | undefined>;
  /** Top-level conversations recorded in Sandbox `name`. */
  listByWorkspaceRef?(name: string): Promise<ConversationMeta[]>;
  /** Top-level conversations with no recorded Sandbox. */
  listUnrecorded?(): Promise<ConversationMeta[]>;
  /** Permanently remove a conversation's persisted state so it does not reappear on the next
   *  hydrate(); optional. */
  removeConversation?(id: SessionId): Promise<void>;
  /** Record an external resource link for a conversation (deduped); optional. */
  addLink?(id: SessionId, link: ConversationLink): Promise<LinkClash | void>;
  /** The conversation's external resource links; optional. */
  listLinks?(id: SessionId): Promise<ConversationLink[]>;
  /** Append a background-job record so list_background survives a restart; optional. */
  saveJob?(id: SessionId, job: JobRecord): Promise<void>;
  /** The conversation's background-job records (newest first; [] if none). */
  listJobs?(id: SessionId): Promise<JobRecord[]>;
  /** Update a job record in place by jobId; optional. */
  updateJob?(id: SessionId, job: JobRecord): Promise<void>;
}

/**
 * A prompt arrived for a conversation that does not exist. The agent-host never
 * creates one implicitly: conversations are created by the conversation-router
 * (services/conversation-router/create.go), so a caller-chosen id can never become
 * a conversation id, an event-log key, or a k8s resource name.
 */
export class UnknownConversationError extends Error {
  constructor(readonly threadId: string) {
    super(`unknown conversation: ${threadId}`);
    this.name = "UnknownConversationError";
  }
}

/** Another pod hosts the conversation, so this pod must not run it. */
export class HostedElsewhereError extends Error {
  constructor(readonly conversationId: string) {
    super(`conversation ${conversationId} is hosted by another agent-host; send it again`);
    this.name = "HostedElsewhereError";
  }
}

/** The reaper is ending this subagent; it takes no prompts. */
export class SubagentFinishingError extends Error {
  constructor(readonly conversationId: string) {
    super(`subagent ${conversationId} has finished and takes no more messages`);
    this.name = "SubagentFinishingError";
  }
}

export type ConversationStatus = "running" | "suspended" | "ended";

export interface Conversation {
  readonly id: SessionId;
  readonly threadId: ThreadId;
  readonly sandbox: SandboxRef;
  readonly bridge?: SessionBridge;
  readonly status: ConversationStatus;
  readonly title: string;
  readonly createdAt: number;
  /** ms epoch of the last prompt or agent event; drives idle-suspend. */
  readonly lastActivityAt: number;
  /** Model this conversation runs on (undefined = the host default). */
  readonly model?: string;
  readonly modelSetBy?: ModelSetBy;
  /** The user who created it (the ingress identity); undefined = unowned/public, and a view filter
   *  rather than an access boundary. */
  readonly owner?: string;
  /** The spawning conversation when this is a subagent; children are found by scanning for
   *  `parentId === id`. */
  readonly parentId?: SessionId;
  /** "session": a person drives it; it never reports back. */
  readonly kind?: ConversationKind;
  /** Where a session was started from, e.g. "vscode" or "web". */
  readonly origin?: string;
  /** Deleted, with its workspace and volumes, once its last run ends. */
  readonly oneshot?: boolean;
  /** The title is user-set and locked against the agent's <title> marker. */
  readonly userTitled?: boolean;
  /** The user starred it. */
  readonly starred?: boolean;
  /** shared (default) or private; a subagent always has its root's. */
  readonly visibility?: Visibility;
  /** Prompts accepted but not yet in the bridge's queue. */
  readonly acceptedPrompts?: number;
  /** The reaper is ending it; it takes no new prompts. */
  readonly finishing?: boolean;
}

export interface SessionManager {
  /** Start a brand-new conversation (cold Sandbox + goose + PVCs) on `model`, owned by `owner`. */
  start(
    threadId: ThreadId,
    model?: string,
    owner?: string,
    opts?: { visibility?: Visibility; oneshot?: boolean },
  ): Promise<Conversation>;
  /** Subscribe to one-shot conversations whose run ended with nothing queued, no busy child and
   *  no star; returns an unsubscribe. */
  onCleanupDue(cb: (id: SessionId) => void): () => void;
  /** Spawn a subagent: a new conversation with its own bridge that shares the parent's workspace pod,
   *  inherits its owner and carries `parentId`; throws if the parent is unknown. */
  spawnChild(parentId: SessionId, childThreadId: ThreadId, args: SpawnChildArgs): Promise<Conversation>;
  /** Subscribe to subagent completions, fired as (subagentId, parentId) when a subagent's run
   *  finishes or errors (an interrupt pause does not count); returns an unsubscribe. */
  onSubagentComplete(cb: (subagentId: SessionId, parentId: SessionId) => void): () => void;
  /** Synchronously notified of each queued message; returns an unsubscribe. */
  onMessage(cb: (id: SessionId, source: string | undefined) => void): () => void;
  /** Revive a suspended conversation already known to this pod: resume the workspace and rebuild the
   *  bridge. */
  revive(id: SessionId): Promise<Conversation>;
  /** Revive a conversation this pod was just assigned, which may be unknown to it; idempotent, and
   *  a push whose `expectedGen` is stale is a no-op. */
  reviveFromMirror(id: SessionId, expectedGen: number): Promise<void>;
  /** Settle a conversation's dangling last run on this pod by terminating it (persisted cancel
   *  intent) or resume-nudging it; owner-fenced by callers, one reconciliation in flight per
   *  conversation. */
  reconcileDanglingRun(id: SessionId, expectedGen?: number): Promise<void>;
  /** Whether the row confirms another pod hosts `id`. */
  hostedElsewhere(id: SessionId): Promise<boolean>;
  /** The generation this pod took the workspace over at, if any. */
  workspaceGeneration(id: SessionId): number | undefined;
  /** Cancel and drop this pod's bridge for a conversation it lost. */
  relinquish(id: SessionId): Promise<void>;
  /** After a regain, adopts the stored pendingQueue and replays it. */
  resyncQueue(id: SessionId): Promise<void>;
  /** A write was fenced: cancel and drop this pod's bridge, whatever the cache says. */
  stopFencedRun(id: SessionId): Promise<void>;
  /** Make a conversation's history readable on this pod without starting its workspace or bridge;
   *  returns false when the conversation is genuinely unknown. */
  ensureReadable(id: SessionId): Promise<boolean>;
  /** Re-read a bridgeless entry's Sandbox ref and status from the cluster, since a hydrated entry
   *  freezes what reconcile saw at hydrate time (often a placeholder for a Sandbox mid-create);
   *  throttled per conversation, and a no-op while a live bridge owns the ref. */
  refreshWorkspace?(id: SessionId): Promise<void>;
  /** Forward a user prompt into the conversation's goose session; a differing `model` rebuilds the
   *  session on the new model, and `priority` lets an @mention interrupt a running turn. */
  prompt(
    id: SessionId,
    text: string,
    model?: string,
    priority?: number,
    interrupt?: InterruptPolicy,
    images?: PromptImage[],
    files?: PromptFile[],
    source?: string,
    notificationIds?: number[],
  ): Promise<void>;
  /** Find-or-start the conversation for an AG-UI thread and prompt it, where `model` picks the
   *  conversation's model on the first prompt and switches it on a later one, `owner` stamps a
   *  conversation newly started here, and `images`/`files` are attachments the bridge resolves
   *  or writes to /workspace/uploads. */
  promptByThread(threadId: ThreadId, text: string, model?: string, priority?: number, owner?: string, images?: PromptImage[], files?: PromptFile[], source?: string, provider?: string, sender?: MessageSender): Promise<void>;
  /** promptByThread, but resolved once the prompt is queued rather than when its run ends, for a
   *  caller that only hands a message over (POST /messages): a caller that timed out waiting for
   *  the run would resend a message the agent already has; `source` tags it as a system event.
   *  A `priority` (PRIORITY_INTERRUPT) preempts the running turn at its next tool-call boundary.
   *  Finding or reviving still throws. */
  enqueueByThread(threadId: ThreadId, text: string, source?: string, priority?: number): Promise<void>;
  /** Switch a running conversation's model mid-turn for the switch_model tool, cancelling the
   *  in-flight run, rebuilding goose on the new model and re-nudging it to continue; a no-op if
   *  `model` is current, throws on an unknown conversation, and returns whether a switch happened. */
  switchModelNow(id: SessionId, model: string): Promise<boolean>;
  /** Switch models without a prompt, deferring a busy bridge's rebuild. */
  setModel(id: SessionId, model: string, provider?: string): Promise<{ deferred: boolean }>;
  /** Pending restart changes for this conversation's workspace. */
  pendingRestart?(id: SessionId): Promise<PendingRestart | undefined>;
  /** Restarts the workspace (the root's, for a subagent). */
  restartWorkspace?(id: SessionId): Promise<WorkspaceRestartResult>;
  /** Stops the workspace; mid-run, suspends once the run ends. */
  stopWorkspace?(id: SessionId): Promise<{ deferred: boolean; pending?: PendingRestart }>;
  /** A workspace call resumed the pod; cancel deferred stops. */
  noteWorkspaceResumed?(id: SessionId): void;
  suspend(id: SessionId): Promise<void>;
  /** Closes an idle subagent to prompts; false while it's busy. */
  beginFinishing(id: SessionId): boolean;
  /** Delete a conversation and its subtree; `volumes` also deletes its PVCs now. */
  end(id: SessionId, opts?: { volumes?: boolean }): Promise<void>;

  get(id: SessionId): Conversation | undefined;
  /** Whether end() tore this conversation down on this pod, so nothing may provision for it again. */
  isEnded?(id: SessionId): boolean;
  /** A top-level conversation by the broker's workspace key; undefined if ambiguous. */
  getByWorkspaceKey(key: string): Promise<Conversation | undefined>;
  /** Mark a conversation active now so the idle sweep does not suspend it, for non-agent activity
   *  such as web-service proxy traffic. Recorded in the shared store too, because a long-lived
   *  proxied WebSocket stays on the replica it connected through while the owner (the one that
   *  sweeps) may have moved. */
  touchById(id: SessionId, service?: string): void;
  /** Latest web-service traffic on this workspace, from any replica. */
  webActivity?(id: SessionId): Promise<WebActivity | undefined>;
  /** Show a system note, also prepended to the next prompt. */
  addNote?(id: SessionId, source: string, text: string): void;
  /** All conversations, newest first. */
  list(): Conversation[];
  /** Set the title from the agent's <title> marker and return the persist promise; a no-op once the
   *  conversation is named, which `force` (a deliberate rename through set_conversation_title)
   *  overrides, as does `rename` (a later marker) while the agent's own name stands. A user
   *  rename locks the title against all three. */
  setTitle(id: SessionId, title: string, opts?: { force?: boolean; rename?: boolean }): Promise<void>;
  /** Pull the router-owned star and title into memory; throws on a failed read. */
  refreshRouterMeta(id: SessionId): Promise<void>;
  /** Set a top-level conversation's visibility and every descendant's (they share its pod);
   *  throws for a subagent, or for private on an unowned conversation. */
  setVisibility(id: SessionId, visibility: Visibility): Promise<void>;
  /** Load persisted conversations into the in-memory list after a restart; persisted-but-not-live
   *  ones come back as "suspended". */
  hydrate(): Promise<void>;
  /**
   * Revive each conversation whose last run was interrupted by a restart and send it a
   * continue nudge, with bounded concurrency; returns the ids resumed.
   */
  resumeInterrupted(opts?: { concurrency?: number; retryBaseMs?: number }): Promise<SessionId[]>;
  /**
   * Suspend conversations idle longer than idleMs; returns the ids suspended.
   */
  sweepIdle(idleMs: number, now?: number): Promise<SessionId[]>;

  /** End idle top-level conversations past their folder's or default lifetime. */
  sweepRetention(maxAgeMs: number, now?: number): Promise<SessionId[]>;
}

/** Builds the ACP<->AG-UI bridge for a conversation (spawns goose in prod). */
export type BridgeFactory = (args: {
  conversationId: SessionId;
  sandbox: SandboxRef;
  /** Per-conversation model override (undefined = host default). */
  model?: string;
  /** The explicitly picked provider, for the per-run resolver. */
  pickedProvider?: string;
  /** The conversation owner, passed to the bridge's per-run ACP provider resolver so an
   *  owner-bound provider (the BYO remote agent) can route this conversation to that user's
   *  agent; undefined for an unowned/anonymous conversation. */
  owner?: string;
  /** Settles once the Sandbox is provisioned; start() awaits it. */
  workspaceReady?: () => Promise<void>;
  /** Settles once no restart, stop or suspend holds the workspace. */
  runGate?: () => Promise<void>;
  /** Takes the workspace over once a run's messages persist. */
  workspaceGate?: () => Promise<void>;
}) => SessionBridge | undefined;

export interface SessionManagerDeps {
  provisioner: WorkspaceProvisioner;
  store: ConversationStore;
  /** Multi-replica fencing guard consulted before this pod appends to a conversation's log; omitted
   *  = allowAllGuard. */
  ownershipGuard?: OwnershipGuard;
  /** Multi-replica assignment table (the conversations row) that publishes placement hints and
   *  phase and answers which pod hosts a conversation; omitted = noopRegistry. */
  conversationRegistry?: ConversationRegistry;
  /** This pod's name (POD_NAME); when set with a registry that can list(), hydrate() adopts every
   *  conversation assigned to this pod. */
  selfPod?: string;
  /** How to build a bridge per conversation; omitted in lifecycle-only unit tests. */
  bridgeFactory?: BridgeFactory;
  /** Called with a live bridge after revive() rebuilds it, so the host can re-raise approval
   *  interrupts still pending in the broker; fire-and-forget. */
  onRevived?: (id: SessionId) => void;
  /** Whether the conversation has a running background job; sweepIdle consults it and fails open on
   *  a throw. */
  hasRunningBackgroundJob?: (id: SessionId) => Promise<boolean>;
  /** Called after a stop or restart so exec clients reconnect. */
  onWorkspaceCycled?: (ref: SandboxRef) => void;
  /** Wait before resuming another pod's run; default 0. */
  handoffGraceMs?: number;
  /** Raises the workspace mark to `gen`; returns the older commands it killed. */
  workspaceTakeover?: (id: SessionId, workspace: SandboxRef, gen: number) => Promise<string[]>;
}

interface Entry {
  id: SessionId;
  threadId: ThreadId;
  sandbox: SandboxRef;
  bridge?: SessionBridge;
  status: ConversationStatus;
  title: string;
  createdAt: number;
  lastActivityAt: number;
  model?: string;
  modelSetBy?: ModelSetBy;
  /** The explicitly picked provider, persisted so a resume keeps the swap. */
  pickedProvider?: string;
  owner?: string;
  parentId?: SessionId;
  kind?: ConversationKind;
  origin?: string;
  oneshot?: boolean;
  userTitled?: boolean;
  starred?: boolean;
  visibility?: Visibility;
  /** Accepted prompts whose message is not yet in the log (see ConversationMeta). */
  pendingQueue?: SavedPrompt[];
  /** Last web-service traffic seen by this replica (in memory). */
  lastWeb?: WebActivity;
  /** Suspend the workspace when this run ends (in memory). */
  stopAfterRun?: boolean;
  /** The live bridge runs an older model (in memory). */
  modelStale?: boolean;
  /** The model the next revive launches with, if not `model` (in memory). */
  launchModel?: string;
  /** No recorded Sandbox, so a fresh one is no reset. */
  neverProvisioned?: boolean;
  /** The title the agent last set (in memory), which a later marker may replace. */
  agentTitle?: string;
  /** Prompts in prompt()'s awaits, not yet queued (in memory). */
  accepted?: number;
  /** The reaper is ending it (in memory). */
  finishing?: boolean;
}

/** A restart, stop or suspend holding a root's Sandbox. */
interface WorkspaceHold {
  kind: "restart" | "stop" | "suspend";
  /** The conversation whose runs may continue; none for a suspend. */
  by?: SessionId;
  released: Promise<void>;
}

const HOLD_VERBS: Record<WorkspaceHold["kind"], string> = { restart: "restarted", stop: "stopped", suspend: "suspended" };

// Runs searched for a trigger before reading the whole log.
const TRIGGER_TAIL_RUNS = 4;

/** Drain an async iterable of events into an array. */
async function collectEvents(it: AsyncIterable<AguiEvent>): Promise<AguiEvent[]> {
  const out: AguiEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

/** Matches every shortId output: an int32 in base 36. */
const LEGACY_KEY = /^[0-9a-z]{1,6}$/;

/** Older workspaces' 32-bit name hash; it collides, so retired. */
export function shortId(threadId: string): string {
  let h = 0;
  for (let i = 0; i < threadId.length; i++) h = (h * 31 + threadId.charCodeAt(i)) | 0;
  return Math.abs(h).toString(36);
}

/** An id short and safe enough for every derived k8s name. */
const WORKSPACE_ID = /^[a-z0-9]([a-z0-9-]{0,48}[a-z0-9])?$/;

/** The Sandbox a new top-level conversation runs in. */
export function workspaceNameFor(id: string): string {
  if (!WORKSPACE_ID.test(id)) throw new Error(`conversation id ${JSON.stringify(id)} cannot name a workspace`);
  return `conv-${id}`;
}

/** The broker's conversation key, from the Sandbox name. */
export function workspaceKey(workspaceName: string): string {
  return workspaceName.replace(/^conv-/, "");
}

/** Recorded Sandbox, else conv-<id> if on cluster, else legacy. */
export function rootWorkspaceName(
  m: { threadId: ThreadId; sandboxRef?: string },
  onCluster?: (name: string) => boolean,
): string {
  if (m.sandboxRef) return m.sandboxRef;
  const full = `conv-${m.threadId}`;
  // Unrecorded means pre-rename; its workspace PVC keeps the legacy name.
  if (onCluster?.(full) && WORKSPACE_ID.test(m.threadId)) return full;
  return `conv-${shortId(m.threadId)}`;
}

export function createSessionManager(deps: SessionManagerDeps): SessionManager {
  const { provisioner, store, bridgeFactory } = deps;
  const ownershipGuard = deps.ownershipGuard ?? allowAllGuard;
  const conversationRegistry = deps.conversationRegistry ?? noopRegistry;
  const entries = new Map<SessionId, Entry>();

  // Fired when a subagent's bridge emits a terminal RUN_FINISHED/RUN_ERROR.
  const messageSubs = new Set<(id: SessionId, source: string | undefined) => void>();
  const emitMessage = (id: SessionId, source: string | undefined): void => {
    for (const cb of messageSubs) {
      try { cb(id, source); } catch (err) {
        log.errorWith("onMessage listener threw", err, { conversation_id: id });
      }
    }
  };
  const subagentCompleteSubs = new Set<(subagentId: SessionId, parentId: SessionId) => void>();
  const emitSubagentComplete = (subagentId: SessionId, parentId: SessionId): void => {
    for (const cb of subagentCompleteSubs) {
      try { cb(subagentId, parentId); } catch (err) {
        // eslint-disable-next-line no-console
        log.errorWith("onSubagentComplete listener threw", err, { subagent_id: subagentId });
      }
    }
  };

  const toConversation = (e: Entry): Conversation => ({
    id: e.id,
    threadId: e.threadId,
    sandbox: e.sandbox,
    bridge: e.bridge,
    status: e.status,
    title: e.title,
    createdAt: e.createdAt,
    lastActivityAt: e.lastActivityAt,
    model: e.model,
    modelSetBy: e.modelSetBy,
    owner: e.owner,
    parentId: e.parentId,
    kind: e.kind,
    origin: e.origin,
    oneshot: e.oneshot,
    userTitled: e.userTitled,
    starred: e.starred,
    visibility: e.visibility,
    acceptedPrompts: e.accepted,
    finishing: e.finishing,
  });

  // Mark the conversation active now; fire-and-forget because it runs on the prompt path and proxy
  // traffic.
  const touch = (e: Entry) => {
    e.lastActivityAt = nowMs();
    void saveMeta(e);
  };

  /** The Sandbox name a conversation runs in: its root ancestor's, since subagents share it. */
  type Lineage = { threadId: ThreadId; parentId?: SessionId; sandboxRef?: string; sandbox?: SandboxRef };
  const workspaceNameOf = (
    m: Lineage,
    lookup: (id: SessionId) => Lineage | undefined,
    onCluster?: (name: string) => boolean,
  ): string => {
    let cur = m;
    for (let depth = 0; cur.parentId && depth < 32; depth++) {
      const up = entries.get(cur.parentId) ?? lookup(cur.parentId);
      // Broken chain: revive() refuses, so the name is never provisioned.
      if (!up) break;
      cur = up;
    }
    return cur.sandbox?.name ?? rootWorkspaceName(cur, onCluster);
  };

  // Build an in-memory Entry from a persisted meta, with no bridge; `onCluster` is the reconcile
  // result for its Sandbox.
  const hydrateEntry = (
    m: ConversationMeta,
    onCluster: { ref: SandboxRef; running: boolean } | undefined,
    name: string,
  ): Entry => {
    const entry: Entry = {
      id: m.id,
      threadId: m.threadId,
      // Keep the real ref for any Sandbox that exists on the cluster so revive() resumes it; the
      // empty-namespace placeholder tells revive() to create from scratch.
      sandbox: onCluster ? onCluster.ref : { name, namespace: "" },
      bridge: undefined,
      status: onCluster?.running ? "running" : "suspended",
      title: m.title,
      createdAt: m.createdAt,
      lastActivityAt: m.lastActivityAt,
      model: m.model,
      modelSetBy: m.modelSetBy,
      owner: m.owner,
      parentId: m.parentId,
      kind: m.kind,
      origin: m.origin,
      oneshot: m.oneshot,
      userTitled: m.userTitled,
      starred: m.starred,
      pendingQueue: m.pendingQueue,
      visibility: m.visibility,
      ...(m.parentId || m.sandboxRef || onCluster ? {} : { neverProvisioned: true }),
    };
    entries.set(m.id, entry);
    return entry;
  };

  type OnCluster = { ref: SandboxRef; running: boolean };

  // One-row meta reads, else one full list as fallback.
  const metaReader = async (): Promise<(id: SessionId) => Promise<ConversationMeta | undefined>> => {
    if (store.readMeta) return (id) => store.readMeta!(id);
    const byId = new Map(((await store.listConversations?.()) ?? []).map((x) => [x.id, x]));
    return async (id) => byId.get(id);
  };

  // One-CR reads, else one full list; undefined if unreadable.
  const workspaceReader = async (): Promise<((name: string) => Promise<OnCluster | undefined>) | undefined> => {
    if (provisioner.readSandbox) return (name) => provisioner.readSandbox!(name);
    try {
      const all = (await provisioner.reconcile?.()) ?? [];
      return async (name) => all.find((x) => x.ref.name === name);
    } catch {
      return undefined;
    }
  };

  // Rows that may run in Sandbox `name`; caller filters further.
  const workspaceCandidates = async (name: string, key: string): Promise<ConversationMeta[]> => {
    if (!store.readMeta || !store.listByWorkspaceRef || !store.listUnrecorded) {
      return (await store.listConversations?.()) ?? [];
    }
    const [recorded, byId, legacy] = await Promise.all([
      store.listByWorkspaceRef(name),
      store.readMeta(key as SessionId),
      // Only shortId-shaped keys can name a legacy Sandbox.
      LEGACY_KEY.test(key) ? store.listUnrecorded() : [],
    ]);
    const byIdKey = new Map([...recorded, ...(byId ? [byId] : []), ...legacy].map((x) => [x.id, x]));
    return [...byIdKey.values()];
  };

  // On-demand hydration of one thread from the store or the registry; returns undefined when
  // neither has it or the store read fails.
  const hydrateByThread = async (threadId: ThreadId): Promise<Entry | undefined> => {
    let read: (id: SessionId) => Promise<ConversationMeta | undefined>;
    let m: ConversationMeta | undefined;
    try {
      read = await metaReader();
      m = await read(threadId as SessionId);
    } catch (err) {
      // eslint-disable-next-line no-console
      log.errorWith("hydrateByThread store lookup failed; may create a duplicate", err, {
        conversation_id: threadId,
      });
      return undefined;
    }
    if (m && m.threadId !== threadId) m = undefined;
    const fromStore = m !== undefined;
    let unrecorded: ConversationRecord | undefined;
    if (!m) {
      // The registry is authoritative for existence, so adopt from it when the store missed it
      // (a row inserted after the store was read).
      const c = await conversationRegistry.get(threadId).catch(() => undefined);
      if (!c) return undefined;
      m = {
        id: c.id,
        threadId: c.id,
        title: "",
        createdAt: nowMs(),
        lastActivityAt: nowMs(),
        model: c.spec.model,
        owner: c.spec.owner,
        parentId: c.spec.parentId,
        kind: c.spec.kind,
        origin: c.spec.origin,
        oneshot: c.spec.oneshot,
        visibility: c.spec.visibility,
        ...(c.spec.sandboxRef ? { sandboxRef: c.spec.sandboxRef } : {}),
      };
      if (!c.spec.sandboxRef) unrecorded = c;
    }
    if (entries.has(m.id)) return entries.get(m.id);
    // Never re-adopt a conversation end() destroyed.
    if (endedIds.has(m.id)) return undefined;
    // Walk the parent chain per row, bounded like workspaceNameOf.
    const chain = new Map<SessionId, Lineage>();
    let root: Lineage = m;
    try {
      for (let depth = 0; root.parentId && depth < 32; depth++) {
        const up: Lineage | undefined = entries.get(root.parentId) ?? (await read(root.parentId));
        if (!up) break;
        chain.set(root.parentId, up);
        root = up;
      }
    } catch (err) {
      log.errorWith("hydrateByThread parent lookup failed", err, { conversation_id: threadId });
      return undefined;
    }
    // Read only this conversation's Sandbox so a still-running pod is tracked; on failure revive()
    // recreates from the placeholder.
    const readSb = await workspaceReader();
    // rootWorkspaceName only probes an unrecorded root's full name.
    const full = !root.sandbox && !root.sandboxRef && WORKSPACE_ID.test(root.threadId) ? `conv-${root.threadId}` : undefined;
    let fullFound: OnCluster | undefined;
    let has: ((n: string) => boolean) | undefined;
    try {
      if (readSb) {
        fullFound = full ? await readSb(full) : undefined;
        has = (n) => n === full && fullFound !== undefined;
      }
    } catch {
      /* keep the legacy name */
    }
    const name = workspaceNameOf(m, (pid) => chain.get(pid), has);
    let onCluster: OnCluster | undefined;
    try {
      onCluster = name === full && fullFound ? fullFound : await readSb?.(name);
    } catch {
      /* treat as suspended */
    }
    // Publish the workspace ref early so the router can route by it.
    if (unrecorded) {
      void conversationRegistry.register(unrecorded.id, {
        model: unrecorded.spec.model,
        owner: unrecorded.spec.owner,
        parentId: unrecorded.spec.parentId,
        sandboxRef: name,
        creatorPod: deps.selfPod, // placement hint for the controller
      });
    }
    // Re-check after the awaits: concurrent first requests for one conversation (the prompt, its
    // history read, the event stream) all pass the check above, and a later one would otherwise
    // replace the entry an earlier one already revived. That orphans the live bridge: the run
    // keeps going, but a Stop then finds a bridgeless "suspended" entry and does nothing.
    const existing = entries.get(m.id);
    if (existing) return existing;
    if (endedIds.has(m.id)) return undefined;
    const hydrated = hydrateEntry(m, onCluster, name);
    // Settle any stranded run on every adoption path; owner-fenced, fire-and-forget, deduped by the
    // in-flight guard.
    if (hydrated && ownershipGuard.canWrite(hydrated.id)) {
      void api.reconcileDanglingRun(hydrated.id);
      // Persist CR-synthesized metadata so the conversation list sees a conversation adopted but
      // never prompted.
      if (!fromStore) void saveMeta(hydrated);
    }
    return hydrated;
  };

  // Ids end() has torn down; a late write for one must never land, since it would resurrect the
  // conversation with a pod the delete was meant to reclaim.
  const endedIds = new Set<SessionId>();
  const ENDED_TOMBSTONES = 4096;
  const tombstone = (id: SessionId) => {
    // Bounded FIFO: Set preserves insertion order, so the first key is the oldest.
    if (endedIds.size >= ENDED_TOMBSTONES) {
      const oldest = endedIds.values().next();
      if (!oldest.done) endedIds.delete(oldest.value);
    }
    endedIds.add(id);
  };

  // Settlement needs only run markers; other stores filter the log.
  const runMarkers = async (id: SessionId): Promise<AguiEvent[]> => {
    if (store.readRunMarkers) return store.readRunMarkers(id);
    const markers = new Set(RUN_MARKER_TYPES);
    return (await collectEvents(store.readEvents(id))).filter((e) => markers.has(e.type as string));
  };

  // A subagent tree shares its root's trigger; a missing ancestor fails closed.
  const inheritedHumanTrigger = async (e: Entry): Promise<boolean> => {
    let root = e;
    for (let d = 0; root.parentId && d < 32; d++) {
      const up = entries.get(root.parentId);
      if (!up) return false;
      root = up;
    }
    if (root.parentId) return false;
    // The trigger is nearly always recent; full log as fallback.
    const tail = await store.readEventsTail?.(root.id, TRIGGER_TAIL_RUNS);
    const fromTail = tail && latestTrigger(tail);
    if (fromTail !== undefined) return fromTail;
    return humanTriggerFromLog(await collectEvents(store.readEvents(root.id)));
  };

  // Each conversation's last meta write, so writes land in call order.
  const metaWrites = new Map<SessionId, Promise<unknown>>();
  // Returns the persist promise so callers that need durability can await it.
  const saveMeta = (e: Entry): Promise<void> => {
    if (endedIds.has(e.id) || !store.saveMeta) return Promise.resolve();
    // Snapshot now: a later write must not persist an earlier state.
    const meta: ConversationMeta = {
      id: e.id,
      threadId: e.threadId,
      title: e.title,
      createdAt: e.createdAt,
      lastActivityAt: e.lastActivityAt,
      model: e.model,
      modelSetBy: e.modelSetBy,
      owner: e.owner,
      parentId: e.parentId,
      kind: e.kind,
      origin: e.origin,
      oneshot: e.oneshot,
      userTitled: e.userTitled,
      starred: e.starred,
      visibility: e.visibility,
      pendingQueue: e.pendingQueue,
      ...(e.parentId ? {} : { sandboxRef: e.sandbox.name }),
    };
    const prev = metaWrites.get(e.id);
    const write = prev
      ? prev.then(() => (endedIds.has(e.id) ? undefined : store.saveMeta!(meta)))
      : store.saveMeta(meta);
    const tail = write.catch(() => {});
    metaWrites.set(e.id, tail);
    void tail.then(() => {
      if (metaWrites.get(e.id) === tail) metaWrites.delete(e.id);
    });
    return write;
  };

  // The router and other replicas write these without telling this one.
  const refreshRouterMeta = async (e: Entry): Promise<void> => {
    const m = await store.readRouterMeta?.(e.id);
    if (!m) return;
    // An absent or undefined key leaves the entry's value unchanged.
    if (m.owner !== undefined) e.owner = m.owner;
    if (m.visibility !== undefined) e.visibility = m.visibility;
    if (m.starred !== undefined) e.starred = m.starred;
    if (m.userTitled !== undefined) e.userTitled = m.userTitled;
    if (e.userTitled && m.title !== undefined) e.title = m.title;
  };

  // Wired bridges per conversation; detached ones may still be running.
  const wired = new Map<SessionId, Set<SessionBridge>>();
  // Bridges being killed; their remaining events are dropped.
  const doomed = new WeakSet<SessionBridge>();
  /** Dangling-run reconciliations in flight, so racing callers settle each conversation once. */
  const danglingReconciles = new Set<SessionId>();
  // Kept after a loss, so a stale run still presents its old generation.
  const takenGen = new Map<SessionId, number>();

  /** Close a suspended conversation's dangling run instead of re-driving it. */
  const closeIfSuspended = async (
    id: SessionId,
    run: { runId: string; threadId: string },
  ): Promise<boolean> => {
    const rec = await conversationRegistry.get(id).catch(() => undefined);
    if (rec?.phase !== "Suspended") return false;
    // Resuming would revive it, and its Sandbox, behind the suspend.
    log.info("dangling run on a suspended conversation — closing, not resuming", {
      conversation_id: id,
      run_id: run.runId,
    });
    await store.appendEvent(id, {
      type: "RUN_FINISHED",
      threadId: run.threadId as never,
      runId: run.runId as never,
      cancelled: true,
      ts: Date.now(),
    });
    return true;
  };
  // refreshWorkspace throttle: conversation -> last cluster read.
  const REFRESH_WORKSPACE_MS = 5_000;
  const lastWorkspaceRefresh = new Map<SessionId, number>();
  // Conversations a failed append already re-queued; cleared by the next durable run terminal.
  const appendRequeued = new Set<SessionId>();
  // Cancel and drop every bridge this pod has for `id`; `requeue` recovers run `runId`.
  const stopLocalRun = async (id: SessionId, why: string, opts?: { requeue?: boolean; runId?: string }): Promise<void> => {
    // An in-flight revive would rebuild the bridge after teardown.
    await reviving.get(id)?.catch(() => {});
    const entry = entries.get(id);
    const bridges = new Set(wired.get(id));
    wired.delete(id);
    if (entry?.bridge) {
      bridges.add(entry.bridge);
      // Detach first so no prompt reaches the dying bridge.
      entry.bridge = undefined;
      entry.status = "suspended";
    }
    if (bridges.size === 0) return;
    const qs = [...bridges].map((b) => b.queueState?.());
    log.warn(`${why} — stopping this pod's run`, {
      conversation_id: id,
      bridges: bridges.size,
      running: qs.some((q) => q?.running),
      queued: qs.reduce((n, q) => n + (q?.queued ?? 0), 0),
    });
    // Before cancel(), which ends the run and releases its in-flight prompt unsent.
    const held = opts?.requeue ? [...bridges].flatMap((b) => b.drainQueue?.() ?? []) : [];
    // Decided now: a revive during the awaits below may log a saved item, which its replay already ran.
    const saved = new Set((entry?.pendingQueue ?? []).map((p) => p.id));
    const resend = held.filter((p) => !saved.has(p.id));
    for (const bridge of bridges) {
      doomed.add(bridge);
      // cancel() kills workspace execs; stop() alone leaves them running.
      await bridge.cancel().catch((err: unknown) =>
        log.warn("cancel of a fenced run failed", { conversation_id: id, error: formatError(err) }),
      );
      await bridge.stop().catch((err: unknown) =>
        log.warn("bridge stop of a fenced run failed", { conversation_id: id, error: formatError(err) }),
      );
    }
    if (opts?.requeue) await recoverStoppedRun(id, held, resend, opts.runId);
  };
  /**
   * Settle run `runId`, which a failed append stopped: close it and re-run its prompts once (#1581).
   * Saved prompts go through revive's replay; `resend` holds the ones the log already has.
   */
  const recoverStoppedRun = async (id: SessionId, held: SavedPrompt[], resend: SavedPrompt[], runId?: string): Promise<void> => {
    // The new owner's dangling-run reconcile resumes the open run.
    if (await hostedElsewhere(id)) {
      log.warn("a failed append stopped a run another pod now hosts; leaving it to that pod", {
        conversation_id: id,
        prompts: held.length,
      });
      return;
    }
    // Clears run_started_at. Only this run: a prompt during the awaits may have started another.
    const open = runId === undefined ? undefined : orphanRuns(await runMarkers(id)).find((o) => o.runId === runId);
    if (open) {
      await store
        .appendEvent(id, { type: "RUN_FINISHED", threadId: open.threadId as never, runId: open.runId as never, interrupted: true, ts: Date.now() })
        .catch((err: unknown) => log.warn("closing a run a failed append stopped failed", { conversation_id: id, error: formatError(err) }));
    }
    const entry = entries.get(id);
    // A prompt accepted into the detached bridge is saved but queued nowhere.
    if (!entry || (held.length === 0 && !entry.pendingQueue?.length)) return;
    if (appendRequeued.has(id)) {
      // The next revive replays them.
      log.error("a failed append stopped a re-queued run again; keeping its prompts for the next message", {
        conversation_id: id,
        prompts: held.length,
      });
      addPending(entry, held);
      await saveMeta(entry);
      return;
    }
    appendRequeued.add(id);
    log.warn("re-queueing the prompts of a run a failed append stopped", { conversation_id: id, prompts: held.length });
    const bridge = await bridgeFor(entry);
    for (const item of resend) {
      // Not through requeuePending: its dedupe would skip a message logged before the failure.
      void bridge
        ?.prompt(
          { id: item.id, threadId: entry.threadId, text: item.text, source: item.source, sender: item.sender, humanInitiated: item.humanInitiated },
          item.priority ? { priority: item.priority } : undefined,
        )
        .catch((err: unknown) => log.errorWith("re-queued message failed", err, { conversation_id: id }));
    }
  };
  // A failed write means this pod is not the writer.
  const killUnwritable = (id: SessionId, bridge: SessionBridge, why: string, opts?: { requeue?: boolean; runId?: string }) => {
    if (doomed.has(bridge)) return;
    doomed.add(bridge);
    // Caught: an unhandled rejection would kill the process.
    stopLocalRun(id, why, opts).catch((err: unknown) =>
      log.warn("stopping a fenced run failed", { conversation_id: id, error: formatError(err) }),
    );
  };
  // The row's generation now, read fresh rather than from cache.
  const runGeneration = async (id: SessionId): Promise<number | undefined> => {
    await ownershipGuard.confirmOwns?.(id);
    return ownershipGuard.observedGeneration?.(id);
  };
  const wireEventLog = (e: Entry) => {
    const bridge = e.bridge;
    if (!bridge) return;
    // Pinned per run, so a reassignment fences the run out.
    let runGen: Promise<number | undefined> | undefined;
    let runId: string | undefined;
    // Rewired (revived) means live again.
    doomed.delete(bridge);
    const set = wired.get(e.id) ?? new Set<SessionBridge>();
    // Drop detached bridges that are idle; they cannot run again.
    for (const b of set) if (b !== bridge && !b.queueState?.().running) set.delete(b);
    wired.set(e.id, set.add(bridge));
    // Persist via onPersist only: it sees every event that should be logged exactly once, while
    // onEvent would double-log broadcasts.
    bridge.onPersist((event) => {
      if (doomed.has(bridge)) return;
      e.lastActivityAt = nowMs();
      // An interrupt pause doesn't end the run.
      if (
        e.stopAfterRun &&
        ((event.type === "RUN_FINISHED" && event.outcome?.type !== "interrupt") || event.type === "RUN_ERROR")
      ) {
        void finishDeferredStop(e);
      }
      if (e.modelStale && !bridge.hold && (event.type === "RUN_FINISHED" || event.type === "RUN_ERROR")) {
        void finishDeferredModelSwitch(e).catch((err: unknown) =>
          log.warn("deferred model switch failed", { conversation_id: e.id, error: formatError(err) }),
        );
      }
      if (e.oneshot && !e.parentId && ((event.type === "RUN_FINISHED" && event.outcome?.type !== "interrupt") || event.type === "RUN_ERROR")) {
        void finishOneshot(e);
      }
      // Cheap synchronous pre-filter; the store's AppendFence is the authority.
      if (!ownershipGuard.canWrite(e.id)) {
        // Loud: this drop truncates the run's log.
        log.warn("ownership fence dropped an event (reassigned mid-run?)", {
          conversation_id: e.id,
          event_type: event.type,
        });
        killUnwritable(e.id, bridge, "write fenced by the ownership cache");
        return;
      }
      if (event.type === "RUN_STARTED") {
        runGen = runGeneration(e.id);
        runId = event.runId;
      }
      // An unpersisted run must not keep acting unseen.
      const failedRun = runId;
      store.appendEvent(e.id, event, { generation: runGen }).then(
        () => {
          if (event.type === "RUN_FINISHED" || event.type === "RUN_ERROR") appendRequeued.delete(e.id);
          settlePending(e, event);
        },
        () => killUnwritable(e.id, bridge, "durable append failed", { requeue: true, runId: failedRun }),
      );
    });
    bridge.followModel?.(() => e.model);
    bridge.onModelWanted?.((model) => {
      relaunchFor(e, bridge, model).catch((err: unknown) =>
        log.warn("relaunch on a queued prompt's model failed", { conversation_id: e.id, model, error: formatError(err) }),
      );
    });
  };

  // Callers still waiting on prompts a relaunch moved, by message id.
  const movedPrompts = new Map<string, QueuedPrompt>();

  /** Relaunches an idle bridge on `model`, carrying its queue across. */
  const relaunchFor = (e: Entry, old: SessionBridge, model?: string): Promise<void> =>
    inArrivalOrder(e.threadId, async () => {
      // A revive in flight would hand back its own, older bridge.
      await reviving.get(e.id)?.catch(() => {});
      if (e.bridge !== old || !old.takeQueue || old.queueState().running) return;
      if (model === e.model) e.modelStale = false;
      await moveQueue(e, old, model);
    });

  /** Swaps `old` for a bridge on `model`, keeping its queue. */
  const moveQueue = async (e: Entry, old: SessionBridge, model?: string): Promise<void> => {
    const taken = old.takeQueue?.() ?? [];
    // Revive replays saved prompts; prompting them here would double them.
    const direct = taken.filter((q) => q.input.notificationIds?.length || !q.input.id);
    const saved = taken.filter((q) => !direct.includes(q));
    for (const q of saved) movedPrompts.set(q.input.id!, q);
    addPending(e, saved.map(({ input, priority }) => savedPrompt(input, priority)));
    await saveMeta(e);
    e.bridge = undefined;
    e.launchModel = model;
    void old.stop().catch(() => {});
    if (taken.length === 0) return;
    let next: SessionBridge | undefined;
    let failure: unknown = new Error("the conversation could not restart on its new model");
    try {
      next = await bridgeFor(e);
    } catch (err) {
      failure = err;
    }
    for (const q of direct) {
      if (next) next.prompt(q.input, { priority: q.priority, interrupt: q.interrupt }).then(q.resolve, q.reject);
      else q.reject(failure);
    }
    // A revive that never replayed leaves these callers waiting.
    for (const q of saved) {
      if (!movedPrompts.delete(q.input.id!)) continue;
      q.reject(failure);
    }
  };

  const savedPrompt = (input: PromptInput, priority: number): SavedPrompt => {
    const { id, text, source, sender, humanInitiated, model } = input;
    return { id, text, priority, source, sender, humanInitiated, model };
  };

  /** Adds items to the pending queue, skipping ids it already holds. */
  const addPending = (e: Entry, items: SavedPrompt[]): void => {
    const held = new Set((e.pendingQueue ?? []).map((p) => p.id));
    e.pendingQueue = [...(e.pendingQueue ?? []), ...items.filter((p) => p.id === undefined || !held.has(p.id))];
  };

  /** The message id of a logged user or sourced prompt. */
  const loggedPromptId = (event: AguiEvent): string | undefined => {
    if (event.type === "TEXT_MESSAGE_START" && event.role === "user") return event.messageId;
    if (event.type === "SYSTEM_MESSAGE" && event.source !== "hook") return event.messageId;
    return undefined;
  };

  /** Drops a pending prompt once the log holds its message. */
  const settlePending = (e: Entry, event: AguiEvent): void => {
    const id = loggedPromptId(event);
    if (id === undefined || !e.pendingQueue?.some((p) => p.id === id)) return;
    e.pendingQueue = e.pendingQueue.filter((p) => p.id !== id);
    saveMeta(e).catch((err: unknown) => log.warn("could not save the pending queue", { conversation_id: e.id, error: formatError(err) }));
  };

  /** Saves a prompt before queueing it, so a crash keeps it. */
  const acceptPrompt = async (e: Entry, input: PromptInput, priority = 0): Promise<PromptInput> => {
    const accepted = { ...input, id: newMessageId(input.source) };
    // The bus keeps notification turns durable; a saved copy would replay twice.
    if (input.notificationIds?.length) return accepted;
    addPending(e, [savedPrompt(accepted, priority)]);
    await saveMeta(e);
    return accepted;
  };

  /** Switch a conversation's model: update entry.model, tear down the live bridge fire-and-forget
   *  so the next prompt's revive relaunches goose with the new GOOSE_MODEL, and persist the
   *  change; `deferWhileBusy` marks a busy bridge stale instead. */
  const applyModelSwitch = async (
    e: Entry,
    model?: string,
    provider?: string,
    setBy: ModelSetBy = "user",
    opts?: { deferWhileBusy?: boolean },
  ): Promise<void> => {
    // A provider-only switch must rebuild too: `model` has not moved.
    const providerMoved = provider !== undefined && provider !== e.pickedProvider;
    const changed = (model !== undefined && model !== e.model) || providerMoved;
    // Never rebuild a merely stale bridge mid-run.
    if (!changed && (!e.modelStale || busy(e))) return;
    if (model !== undefined && model !== e.model) {
      e.model = model;
      e.modelSetBy = setBy;
    }
    if (provider !== undefined) e.pickedProvider = provider;
    if (e.bridge && opts?.deferWhileBusy && busy(e)) {
      const deferring = !e.modelStale;
      e.modelStale = true;
      // A holding bridge switches after this turn, keeping its queue.
      if (deferring && e.bridge.hold) {
        void finishDeferredModelSwitch(e).catch((err: unknown) =>
          log.warn("deferred model switch failed", { conversation_id: e.id, error: formatError(err) }),
        );
      }
    } else {
      await rebuildBridge(e);
    }
    if (changed) await saveMeta(e);
  };

  /** Replaces the live bridge, moving its waiting prompts across. */
  const rebuildBridge = async (e: Entry): Promise<void> => {
    e.modelStale = false;
    const old = e.bridge;
    if (old) await moveQueue(e, old);
  };

  /** Applies a deferred model switch once the running turn ends. */
  const finishDeferredModelSwitch = async (e: Entry): Promise<void> => {
    const bridge = e.bridge;
    if (bridge?.hold) {
      await bridge.hold();
      await inArrivalOrder(e.threadId, async () => {
        if (e.modelStale && e.bridge === bridge && entries.get(e.id) === e) await rebuildBridge(e);
      });
      return;
    }
    // RUN_FINISHED lands before the bridge clears running.
    for (let i = 0; i < 50 && e.bridge?.queueState().running; i++) await new Promise((r) => setTimeout(r, 100));
    if (!e.modelStale || entries.get(e.id) !== e) return;
    await inArrivalOrder(e.threadId, () => applyModelSwitch(e, undefined, undefined, "user", { deferWhileBusy: true }));
  };

  /** Find or revive the thread's conversation and queue the prompt. The run comes back boxed:
   *  an async function returning a bare promise would wait for that run to end. */
  async function queueByThread(
    threadId: ThreadId,
    text: string,
    model?: string,
    priority?: number,
    images?: PromptImage[],
    files?: PromptFile[],
    source?: string,
    provider?: string,
    sender?: MessageSender,
  ): Promise<{ run?: Promise<unknown> }> {
    const known = [...entries.values()].find((e) => e.threadId === threadId);
    const accepted = known ? accept(known) : () => {};
    return inArrivalOrder(threadId, async () => {
      // Find the conversation for this thread: in memory (revive if no live bridge), persisted
      // but not in memory (hydrate on demand and revive so a follow-up continues the existing
      // conversation), or genuinely new (start one, with the first prompt's model picking the
      // conversation's model).
      let entry = [...entries.values()].find((e) => e.threadId === threadId);
      if (!entry) {
        entry = await hydrateByThread(threadId);
      }
      if (!entry) {
        // Callers create explicitly via the router and prompt the id returned.
        throw new UnknownConversationError(threadId);
      }
      emitMessage(entry.id, source);
      await applyModelSwitch(entry, model, provider, "user", { deferWhileBusy: true });
      const bridge = await bridgeFor(entry);
      touch(entry);
      const input = await acceptPrompt(entry, { threadId, text, model, images, files, source, sender }, priority);
      // A priority prompt (a webhook @mention) preempts with the "thinking" policy, which
      // interrupts idle text generation but lets an in-flight tool call finish.
      return {
        run: bridge?.prompt(input, priority ? { priority, interrupt: "thinking" } : undefined),
      };
    }).finally(accepted);
  }

  // Each thread's last queueing step; prompts queue strictly behind it.
  const queueTails = new Map<string, Promise<unknown>>();
  /** Runs `queue` after earlier ones for `key`, in arrival order. */
  const inArrivalOrder = <T>(key: string, queue: () => Promise<T>): Promise<T> => {
    const prev = queueTails.get(key);
    // Start now when uncontended; deferring reorders it against other requests.
    const next = prev ? prev.then(queue) : queue();
    const tail = next.catch(() => {});
    queueTails.set(key, tail);
    void tail.then(() => {
      if (queueTails.get(key) === tail) queueTails.delete(key);
    });
    return next;
  };

  // In-flight revive() per conversation, so concurrent callers share one revive.
  const reviving = new Map<SessionId, Promise<Conversation>>();
  // Per in-flight revive: the bridge, once it accepts prompts.
  const queueable = new Map<SessionId, Promise<SessionBridge | undefined>>();

  const sameRef = (a: SandboxRef, b: SandboxRef): boolean => a.name === b.name && a.namespace === b.namespace;

  // Fails open when unobserved; re-reads the row before refusing.
  const hostedElsewhere = async (id: SessionId): Promise<boolean> => {
    if (ownershipGuard.observedGeneration?.(id) === undefined) return false;
    if (ownershipGuard.owns?.(id) ?? ownershipGuard.canWrite(id)) return false;
    return !(await (ownershipGuard.confirmOwns?.(id) ?? Promise.resolve(false)));
  };

  /** Revives only until a bridge accepts prompts, then returns it. */
  const bridgeFor = async (entry: Entry): Promise<SessionBridge | undefined> => {
    if (entry.bridge) return entry.bridge;
    // The fence would kill a local run and its queue.
    if (await hostedElsewhere(entry.id)) {
      log.warn("prompt for a conversation another pod hosts — not reviving it here", { conversation_id: entry.id });
      throw new HostedElsewhereError(entry.id);
    }
    const done = api.revive(entry.id);
    const ready = queueable.get(entry.id);
    if (!ready) {
      await done;
      return entry.bridge;
    }
    // Its own bridge: a failing revive may detach entry.bridge first.
    const bridge = await Promise.race([ready, done.then(() => entry.bridge)]);
    // From here a failure surfaces as the queued run's RUN_ERROR.
    done.catch((err: unknown) => log.warn("revive failed behind a queued prompt", { conversation_id: entry.id, error: formatError(err) }));
    return bridge;
  };

  /** Re-enqueue the accepted prompts no bridge ran, skipping ids already logged. */
  /** Drops saved prompts the log shows already ran or started. */
  const unlogged = async (id: SessionId, saved: SavedPrompt[]): Promise<SavedPrompt[]> => {
    // Logged ids ran already or belong to the dangling-run resume.
    try {
      const tail = (await store.readEventsTail?.(id, 3)) ?? (await collectEvents(store.readEvents(id)));
      const logged = new Set(tail.map((e) => loggedPromptId(e as AguiEvent)).filter((m) => m !== undefined));
      const pending = saved.filter((p) => p.id === undefined || !logged.has(p.id));
      if (pending.length !== saved.length) {
        log.warn("revive: skipping already-logged messages (in-flight replay dedupe)", {
          conversation_id: id,
          skipped: saved.length - pending.length,
        });
      }
      return pending;
    } catch (err) {
      // Replaying is the safer default on a read failure: a possible duplicate turn beats
      // dropping the user's message.
      log.errorWith("revive: replay dedupe read failed, replaying all", err, { conversation_id: id });
      return saved;
    }
  };

  const requeuePending = async (entry: Entry): Promise<void> => {
    const id = entry.id;
    const saved = entry.pendingQueue ?? [];
    if (saved.length === 0) return;
    const pending = await unlogged(id, saved);
    // A legacy id-less item gets an id, so it replays once.
    const replay = pending.map((p) => (p.id === undefined ? { ...p, id: newMessageId(p.source) } : p));
    entry.pendingQueue = replay;
    await saveMeta(entry);
    for (const item of replay) {
      // A relaunch moved this prompt; its caller still awaits the run.
      const moved = movedPrompts.get(item.id!);
      movedPrompts.delete(item.id!);
      const run = moved
        ? entry.bridge?.prompt(moved.input, { priority: moved.priority, interrupt: moved.interrupt })
        : entry.bridge?.prompt(
            { threadId: entry.threadId, id: item.id, text: item.text, source: item.source, sender: item.sender, humanInitiated: item.humanInitiated, model: item.model },
            item.priority ? { priority: item.priority } : undefined,
          );
      if (moved) {
        if (run) run.then(moved.resolve, moved.reject);
        else moved.reject(new Error("the conversation could not restart for this queued message"));
        continue;
      }
      // A queued message that fails to re-run must not fail the revive.
      run?.catch((err) => {
        log.errorWith("re-enqueued message failed", err, { conversation_id: id });
      });
    }
  };

  /** Runs prompts a previous owner accepted but never ran. */
  const replayCarriedQueue = async (id: SessionId): Promise<void> => {
    const entry = entries.get(id);
    // A live or reviving bridge replays the saved queue itself.
    if (!entry?.pendingQueue?.length || entry.bridge || reviving.has(id) || entry.status === "ended") return;
    if (!ownershipGuard.canWrite(id)) return;
    const rec = await conversationRegistry.get(id).catch(() => undefined);
    if (rec?.phase === "Suspended") return;
    log.info("replaying messages queued on the previous owner", { conversation_id: id, queued: entry.pendingQueue.length });
    await api.revive(id);
  };

  /** The entry owning `e`'s workspace: itself or its root. */
  const rootEntry = (e: Entry): Entry => {
    let cur = e;
    for (let depth = 0; cur.parentId && depth < 32; depth++) {
      const up = entries.get(cur.parentId);
      if (!up) throw new Error(`subagent ${e.id} has no root conversation on this pod`);
      cur = up;
    }
    return cur;
  };
  const busy = (e: Entry): boolean => {
    const qs = e.bridge?.queueState();
    return !!qs && (qs.running || qs.queued > 0);
  };
  /** Another conversation with a run in flight on this workspace. */
  const otherBusyOnWorkspace = (root: Entry, self: SessionId): Entry | undefined => {
    const shares = (c: Entry): boolean => {
      for (let cur: Entry | undefined = c, d = 0; cur && d < 32; cur = cur.parentId ? entries.get(cur.parentId) : undefined, d++) {
        if (cur.id === root.id) return true;
      }
      return false;
    };
    for (const c of entries.values()) {
      if (c.id === self || c.status === "ended" || !shares(c)) continue;
      if (busy(c)) return c;
    }
    return undefined;
  };

  // Root id -> the operation cycling its Sandbox.
  const holds = new Map<SessionId, WorkspaceHold>();
  /** Holds `root`'s Sandbox until the returned release is called. */
  const holdWorkspace = (root: Entry, kind: WorkspaceHold["kind"], by?: SessionId): (() => void) => {
    let release!: () => void;
    const h: WorkspaceHold = { kind, by, released: new Promise<void>((r) => (release = r)) };
    holds.set(root.id, h);
    return () => {
      if (holds.get(root.id) === h) holds.delete(root.id);
      release();
    };
  };
  /** The hold `id`'s runs must wait out, if any. */
  const holdAgainst = (id: SessionId): WorkspaceHold | undefined => {
    const e = entries.get(id);
    if (!e) return undefined;
    let root: Entry;
    try {
      root = rootEntry(e);
    } catch {
      return undefined;
    }
    const h = holds.get(root.id);
    return h && h.by !== id ? h : undefined;
  };
  /** Settles once no hold stands against `id`'s runs. */
  const workspaceFree = async (id: SessionId): Promise<void> => {
    for (let h = holdAgainst(id); h; h = holdAgainst(id)) await h.released;
  };

  /** Takes the workspace over at the row's generation, once per generation. */
  const takeOver = async (id: SessionId): Promise<string[]> => {
    const e = entries.get(id);
    const ref = e?.sandbox;
    // A subagent shares its parent's workspace, so only roots take over.
    if (!deps.workspaceTakeover || !ref || e.parentId) return [];
    const gen = await runGeneration(id);
    if (gen === undefined || gen <= (takenGen.get(id) ?? 0)) return [];
    const killed = await deps.workspaceTakeover(id, ref, gen);
    takenGen.set(id, gen);
    if (killed.length > 0) log.warn("took the workspace over from an older host", { conversation_id: id, generation: gen, killed });
    return killed;
  };

  /** A bridge's run gate and workspace takeover gate. */
  const gates = (id: SessionId) => ({
    runGate: () => workspaceFree(id),
    workspaceGate: async (): Promise<void> => {
      await takeOver(id).catch((err: unknown) =>
        log.warn("workspace takeover failed", { conversation_id: id, error: formatError(err) }),
      );
    },
  });

  /** Counts a prompt as busy until the bridge has queued it. */
  const accept = (e: Entry): (() => void) => {
    if (e.finishing) throw new SubagentFinishingError(e.id);
    e.accepted = (e.accepted ?? 0) + 1;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      e.accepted = Math.max(0, (e.accepted ?? 1) - 1);
    };
  };

  const clearDeferredStops = (root: Entry): void => {
    for (const c of entries.values()) {
      if (!c.stopAfterRun) continue;
      try {
        if (rootEntry(c) === root) c.stopAfterRun = false;
      } catch {
        c.stopAfterRun = false; // orphaned: its run's end has nothing left to suspend
      }
    }
  };

  /** Finishes a deferred stop once the bridge is idle. */
  const finishDeferredStop = async (e: Entry): Promise<void> => {
    // RUN_FINISHED lands before the bridge clears running.
    for (let i = 0; i < 50 && e.bridge?.queueState().running; i++) await new Promise((r) => setTimeout(r, 100));
    if (!e.stopAfterRun) return; // a later workspace call revived it
    e.stopAfterRun = false;
    if (entries.get(e.id) !== e || e.status === "ended") return;
    let root: Entry;
    try {
      root = rootEntry(e);
    } catch {
      return;
    }
    // The pod is still in use; leave it running.
    if (root.status !== "running" || holds.has(root.id) || otherBusyOnWorkspace(root, "" as SessionId)) return;
    try {
      await api.suspend(root.id);
      log.info("deferred stop_workspace: conversation suspended after its run", { conversation_id: e.id });
    } catch (err) {
      log.warn("deferred stop_workspace suspend failed", { conversation_id: e.id, error: formatError(err) });
    }
  };

  const cleanupSubs = new Set<(id: SessionId) => void>();
  const finishOneshot = async (e: Entry): Promise<void> => {
    // RUN_FINISHED lands before the bridge clears running.
    for (let i = 0; i < 50 && e.bridge?.queueState().running; i++) await new Promise((r) => setTimeout(r, 100));
    if (!e.oneshot || entries.get(e.id) !== e || e.status === "ended") return;
    const qs = e.bridge?.queueState();
    // Another turn follows; its own end retries.
    if (qs && (qs.running || qs.queued > 0)) return;
    // A busy child keeps the shared pod; the idle sweep is the backstop.
    if (otherBusyOnWorkspace(e, e.id)) return;
    await refreshRouterMeta(e).catch(() => {});
    if (e.starred) return;
    for (const cb of cleanupSubs) {
      try {
        cb(e.id);
      } catch (err) {
        log.warn("cleanup subscriber threw", { conversation_id: e.id, error: formatError(err) });
      }
    }
  };

  // Answering a colliding legacy hash could leak another conversation.
  const ambiguous = (key: string, n: number): undefined => {
    log.warn("workspace key matches several conversations; refusing", { workspace_key: key, conversations: n });
    return undefined;
  };

  const api: SessionManager = {
    async start(threadId, model, owner, opts) {
      const visibility = opts?.visibility ?? "shared";
      if (visibility === "private" && !owner) throw new Error("a private conversation needs an owner");
      // The conversation id is the thread id, and names its Sandbox.
      const id: SessionId = threadId;
      const name = workspaceNameFor(id);
      // Register the entry before the slow provisioning so the UI's immediate events.integrity GET
      // does not 404.
      const entry: Entry = {
        id, threadId, sandbox: { name, namespace: "" },
        bridge: undefined, status: "running",
        title: PLACEHOLDER_TITLE, createdAt: nowMs(), lastActivityAt: nowMs(), model, owner,
        ...(visibility === "private" ? { visibility } : {}),
        ...(opts?.oneshot ? { oneshot: true } : {}),
        ...(model ? { modelSetBy: "user" as const } : {}),
      };
      entries.set(id, entry);
      await saveMeta(entry);
      // saveMeta never writes visibility to Postgres; this is its one writer.
      if (visibility === "private") await store.setVisibility?.(id, visibility);
      if (opts?.oneshot) await store.setOneshot?.(id);

      // Publish sandbox_ref and creator_pod before provisioning so the router can route and the
      // controller place it while the workspace spins up; idempotent and non-throwing.
      await conversationRegistry.register(id, { model, owner, sandboxRef: entry.sandbox.name, creatorPod: deps.selfPod });

      const key = workspaceKey(name);
      const predicted = provisioner.refFor?.(key);
      if (!predicted) {
        const { fresh: _new, ...created } = await provisioner.create(key, threadId);
        entry.sandbox = created;
        entry.bridge = bridgeFactory?.({ conversationId: id, sandbox: entry.sandbox, model, owner: entry.owner, ...gates(id) });
        wireEventLog(entry); // after the bridge exists
        // Re-persist with the real workspace ref so a crash mid-provision leaves a resumable entry.
        await saveMeta(entry);
        return toConversation(entry);
      }
      // Return before create() lands; prompts queue behind the bridge's gate.
      entry.sandbox = predicted;
      const provisioning = provisioner.create(key, threadId);
      const early = bridgeFactory?.({
        conversationId: id, sandbox: predicted, model, owner: entry.owner, ...gates(id),
        workspaceReady: async () => {
          const ref = await provisioning;
          if (!sameRef(ref, predicted)) throw new Error(`workspace created as ${ref.namespace}/${ref.name}, not ${predicted.namespace}/${predicted.name}`);
        },
      });
      entry.bridge = early;
      wireEventLog(entry);
      // A resumable ref: revive's resume recreates a Sandbox that never landed.
      await saveMeta(entry);
      void provisioning.then(
        async (ref) => {
          // end() may have destroyed the ref before create() made it.
          if (endedIds.has(id)) await provisioner.destroy(ref);
        },
        (err: unknown) => {
          log.errorWith("workspace create failed; the next prompt retries it", err, { conversation_id: id });
          // Queued runs fail on the gate; the next prompt revives.
          if (entry.bridge === early) entry.bridge = undefined;
        },
      ).catch((err: unknown) => log.errorWith("failed to destroy a workspace created for an ended conversation", err, { conversation_id: id }));
      return toConversation(entry);
    },

    async spawnChild(parentId, childThreadId, args) {
      const parent = entries.get(parentId);
      if (!parent) throw new Error(`unknown parent conversation: ${parentId}`);
      const id: SessionId = childThreadId;
      // A subagent shares the parent's workspace pod, inherits its owner and carries parentId; its
      // bridge execs into the parent's pod with its own goose session.
      const model = args.model ?? parent.model;
      const entry: Entry = {
        id,
        threadId: childThreadId,
        sandbox: parent.sandbox, // shared, no provisioner.create
        bridge: undefined,
        status: "running",
        title: args.title ?? (args.kind === "session" ? PLACEHOLDER_TITLE : "Subagent"),
        createdAt: nowMs(),
        lastActivityAt: nowMs(),
        model,
        owner: parent.owner,
        parentId,
        kind: args.kind ?? "subagent",
        ...(args.kind === "session" && args.origin ? { origin: args.origin } : {}),
        // It shares the parent's pod, so it is exactly as private (the router's insert agrees).
        ...(parent.visibility === "private" ? { visibility: "private" as const } : {}),
      };
      entries.set(id, entry);
      await saveMeta(entry);

      // Publish the child's sandbox_ref and creator_pod; its parent_id (set by the router's insert)
      // co-locates it on the parent's pod.
      await conversationRegistry.register(id, {
        model, owner: parent.owner, parentId, sandboxRef: entry.sandbox.name,
        creatorPod: deps.selfPod, // placement hint for the controller
      });

      entry.bridge = bridgeFactory?.({ conversationId: id, sandbox: entry.sandbox, model, owner: entry.owner, ...gates(id) });
      wireEventLog(entry);
      // A session waits for its first message, reporting nowhere.
      if (args.kind === "session") return toConversation(entry);
      // Fire onSubagentComplete when this subagent's run terminates; a RUN_FINISHED with outcome
      // "interrupt" is a pause, not a completion.
      entry.bridge?.onEvent((event) => {
        const finished = event.type === "RUN_FINISHED" && event.outcome?.type !== "interrupt";
        // Queued work means a preemption: another turn follows.
        if (finished && (entry.bridge?.queueState().queued ?? 0) > 0) return;
        if (finished || event.type === "RUN_ERROR") emitSubagentComplete(id, parentId);
      });
      await saveMeta(entry);

      // Frame the prompt so the subagent ends its turn with a summary, which is what returns to the
      // parent.
      const framedPrompt =
        `${args.prompt}\n\n` +
        `---\n(You are a subagent. Do the task above, then END your turn with a ` +
        `concise summary of what you found or did — that final message is returned ` +
        `to the agent that spawned you.)`;
      // Fire-and-forget: prompt() resolves on run completion, and the parent is told via
      // onSubagentComplete.
      const humanInitiated = await inheritedHumanTrigger(entry);
      void entry.bridge?.prompt({ threadId: childThreadId, text: framedPrompt, humanInitiated }).catch((err: unknown) => {
        log.errorWith("subagent initial prompt failed", err, { conversation_id: id, parent_id: parentId });
      });
      return toConversation(entry);
    },

    async revive(id) {
      // Single-flight: concurrent callers must share one revive, or each builds its own bridge.
      const inflight = reviving.get(id);
      if (inflight) return inflight;
      let markQueueable!: (bridge: SessionBridge | undefined) => void;
      const accepting = new Promise<SessionBridge | undefined>((resolve) => { markQueueable = resolve; });
      queueable.set(id, accepting);
      const run = (async (): Promise<Conversation> => {
        const entry = entries.get(id);
        if (!entry) throw new Error(`unknown conversation: ${id}`);
        // A tombstoned entry may still be held by a caller that raced the delete.
        if (endedIds.has(id)) throw new Error(`conversation was ended: ${id}`);
        // Router re-claims bump the generation before the feed reports them.
        await ownershipGuard.confirmOwns?.(id);

        const buildBridge = (workspaceReady?: () => Promise<void>): SessionBridge | undefined => {
          const model = entry.launchModel ?? entry.model;
          entry.launchModel = undefined;
          entry.bridge = bridgeFactory?.({
            conversationId: id, sandbox: entry.sandbox, model, pickedProvider: entry.pickedProvider,
            owner: entry.owner, workspaceReady, ...gates(id),
          }) ?? entry.bridge;
          wireEventLog(entry);
          return entry.bridge;
        };
        // Built before provisioning, so prompts queue during the cold start.
        let early: SessionBridge | undefined;
        let noted = false;
        // Must land before the gate opens, or the first run misses it.
        const noteReset = () => {
          if (noted || !entry.bridge) return;
          noted = true;
          entry.bridge.addNote?.("sandbox", WORKSPACE_RESET_NOTE);
        };
        let updateNoted = false;
        const noteUpdate = () => {
          if (updateNoted || !entry.bridge) return;
          updateNoted = true;
          entry.bridge.addNote?.("sandbox", WORKSPACE_UPDATE_NOTE);
        };
        let fresh = false;
        let updatePending = false;
        if (entry.parentId) {
          // A subagent never provisions; it rides its root's Sandbox.
          let root: Entry | undefined = entry;
          for (let depth = 0; root?.parentId && depth < 32; depth++) root = entries.get(root.parentId);
          if (!root || root.parentId) {
            throw new Error(`subagent ${id} has no root conversation on this pod; refusing to provision a workspace for it`);
          }
          // A suspending root still looks running, so wait it out.
          await workspaceFree(id);
          if (root.status !== "running") await this.revive(root.id);
          entry.sandbox = root.sandbox;
        } else {
          // A placeholder ref with no namespace means the Sandbox is absent, so create rather than
          // resume.
          const placeholder = !entry.sandbox.namespace;
          const key = workspaceKey(entry.sandbox.name);
          const from = (placeholder && provisioner.refFor?.(key)) || entry.sandbox;
          const provisioning = placeholder
            ? provisioner.create(key, entry.threadId)
            : provisioner.resume(from, entry.threadId);
          if (from.namespace) {
            // The ref is known up front, so build the bridge now.
            entry.sandbox = from;
            const firstWorkspace = entry.neverProvisioned === true;
            early = buildBridge(async () => {
              const ref = await provisioning;
              if (!sameRef(ref, from)) {
                throw new Error(`workspace moved from ${from.namespace}/${from.name} to ${ref.namespace}/${ref.name} while reviving`);
              }
              if (ref.fresh && !firstWorkspace) noteReset();
              if (ref.updatePending) noteUpdate();
            });
            entry.lastActivityAt = nowMs();
            await requeuePending(entry);
            markQueueable(early);
          }
          try {
            const { fresh: isNew, updatePending: lagging, ...ref } = await provisioning;
            entry.sandbox = ref;
            fresh = isNew === true && !entry.neverProvisioned;
            updatePending = lagging === true;
            entry.neverProvisioned = undefined;
          } catch (err) {
            // Queued runs fail on the gate; next prompt revives afresh.
            if (early && entry.bridge === early) entry.bridge = undefined;
            throw err;
          }
          // The gate fails its runs; rebuild on the real ref.
          if (early && !sameRef(entry.sandbox, from)) {
            if (entry.bridge === early) entry.bridge = undefined;
            early = undefined;
          }
        }
        // end() may have landed during provisioning; destroy the pod just made before any side effect
        // republishes the conversation.
        if (endedIds.has(id)) {
          if (early && entry.bridge === early) entry.bridge = undefined;
          // A subagent's Sandbox is its root's; never destroy it here.
          if (entry.parentId) throw new Error(`conversation was ended: ${id}`);
          await provisioner.destroy(entry.sandbox).catch((err: unknown) => {
            log.errorWith("failed to destroy a pod revived into a deleted conversation", err, {
              conversation_id: id,
            });
          });
          throw new Error(`conversation was ended: ${id}`);
        }
        // A model switch during provisioning drops the early bridge.
        const late = !early || entry.bridge !== early;
        if (late) buildBridge();
        if (fresh) noteReset();
        if (updatePending) noteUpdate();
        entry.status = "running";
        // Republish sandbox_ref, and this pod as creator_pod since the run now lives here;
        // idempotent, fire-and-forget.
        void conversationRegistry.register(id, {
          model: entry.model, owner: entry.owner, parentId: entry.parentId, sandboxRef: entry.sandbox.name,
          creatorPod: deps.selfPod, // placement hint for the controller
        });
        // Count the resume as activity so the idle sweep gives the fresh pod a full idle window; set
        // directly rather than touch() so no fire-and-forget saveMeta races the awaited write below.
        entry.lastActivityAt = nowMs();
        await saveMeta(entry); // awaited so a persist failure propagates
        if (late) {
          await requeuePending(entry);
          markQueueable(entry.bridge);
        }
        await entry.bridge?.start();
        // Re-raise interrupts the previous pod lost; fire-and-forget.
        if (entry.bridge) {
          try {
            deps.onRevived?.(id);
          } catch (err) {
            log.errorWith("onRevived hook failed", err, { conversation_id: id });
          }
        }
        // Publish phase=Assigned; owner-fenced, fire-and-forget.
        if (ownershipGuard.canWrite(id)) void conversationRegistry.setPhase(id, "Assigned");
        return toConversation(entry);
      })();
      reviving.set(id, run);
      try {
        return await run;
      } finally {
        if (reviving.get(id) === run) reviving.delete(id);
        if (queueable.get(id) === accepting) queueable.delete(id);
      }
    },

    async reviveFromMirror(id, expectedGen) {
      // The controller pushes this on a conversation's new host right after assigning it.

      // A positive "another pod owns it" verdict can be a stale cache, since the controller pushes
      // right after writing host_pod and the row notification can land later: a push whose generation
      // is newer than anything observed is trusted and adopted, while one at or below the observed
      // generation is fenced out loudly.
      if (!ownershipGuard.canWrite(id)) {
        const observed = ownershipGuard.observedGeneration?.(id);
        const pushIsNewer =
          expectedGen > 0 && (observed === undefined || expectedGen > observed);
        if (!pushIsNewer || !ownershipGuard.adoptAssignment) {
          log.warn("reviveFromMirror: fenced out (another pod owns this conversation)", {
            conversation_id: id,
            observed_generation: observed ?? null,
            pushed_generation: expectedGen,
          });
          return; // a genuinely stale push
        }
        ownershipGuard.adoptAssignment(id, expectedGen);
        log.info("reviveFromMirror: push is ahead of the row feed — adopting the assignment", {
          conversation_id: id,
          observed_generation: observed ?? null,
          pushed_generation: expectedGen,
        });
      }

      // Hydrate and revive if not already in memory; the dangling-run settlement below runs either
      // way.
      if (!entries.get(id)) {
        const entry = await hydrateByThread(id as ThreadId);
        if (!entry) {
          // Giving up means nobody completes the conversation's run, so warn.
          log.warn("reviveFromMirror: could not reconstruct the conversation", {
            conversation_id: id,
          });
          return;
        }
        void expectedGen; // enforced by the fence above and the append guard
        await this.revive(id);
      }

      // A conversation reassigned mid-run has an unfinished last run; re-drive it so it completes
      // on this host.
      await this.reconcileDanglingRun(id, expectedGen);
    },

    async reconcileDanglingRun(id, expectedGen) {
      if (danglingReconciles.has(id)) return; // one settlement at a time
      danglingReconciles.add(id);
      try {
        // A run this pod started at this generation is in flight, not stranded; without a gen (lazy
        // adoption) a same-host run is left alone.
        const self = deps.selfPod ? { host: deps.selfPod, gen: expectedGen } : undefined;
        const markers = await runMarkers(id);

        // Close every run left open anywhere in the log, not just at the tail, since a fenced
        // hand-off can bury an orphan under later turns; `self` keeps our own live run out of the
        // sweep.
        const inFlight = danglingRunInfo(markers, self)?.runId;
        const orphans = orphanRuns(markers, self).filter((o) => o.runId !== inFlight);
        for (const o of orphans) {
          await store.appendEvent(id as SessionId, {
            type: "RUN_FINISHED",
            threadId: o.threadId as never,
            runId: o.runId as never,
            interrupted: true,
            ts: Date.now(),
          });
        }
        if (orphans.length > 0) {
          log.warn("closed runs left open by a hand-off", {
            conversation_id: id,
            closed: orphans.length,
            run_ids: orphans.map((o) => o.runId),
          });
        }

        const dangling = danglingRunInfo(markers, self);
        if (!dangling) {
          // Logged so a no-op is distinguishable from the hook not firing.
          log.info("dangling-run check: nothing to settle", {
            conversation_id: id,
            markers_seen: markers.length,
          });
          await replayCarriedQueue(id);
        }
        if (dangling?.cancelRequested) {
          // The user stopped this run before the old host died, so end it rather than resume it.
          log.info("dangling run was cancelled — terminating, not resuming", {
            conversation_id: id,
            run_id: dangling.runId,
          });
          await store.appendEvent(id as SessionId, {
            type: "RUN_FINISHED",
            threadId: dangling.threadId as never,
            runId: dangling.runId as never,
            cancelled: true,
            ts: Date.now(),
          });
          await replayCarriedQueue(id);
        } else if (dangling && !entries.get(id)?.bridge && (await closeIfSuspended(id, dangling))) {
          // Closed above; a live bridge means it was just revived.
        } else if (
          dangling &&
          (dangling.host === undefined || dangling.host === deps.selfPod) &&
          entries.get(id)?.bridge?.queueState?.().running
        ) {
          // Unstamped or ours, and our bridge is mid-run: it's live.
          log.info("dangling-run check: the run is executing on this host — not resuming", {
            conversation_id: id,
            run_id: dangling.runId,
          });
        } else if (dangling) {
          // A takeover kills the old host's commands, so no grace is needed.
          const killed = await takeOver(id).catch((err: unknown) => {
            log.warn("workspace takeover failed", { conversation_id: id, error: formatError(err) });
            return [] as string[];
          });
          const grace = deps.workspaceTakeover ? 0 : (deps.handoffGraceMs ?? 0);
          if (grace > 0 && dangling.host !== undefined && dangling.host !== deps.selfPod) {
            // The previous owner may still be executing it.
            await new Promise((r) => setTimeout(r, grace));
            if (!(ownershipGuard.owns?.(id) ?? true)) {
              log.info("dangling run: lost ownership during the hand-off grace — not resuming", { conversation_id: id });
              return;
            }
            const after = danglingRunInfo(await runMarkers(id), self);
            if (after?.runId !== dangling.runId) {
              log.info("dangling run settled during the hand-off grace — not resuming", { conversation_id: id });
              return;
            }
          }
          log.info("resuming a dangling run", { conversation_id: id, previous_host: dangling.host });
          // source "resume" persists as a UI-hidden SYSTEM_MESSAGE.
          void this.prompt(id, resumeNudge(killed), undefined, undefined, undefined, undefined, undefined, "resume").catch((err) =>
            log.errorWith("dangling-run resume failed", err, { conversation_id: id }),
          );
        }
      } catch (err) {
        log.errorWith("dangling-run check failed", err, { conversation_id: id });
      } finally {
        danglingReconciles.delete(id);
      }
    },

    hostedElsewhere,

    workspaceGeneration: (id) => takenGen.get(id),

    async relinquish(id) {
      await reviving.get(id)?.catch(() => {});
      if (ownershipGuard.owns?.(id)) return; // reassigned back meanwhile
      await stopLocalRun(id, "ownership lost");
    },

    async resyncQueue(id) {
      const entry = entries.get(id);
      if (!entry || entry.status === "ended" || !store.readMeta) return;
      await reviving.get(id)?.catch(() => {});
      const ids = (q?: SavedPrompt[]) => (q ?? []).map((p) => p.id).join("\n");
      const before = new Set((entry.pendingQueue ?? []).map((p) => p.id));
      await metaWrites.get(id);
      const stored = (await store.readMeta(id).catch(() => undefined))?.pendingQueue ?? [];
      // Keep what this pod accepted while the read was in flight.
      const local = (entry.pendingQueue ?? []).filter((p) => !before.has(p.id));
      const next = [...stored, ...local];
      if (ids(next) === ids(entry.pendingQueue)) return;
      log.info("regained: adopting the stored message queue", {
        conversation_id: id,
        stored: stored.length,
        held: before.size,
      });
      entry.pendingQueue = next;
      await saveMeta(entry);
      const bridge = entry.bridge;
      if (!bridge) return replayCarriedQueue(id);
      // Requeue in stored order, keeping each waiting caller.
      const waiting = new Map((bridge.takeQueue?.() ?? []).map((q) => [q.input.id, q]));
      const arrived = await unlogged(id, next.filter((p) => !before.has(p.id)));
      for (const item of next) {
        const held = waiting.get(item.id);
        waiting.delete(item.id);
        if (held) {
          bridge.prompt(held.input, { priority: held.priority, interrupt: held.interrupt }).then(held.resolve, held.reject);
        } else if (arrived.includes(item)) {
          bridge
            .prompt(
              { threadId: entry.threadId, id: item.id, text: item.text, source: item.source, sender: item.sender, humanInitiated: item.humanInitiated, model: item.model },
              item.priority ? { priority: item.priority } : undefined,
            )
            .catch((err) => log.errorWith("re-enqueued message failed", err, { conversation_id: id }));
        }
      }
      for (const q of waiting.values()) {
        // Saved here but gone from the stored queue: another pod ran it.
        if (before.has(q.input.id)) q.reject(new QueuedPromptRanElsewhereError());
        else bridge.prompt(q.input, { priority: q.priority, interrupt: q.interrupt }).then(q.resolve, q.reject);
      }
    },

    async stopFencedRun(id) {
      await stopLocalRun(id, "append refused by the fence");
    },

    async refreshWorkspace(id) {
      const entry = entries.get(id);
      // revive()/start() keep a bridged entry's ref current; only a hydrated snapshot goes stale.
      if (!entry || entry.bridge || entry.status === "ended") return;
      if (!provisioner.readSandbox && !provisioner.reconcile) return;
      const now = nowMs();
      if (now - (lastWorkspaceRefresh.get(id) ?? 0) < REFRESH_WORKSPACE_MS) return;
      lastWorkspaceRefresh.set(id, now);
      try {
        const name = entry.sandbox.name;
        const found = provisioner.readSandbox
          ? await provisioner.readSandbox(name)
          : (await provisioner.reconcile!()).find((s) => s.ref.name === name);
        if (!found) return; // still absent: keep the placeholder so revive() creates it
        entry.sandbox = found.ref;
        entry.status = found.running ? "running" : "suspended";
      } catch {
        /* keep the snapshot; the next call past the throttle retries */
      }
    },

    async ensureReadable(id) {
      const known = entries.get(id) !== undefined;
      // Read-only: hydrateByThread registers a suspended placeholder without starting the workspace
      // or bridge.
      if (known) return true;
      const entry = await hydrateByThread(id as ThreadId);
      return entry !== undefined;
    },

    async prompt(id, text, model, priority, interrupt, images, files, source, notificationIds) {
      const entry = entries.get(id);
      if (!entry) throw new Error(`unknown conversation: ${id}`);
      const accepted = accept(entry);
      let run: Promise<unknown> | undefined;
      try {
        emitMessage(id, source);
        touch(entry);
        ({ run } = await inArrivalOrder(entry.threadId, async () => {
          await applyModelSwitch(entry, model, undefined, "user", { deferWhileBusy: true });
          // Revive whenever there is no live bridge, since a hydrated conversation can be "running"
          // with no bridge in this process.
          const bridge = await bridgeFor(entry);
          const opts = priority || interrupt ? { priority, interrupt } : undefined;
          const humanInitiated = source !== undefined && DERIVED_SOURCES.has(source) ? await inheritedHumanTrigger(entry) : undefined;
          const input = await acceptPrompt(entry, { threadId: entry.threadId, text, images, files, source, humanInitiated, notificationIds }, priority);
          return { run: bridge?.prompt(input, opts) };
        }));
      } finally {
        accepted();
      }
      await run;
    },

    async promptByThread(threadId, text, model, priority, owner, images, files, source, provider, sender) {
      const { run } = await queueByThread(threadId, text, model, priority, images, files, source, provider, sender);
      await run;
    },

    async enqueueByThread(threadId, text, source, priority) {
      const { run } = await queueByThread(threadId, text, undefined, priority, undefined, undefined, source);
      // The bridge records a failed run in the conversation itself; nobody awaits this one.
      run?.catch((err: unknown) => log.warn("queued prompt failed", { conversation_id: threadId, error: formatError(err) }));
    },

    async switchModelNow(id, model) {
      const entry = entries.get(id);
      if (!entry) throw new Error(`unknown conversation: ${id}`);
      if (model === entry.model) return false; // already current
      touch(entry);
      // Called mid-turn by the switch_model tool: cancel the in-flight run cleanly, switch the
      // model on the now-idle bridge, then nudge only after the rebuild so the new goose is fully
      // up first.
      await entry.bridge?.cancel().catch(() => {});
      await applyModelSwitch(entry, model, undefined, "agent");
      // source "resume" persists as a UI-hidden SYSTEM_MESSAGE.
      await this.prompt(id, MODEL_SWITCH_NUDGE, undefined, undefined, undefined, undefined, undefined, "resume");
      return true;
    },

    async setModel(id, model, provider) {
      const entry = entries.get(id);
      if (!entry) throw new Error(`unknown conversation: ${id}`);
      touch(entry);
      await inArrivalOrder(entry.threadId, () => applyModelSwitch(entry, model, provider, "user", { deferWhileBusy: true }));
      return { deferred: !!entry.modelStale };
    },

    async pendingRestart(id) {
      const entry = entries.get(id);
      if (!entry || entry.status === "ended" || !provisioner.pendingRestart) return undefined;
      const root = rootEntry(entry);
      if (!root.sandbox.namespace) return undefined; // not created yet: it starts on the current image
      return provisioner.pendingRestart(root.sandbox);
    },

    async restartWorkspace(id) {
      const entry = entries.get(id);
      if (!entry) throw new Error(`unknown conversation: ${id}`);
      if (entry.status === "ended") throw new Error(`conversation was ended: ${id}`);
      if (!provisioner.restart) throw new Error("this deployment cannot restart workspaces");
      const root = rootEntry(entry);
      if (!root.sandbox.namespace) throw new Error("this conversation has no workspace yet");
      const other = otherBusyOnWorkspace(root, id);
      if (other) {
        throw Object.assign(new Error(`conversation ${other.id} is running in this workspace; restart after it finishes`), { code: 409 });
      }
      const held = holds.get(root.id);
      if (held) throw Object.assign(new Error(`this workspace is already being ${HOLD_VERBS[held.kind]}`), { code: 409 });
      // Held from the check to the cycle against other runs.
      const release = holdWorkspace(root, "restart", id);
      let result: WorkspaceRestartResult;
      try {
        touch(root);
        clearDeferredStops(root);
        const wasSuspended = root.status === "suspended";
        result = await provisioner.restart(root.sandbox, {
          // Claim the row first, or the controller re-suspends it.
          onRunning: () => {
            if (!wasSuspended || !ownershipGuard.canWrite(root.id)) return;
            void (async () => {
              await conversationRegistry.register(root.id, { sandboxRef: root.sandbox.name, creatorPod: deps.selfPod });
              await conversationRegistry.setPhase(root.id, "Assigned");
            })().catch((err) => log.errorWith("restart: publishing the phase failed", err, { conversation_id: root.id }));
          },
        });
      } finally {
        release();
      }
      deps.onWorkspaceCycled?.(root.sandbox);
      // Revive, not just flip status, so a bridge gets built.
      if (root.status === "suspended") await this.revive(root.id);
      return result;
    },

    async stopWorkspace(id) {
      const entry = entries.get(id);
      if (!entry) throw new Error(`unknown conversation: ${id}`);
      if (entry.status === "ended") throw new Error(`conversation was ended: ${id}`);
      const root = rootEntry(entry);
      const other = otherBusyOnWorkspace(root, id);
      if (other) {
        throw Object.assign(new Error(`conversation ${other.id} is running in this workspace; stop after it finishes`), { code: 409 });
      }
      const held = holds.get(root.id);
      if (held) throw Object.assign(new Error(`this workspace is already being ${HOLD_VERBS[held.kind]}`), { code: 409 });
      // Held from the check to the stop against other runs.
      const release = holdWorkspace(root, "stop", id);
      let pending: PendingRestart | undefined;
      try {
        pending = root.sandbox.namespace ? await provisioner.pendingRestart?.(root.sandbox).catch(() => undefined) : undefined;
        if (root.status !== "running") return { deferred: false, pending };
        if (!busy(entry)) {
          await api.suspend(root.id);
          deps.onWorkspaceCycled?.(root.sandbox);
          return { deferred: false, pending };
        }
        // Mid-run: stop the pod; suspend when the run ends.
        await provisioner.suspend(root.sandbox);
      } finally {
        release();
      }
      deps.onWorkspaceCycled?.(root.sandbox);
      entry.stopAfterRun = true;
      log.info("stop_workspace: workspace stopped mid-run; suspending the conversation when the run ends", {
        conversation_id: id,
        sandbox: root.sandbox.name,
      });
      return { deferred: true, pending };
    },

    noteWorkspaceResumed(id) {
      const entry = entries.get(id);
      if (!entry) return;
      try {
        clearDeferredStops(rootEntry(entry));
      } catch {
        // No root entry: nothing to clear.
      }
    },

    async suspend(id) {
      const entry = entries.get(id);
      if (!entry) throw new Error(`unknown conversation: ${id}`);
      // In arrival order, so no prompt can reach the bridge while it closes.
      await inArrivalOrder(entry.threadId, async () => {
        // Drain the bridge's in-memory queue onto the entry before dropping the bridge so
        // already-sent messages survive; the optional call keeps a bridge without drainQueue from
        // failing the suspend.
        // Re-drain: stop() discards prompts that land during the save.
        // Holds the shared workspace unless a stop already holds it.
        const release = !entry.parentId && !holds.has(entry.id) ? holdWorkspace(entry, "suspend") : undefined;
        try {
          const bridge = entry.bridge;
          for (let drained = bridge?.drainQueue?.() ?? []; drained.length > 0; drained = bridge?.drainQueue?.() ?? []) {
            addPending(entry, drained);
            await saveMeta(entry); // durable before the teardown
          }
          await bridge?.stop();
          // A subagent's workspace is its parent's, which keeps running.
          if (!entry.parentId) await provisioner.suspend(entry.sandbox);
          entry.bridge = undefined;
          entry.status = "suspended";
        } finally {
          release?.();
        }
        // Publish phase to the row; owner-fenced, fire-and-forget.
        if (ownershipGuard.canWrite(id)) void conversationRegistry.setPhase(id, "Suspended");
      });
    },

    beginFinishing(id) {
      const e = entries.get(id);
      if (!e) return true;
      if ((e.accepted ?? 0) > 0 || reviving.has(id)) return false;
      // A running child without a bridge is still being spawned.
      if (e.status === "running" && (!e.bridge || busy(e))) return false;
      e.finishing = true;
      return true;
    },

    async end(id, opts) {
      const entry = entries.get(id);
      if (!entry) throw new Error(`unknown conversation: ${id}`);
      // End the whole subtree depth-first; only the root of the end destroys the shared pod.
      const endSubtree = async (targetId: SessionId, destroyPod: boolean): Promise<void> => {
        const e = entries.get(targetId);
        if (!e) return;
        // Tombstone before the teardown's awaits so a concurrent prompt/revive cannot write the
        // conversation back.
        tombstone(targetId);
        // Depth-first: end descendants before this node.
        const children = [...entries.values()].filter((c) => c.parentId === targetId);
        for (const child of children) await endSubtree(child.id, false);
        // The registry is the source of truth for existence, so remove the row BEFORE the pod
        // goes: another replica's exec that then finds no pod must also find no row, or its
        // resume-on-missing-pod recreates the Sandbox (resumeGuard.ts). A Sandbox left behind by
        // a destroy failing after this is unreferenced, which the controller's orphan reap
        // collects. A failure is logged rather than failing the delete.
        await conversationRegistry.remove(targetId).catch((err: unknown) => {
          log.errorWith("failed to remove the conversation from the registry; it may be re-adopted", err, {
            conversation_id: targetId,
          });
        });
        await e.bridge?.stop();
        if (destroyPod) await provisioner.destroy(e.sandbox, opts?.volumes ? { volumes: true } : undefined);
        e.bridge = undefined;
        e.status = "ended";
        wired.delete(targetId);
        // Drop from memory and persisted state so it neither lists nor returns on the next
        // hydrate().
        entries.delete(targetId);
        await store.removeConversation?.(targetId);
      };
      // Only a top-level conversation owns its pod; a subagent shares its ancestor's.
      await endSubtree(id, entry.parentId === undefined);
    },

    get(id) {
      const entry = entries.get(id);
      return entry ? toConversation(entry) : undefined;
    },

    isEnded(id) {
      return endedIds.has(id);
    },

    touchById(id, service) {
      const entry = entries.get(id);
      const at = nowMs();
      if (store.touchActivity) {
        if (entry) entry.lastActivityAt = Math.max(entry.lastActivityAt, at);
        void store.touchActivity(id, at, { service });
      } else if (entry) {
        touch(entry); // file-only: no shared store, so only the local copy can be bumped
      }
      if (entry) entry.lastWeb = { at, service };
    },

    async webActivity(id) {
      const entry = entries.get(id);
      const ids = new Set<SessionId>([id]);
      if (entry?.parentId) {
        try {
          ids.add(rootEntry(entry).id);
        } catch {
          ids.add(entry.parentId); // root not on this pod: its persisted row still answers
        }
      }
      let latest: WebActivity | undefined;
      for (const cid of ids) {
        // A failed read falls back to what this replica saw.
        const persisted = await store.readWebActivity?.(cid).catch(() => undefined);
        for (const w of [entries.get(cid)?.lastWeb, persisted]) {
          if (w && (!latest || w.at > latest.at)) latest = w;
        }
      }
      return latest;
    },

    addNote(id, source, text) {
      entries.get(id)?.bridge?.addNote?.(source, text);
    },

    async getByWorkspaceKey(key) {
      const name = `conv-${key}`;
      // In-memory first.
      const live = [...entries.values()].filter((e) => !e.parentId && e.sandbox.name === name);
      if (live.length > 1) return ambiguous(key, live.length);
      if (live.length === 1) return toConversation(live[0]);
      // Not in memory: read the persisted candidates and hydrate the match on demand.
      let metas: ConversationMeta[];
      try {
        metas = await workspaceCandidates(name, key);
      } catch (err) {
        // eslint-disable-next-line no-console
        log.errorWith("getByWorkspaceKey store lookup failed", err, { workspace_key: key });
        return undefined;
      }
      // An unrecorded conversation could have either name.
      const matches = metas.filter(
        (x) => !x.parentId && (x.sandboxRef ? x.sandboxRef === name : x.id === key || shortId(x.threadId) === key),
      );
      if (matches.length > 1) return ambiguous(key, matches.length);
      if (matches.length === 0) return undefined;
      const entry = (await hydrateByThread(matches[0].threadId)) ?? entries.get(matches[0].id);
      return entry?.sandbox.name === name ? toConversation(entry) : undefined;
    },

    list() {
      return [...entries.values()]
        .sort((a, b) => b.createdAt - a.createdAt)
        .map(toConversation);
    },

    async setTitle(id, title, opts) {
      const entry = entries.get(id);
      if (!entry) return;
      const force = opts?.force === true;
      try {
        await refreshRouterMeta(entry);
      } catch (err) {
        log.warn("router meta read failed; deciding from memory", { conversation_id: id, error: formatError(err) });
      }
      // A user-chosen name is locked against the agent, force or not.
      if (entry.userTitled) return;
      // A conversation is named only once; `force` is the deliberate rename.
      const prefix = placeholderPrefix(entry.title);
      // A later marker may rename only a name the agent itself gave.
      const ownRename = opts?.rename === true && entry.agentTitle === entry.title;
      if (!force && !ownRename && prefix === undefined) return;
      // An unnamed session keeps its creator's prefix, e.g. "vscode: ".
      entry.title = (prefix ?? "") + title;
      entry.agentTitle = entry.title;
      // The durable write drives the live sidebar: the conversations row's trigger fires NOTIFY and
      // the conversation-router pushes the upsert.
      return saveMeta(entry);
    },

    async refreshRouterMeta(id) {
      const entry = entries.get(id);
      if (entry) await refreshRouterMeta(entry);
    },

    async setVisibility(id, visibility) {
      const entry = entries.get(id);
      if (!entry) throw new Error(`unknown conversation: ${id}`);
      if (entry.parentId) throw new Error("a subagent takes its parent's visibility");
      if (visibility === "private" && !entry.owner) throw new Error("a private conversation needs an owner");
      // Durable first, and it throws: a failed write must fail the request, not leave memory saying
      // private while the store (the truth every access check reads) says shared.
      await store.setVisibility?.(id, visibility);
      // The whole tree, since every descendant runs in this conversation's pod.
      const tree = new Set<SessionId>([id]);
      for (let grew = true; grew; ) {
        grew = false;
        for (const e of entries.values()) {
          if (e.parentId && tree.has(e.parentId) && !tree.has(e.id)) {
            tree.add(e.id);
            grew = true;
          }
        }
      }
      for (const t of tree) {
        const e = entries.get(t)!;
        e.visibility = visibility;
        void saveMeta(e); // the file store's only write; Postgres ignores it
      }
    },

    async hydrate() {
      const metas = (await store.listConversations?.()) ?? [];

      // The registry is the source of truth for which conversations this pod serves; list() throws
      // on failure and is left to propagate so a pod that cannot read the truth does not serve a
      // stale view.
      const crs = deps.selfPod ? await conversationRegistry.list() : [];
      // Adopt only what is assigned to us; an unassigned conversation is left to the assigners
      // (router and controller).
      const mine = crs.filter((c) => c.hostPod && c.hostPod === deps.selfPod);
      const metaById = new Map(metas.map((m) => [m.id, m] as const));
      const crById = new Map(crs.map((c) => [c.id, c] as const));
      // Ancestry from meta, else the record, so adoption order does not matter.
      const lineage = (pid: SessionId) => {
        const rec = crById.get(pid);
        return metaById.get(pid) ?? (rec && { threadId: pid as ThreadId, parentId: rec.spec.parentId as SessionId | undefined, sandboxRef: rec.spec.sandboxRef });
      };

      // Reconcile which conv-* Sandboxes exist and whether each pod runs, with retry and backoff to
      // ride out a boot-time apiserver blip; on exhaustion assume all suspended.
      const live = new Map<string, { ref: SandboxRef; running: boolean }>();
      let reconciled = false;
      const RETRIES = 5;
      for (let attempt = 0; attempt < RETRIES; attempt++) {
        try {
          for (const s of (await provisioner.reconcile?.()) ?? []) {
            live.set(s.ref.name, s);
          }
          reconciled = true;
          break;
        } catch (err) {
          if (attempt === RETRIES - 1) {
            // Exhausted retries: assume suspended and log loudly.
            // eslint-disable-next-line no-console
            log.errorWith(
              "hydrate reconcile failed; assuming all suspended (pod-leak risk if persistent)",
              err,
              { attempts: RETRIES },
            );
          } else {
            // Exponential backoff.
            const delay = 250 * 2 ** attempt;
            // eslint-disable-next-line no-console
            log.warn("hydrate reconcile attempt failed; retrying", {
              attempt: attempt + 1,
              attempts: RETRIES,
              retry_in_ms: delay,
              error: formatError(err),
            });
            await new Promise((r) => setTimeout(r, delay));
          }
        }
      }
      // Without a cluster view, keep the legacy name.
      const has = reconciled ? (n: string) => live.has(n) : undefined;

      for (const m of metas) {
        if (entries.has(m.id)) continue; // a live one already exists
        const name = workspaceNameOf(m, lineage, has);
        const entry = hydrateEntry(m, live.get(name), name);
        // Re-publish Suspended so a phase that never landed self-heals here, the one place a pod
        // re-observes a suspended conversation; owner-fenced.
        if (entry.status === "suspended" && ownershipGuard.canWrite(entry.id)) {
          void conversationRegistry.setPhase(entry.id, "Suspended");
        }
      }

      // Adopt the conversations assigned to us that the meta list missed.
      for (const c of mine) {
        if (entries.has(c.id)) continue; // already live or hydrated from the local cache
        // A conversation with no meta is adopted from the registry record alone, enough to be
        // listed, suspended and reclaimed.
        const meta = metaById.get(c.id);
        const synthesized: ConversationMeta = meta ?? {
          id: c.id,
          threadId: c.id,
          title: "",
          createdAt: nowMs(),
          lastActivityAt: nowMs(),
          // status lives on Entry, derived by hydrateEntry() from the reconcile result
          model: c.spec.model,
          owner: c.spec.owner,
          parentId: c.spec.parentId,
          kind: c.spec.kind,
          origin: c.spec.origin,
          oneshot: c.spec.oneshot,
          visibility: c.spec.visibility,
          ...(c.spec.sandboxRef ? { sandboxRef: c.spec.sandboxRef } : {}),
        };
        // The record is authoritative over a possibly stale meta.
        if (c.spec.owner) synthesized.owner = c.spec.owner;
        if (c.spec.model) synthesized.model = c.spec.model;
        if (c.spec.visibility) synthesized.visibility = c.spec.visibility;
        if (c.spec.oneshot) synthesized.oneshot = true;
        // Key the reconcile result by the record's sandboxRef when it has one.
        const workspaceName = synthesized.parentId
          ? workspaceNameOf(synthesized, lineage)
          : (c.spec.sandboxRef ?? rootWorkspaceName(synthesized, has));
        const entry = hydrateEntry(synthesized, live.get(workspaceName), workspaceName);
        entries.set(c.id, entry);
      }
    },

    async resumeInterrupted(opts) {
      const concurrency = Math.max(1, opts?.concurrency ?? 3);
      // One budget per scan: an outage waits at most 300 × base.
      const base = opts?.retryBaseMs ?? 1000;
      let waited = 0;
      const readMarkers = async (id: SessionId): Promise<AguiEvent[]> => {
        for (let attempt = 0; ; attempt++) {
          try {
            return await runMarkers(id);
          } catch (err) {
            const delay = Math.min(base * 2 ** attempt, 30 * base);
            if (!isDbUnavailable(err) || waited + delay > 300 * base) throw err;
            log.warn("resumeInterrupted: database unavailable; retrying the read", {
              conversation_id: id,
              attempt: attempt + 1,
              retry_in_ms: delay,
              error: formatError(err),
            });
            waited += delay;
            await new Promise((r) => setTimeout(r, delay));
          }
        }
      };
      // Find conversations whose last run is dangling.
      const candidates: SessionId[] = [];
      // Conversations with saved prompts and no dangling run.
      const replays: SessionId[] = [];
      const scan = [...entries.values()];
      for (const [i, entry] of scan.entries()) {
        if (entry.status === "ended") continue;
        // Another pod's conversation: resuming it here would run it twice.
        if (ownershipGuard.observedGeneration?.(entry.id) !== undefined && !ownershipGuard.owns?.(entry.id)) continue;
        try {
          const events = await readMarkers(entry.id);
          // No `self`: at boot every RUN_STARTED in the log predates this process, even one stamped
          // with our own pod name.
          const info = danglingRunInfo(events);
          if (info?.cancelRequested) {
            // Stopped by the user before the previous process died, so end it rather than redo it.
            log.info("resumeInterrupted: dangling run was cancelled — terminating", {
              conversation_id: entry.id,
              run_id: info.runId,
            });
            await store.appendEvent(entry.id, {
              type: "RUN_FINISHED",
              threadId: info.threadId as never,
              runId: info.runId as never,
              cancelled: true,
              ts: Date.now(),
            });
          } else if (info && !(await closeIfSuspended(entry.id, info))) {
            candidates.push(entry.id);
          }
          // Prompts accepted before the restart run without a new message.
          if (!candidates.includes(entry.id) && entry.pendingQueue?.length) {
            const rec = await conversationRegistry.get(entry.id).catch(() => undefined);
            if (rec?.phase !== "Suspended") replays.push(entry.id);
          }
        } catch (err) {
          if (isDbUnavailable(err)) {
            // The remaining reads would fail too, so log once.
            log.errorWith("resumeInterrupted: database still unavailable; abandoning the scan", err, {
              conversation_id: entry.id,
              unscanned: scan.length - i,
              waited_ms: waited,
            });
            break;
          }
          log.errorWith("resumeInterrupted: reading the log failed, skipping", err, {
            conversation_id: entry.id,
          });
        }
      }
      if (candidates.length === 0 && replays.length === 0) return [];
      // eslint-disable-next-line no-console
      log.info("resuming interrupted conversations after restart", { count: candidates.length, queued: replays.length });

      // Bounded concurrency so a cold start does not spawn every goose at once.
      const resumed: SessionId[] = [];
      const queue = [...candidates, ...replays];
      const worker = async () => {
        for (;;) {
          const id = queue.shift();
          if (!id) return;
          try {
            // Revive replays saved prompts; only dangling runs need the nudge.
            if (replays.includes(id)) await this.revive(id);
            // source "resume" persists as a UI-hidden SYSTEM_MESSAGE.
            else await this.prompt(id, RESUME_NUDGE, undefined, undefined, undefined, undefined, undefined, "resume");
            resumed.push(id);
          } catch (err) {
            // eslint-disable-next-line no-console
            log.errorWith("resumeInterrupted: resume failed", err, { conversation_id: id });
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
      return resumed;
    },

    async sweepIdle(idleMs, now = nowMs()) {
      const suspended: SessionId[] = [];
      // A conversation with a running descendant must not be swept, since its subagents share the
      // pod. A suspended child does not pin it: reviving the child revives its root first.
      const hasLiveDescendant = (id: SessionId): boolean => {
        for (const c of entries.values()) {
          if (c.parentId !== id) continue;
          if (c.status === "running" || reviving.has(c.id)) return true; // a live child
          if (hasLiveDescendant(c.id)) return true; // ...or a live grandchild
        }
        return false;
      };
      for (const entry of entries.values()) {
        if (entry.status !== "running") continue;
        // Positive owner only: the job probe resumes a missing pod, so probing a conversation deleted
        // elsewhere (canWrite fails open once its row is gone) recreates its workspace as a zombie.
        if (!(ownershipGuard.owns?.(entry.id) ?? ownershipGuard.canWrite(entry.id))) continue;
        if (now - entry.lastActivityAt < idleMs) continue;
        // Another replica may have recorded activity this one never saw (a proxied WebSocket
        // bound to the replica it connected through), so re-check the shared value; a failed
        // read falls back to the local one.
        const persisted = await store.readLastActivity?.(entry.id).catch(() => undefined);
        if (persisted !== undefined && persisted > entry.lastActivityAt) entry.lastActivityAt = persisted;
        if (now - entry.lastActivityAt < idleMs) continue;
        if (hasLiveDescendant(entry.id)) continue; // keep the shared pod up
        const seenActivity = entry.lastActivityAt;
        // A running or queued run is not idle, however long ago lastActivityAt was bumped at the
        // prompt boundary.
        const qs = entry.bridge?.queueState();
        if (qs && (qs.running || qs.queued > 0)) continue;
        // A running background job is not idle either; the probe fails open so an error cannot pin
        // the pod up forever.
        // The cache trails the row by a notification; confirm against the row before the probe.
        if (ownershipGuard.confirmOwns && !(await ownershipGuard.confirmOwns(entry.id))) continue;
        if (deps.hasRunningBackgroundJob) {
          let jobRunning = false;
          try {
            jobRunning = await deps.hasRunningBackgroundJob(entry.id);
          } catch (err) {
            log.errorWith("background-job check failed; suspending anyway", err, {
              conversation_id: entry.id,
            });
          }
          if (jobRunning) continue;
        }
        // Activity during the awaits above means it is not idle.
        if (entry.status !== "running" || entry.lastActivityAt !== seenActivity || busy(entry)) continue;
        // A child revived during the awaits pins the pod.
        if (hasLiveDescendant(entry.id) || holds.has(entry.id)) continue;
        try {
          await this.suspend(entry.id);
          suspended.push(entry.id);
        } catch (err) {
          // Logged so a chronically unsuspendable conversation is visible.
          // eslint-disable-next-line no-console
          log.errorWith("idle-suspend failed; will retry next sweep", err, { conversation_id: entry.id });
        }
      }
      return suspended;
    },

    async sweepRetention(maxAgeMs, now = nowMs()) {
      const reaped: SessionId[] = [];
      // Same shared-pod guard as sweepIdle; subagents are reaped with their parent via end()'s
      // cascade.
      const hasLiveDescendant = (id: SessionId): boolean => {
        for (const c of entries.values()) {
          if (c.parentId !== id) continue;
          if (c.status !== "ended") return true;
          if (hasLiveDescendant(c.id)) return true;
        }
        return false;
      };
      // Snapshot first, since end() mutates `entries`.
      const idle = [...entries.values()].filter((entry) => {
        if (entry.parentId !== undefined) return false; // subagents die with their parent
        if (entry.starred) return false; // starred = exempt
        if (now - entry.lastActivityAt < HOUR_MS) return false; // under the shortest lifetime
        if (hasLiveDescendant(entry.id)) return false; // keep the shared pod
        // Never reap a conversation with a live or queued run, since end() is destructive.
        const qs = entry.bridge?.queueState();
        if (qs && (qs.running || qs.queued > 0)) return false;
        return true;
      });
      // Throws on a failed read, so "forever" is never ignored.
      const lifetimes =
        idle.length && store.readLifetimes ? await store.readLifetimes(idle.map((e) => e.id)) : new Map<SessionId, number>();
      const candidates = idle.filter((entry) => {
        const hours = lifetimes.get(entry.id);
        const limit = hours === undefined ? maxAgeMs : hours * HOUR_MS;
        return limit > 0 && now - entry.lastActivityAt >= limit;
      });
      for (const entry of candidates) {
        try {
          // The router stars without telling this replica.
          await refreshRouterMeta(entry);
          if (entry.starred) continue;
          await this.end(entry.id);
          reaped.push(entry.id);
        } catch (err) {
          // Logged so a conversation that can never be reaped is visible.
          // eslint-disable-next-line no-console
          log.errorWith("retention reap failed; will retry next sweep", err, { conversation_id: entry.id });
        }
      }
      return reaped;
    },

    onSubagentComplete(cb) {
      subagentCompleteSubs.add(cb);
      return () => subagentCompleteSubs.delete(cb);
    },

    onMessage(cb) {
      messageSubs.add(cb);
      return () => messageSubs.delete(cb);
    },

    onCleanupDue(cb) {
      cleanupSubs.add(cb);
      return () => cleanupSubs.delete(cb);
    },
  };
  return api;
}

const HOUR_MS = 3_600_000;

/** Wall-clock ms, wrapped so it is mockable. */
function nowMs(): number {
  return Date.now();
}
