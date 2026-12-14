/**
 * agent-host entry point — composes the whole service.
 *
 *   AguiServer (SSE) <-- browser
 *      | onPrompt    -> SessionManager.prompt
 *      | onResume    -> answer a pending interrupt
 *      | onAttach    -> replay ConversationStore events
 *   SessionManager
 *      |-- WorkspaceProvisioner (kube: cold Sandbox per conversation)
 *      |-- ConversationStore  (conversation-state PVC)
 *      `-- per conversation: SessionBridge( AcpClient(goose) <-> AG-UI, ExecBackend )
 *                               ExecBackend = K8s exec API into the workspace pod
 */

// TODO(remove next release): must stay first, before modules read the env.
import "./config/legacyEnv.js";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { VersionApi } from "@kubernetes/client-node";

import { createAguiServer, interruptResult } from "./agui/server.js";
import { parseBlockingTools } from "./agent/blockingTools.js";
import { parseSensitiveTools } from "./agent/sensitiveTools.js";
import { parseGatedCardKinds } from "./agent/gatedCards.js";
import { createGrantsRelay } from "./grants.js";
import {
  createManagementApi,
  raiseApprovalInterrupt,
  fetchPendingApprovalsByKeys,
  approvalAgentMessage,
  canApproveFromBroker,
  type ApprovalContrib,
  type ManagementDeps,
} from "./api/management.js";
import { createSessionManager, isPlaceholderTitle, workspaceKey } from "./session/manager.js";
import { createRemoteAgentRegistry, createRemotePersonalizedProvider } from "./acp/remoteAgentRegistry.js";
import { createRemoteAgentUi } from "./acp/remoteAgentOneliner.js";
import { createPgRemoteAgentStore } from "./acp/remoteAgentStore.js";
import type { AcpProvider } from "./acp/provider.js";
import { historyAfterCompaction, compactConversation } from "./session/compaction.js";
import { createK8sProvisioner, defaultKubeConfig, parseVolumeClaims, type K8sProvisioner } from "./session/k8sProvisioner.js";
import { checkWorkspaceConfinement } from "./session/workspaceConfinement.js";
import { createWarmStoreReserver } from "./session/warmStore.js";
import type { WorkspaceResources } from "./session/resources.js";
import { brokerAuthHeaders as sharedBrokerAuthHeaders } from "./session/brokerAuth.js";
import { parseContribUserApi } from "./api/contribApi.js";
import type { WorkspaceProvisioner } from "./session/manager.js";
import { createFileConversationStore } from "./session/fileStore.js";
import { createPgEventStore, withPgEvents, type AppendFence } from "./session/eventStore.js";
import { drizzle } from "drizzle-orm/node-postgres";
import { agentHostDsnFromEnv, agentHostListenDsnFromEnv, awaitingInputDsnFromEnv } from "./db/agentHostDsn.js";
import { asSchemaMismatch, checkSchemaVersion, isSchemaMismatch } from "./db/schemaGate.js";
import { createPgAssignmentSource, createPgOwnershipGuard } from "./session/pgOwnershipGuard.js";
import { createPgPool } from "./db/pgPool.js";
import { createPgConversationRegistry } from "./session/pgConversationRegistry.js";
import type { ConversationStore, ConversationLink } from "./session/manager.js";
import { createPgLinkStore } from "./session/linkStore.js";
import { parseLinkTypeAliases } from "./session/linkTypeAliases.js";
import { createPgMetaStore } from "./session/metaStore.js";
import { createPgAwaitingInputStore } from "./session/awaitingInputStore.js";
import { changesAwaiting, createAwaitingInputSync } from "./session/awaitingInputSync.js";
import { createAwaitingInputNotifier, parseAwaitingInputNotify } from "./session/awaitingInputNotify.js";
import { ALLOWED_IMAGE_MIME, capFor, createPvcAssetStore, withStaging } from "./session/assetStore.js";
import { createHybridAssetStore } from "./session/hybridAssetStore.js";
import {
  createSessionBridge,
  PRIORITY_INTERRUPT,
  writeWorkspaceFile,
  type AguiEvent,
  type ApproverIdentity,
  approverForBroker,
  type MessageSender,
} from "./bridge.js";
import { createAcpClient, type AcpClient, type BlockingTool } from "./acp/client.js";
import { createRecorder } from "./transcript/recorder.js";
import { createWorkspaceExecBackend, connectWorkspace } from "./exec/workspaceExec.js";
import { bumpWorkspaceEpoch, createEpochConnector, workspaceEpoch } from "./exec/deferredConnect.js";
import { failedPodWait, formatPodWait, podWaitStatus } from "./exec/podReadiness.js";
import { createLocalSandboxApiClient } from "./exec/localExec.js";
import { oomKillNote } from "./exec/oomKills.js";
import { resolvePodTarget, workspaceContainerOomSince, workspacePodReady, waitForWorkspacePod } from "./exec/k8sExec.js";
import { createWake, createWebServiceProxy } from "./proxy/webServiceProxy.js";
import { createAcpSocket } from "./acp/conversationSocket.js";
import { workspaceOriginsFromEnv } from "./proxy/workspaceOrigin.js";
import { createWebServiceRegistry } from "./proxy/webServiceRegistry.js";
import {
  writeHints,
  writeSkillDir,
  sdkPrompt,
  loadSkills,
  personalSkill,
  pickProvidedSkills,
  shadowedNames,
  type Skill,
} from "./agent/skills.js";
import { BASH_TIMEOUT_MAX_S, createSdkAcpClient, summarizeConversation } from "@scooter/claude-sdk-provider";
import { APPROVAL_SUMMARY_BRIEF, describeApproval } from "./session/approvalSummary.js";
import { ensureGooseConfig } from "./agent/gooseConfig.js";
import { catalogFromEnv, availableIds, contextLimitOf, modelAllowedFor, defaultFor, type ModelCatalog } from "./agent/models.js";
import { createJobManager, noticeTail, type JobManager, type JobStatus, type JobRegistry } from "./session/jobManager.js";
import { createPgJobStore } from "./session/jobStore.js";
import { createNotificationBus } from "./notify/bus.js";
import { createMemoryNotificationStore } from "./notify/memoryStore.js";
import { createPgNotificationStore } from "./notify/pgStore.js";
import { createTopicRegistry, parseTopics } from "./notify/topics.js";
import { SUBSCRIPTION_TTL_MS, type NotifyToolsWiring } from "./notify/tools.js";
import { createPgUserSkillStore } from "./session/userSkillStore.js";
import { createPgAgentMemoryStore } from "./session/agentMemoryStore.js";
import {
  acpAgentProvider,
  acpAgentsFromEnv,
  prepareAgentHome,
  runPreflight,
  syncUserFiles,
  type AcpAgentSpec,
} from "./acp/acpAgents.js";
import { createHookRunner, parseHooks } from "./hooks/runner.js";
import { createSkillProviderRegistry, parseSkillProviders, type SkillProviderDef } from "./agent/skillProviders.js";
import type { HookDef, HookRunner } from "./hooks/types.js";
import { createPgFolderReader } from "./hooks/folderReader.js";
import { createGettingStartedReader } from "./hooks/gettingStarted.js";
import { createPgUserHookSettingsStore } from "./hooks/userHookSettingsStore.js";
import { createPgUserHookStore, userHookDef } from "./hooks/userHookStore.js";
import { loadServiceTheme } from "./theme/serviceTheme.js";
import { createPgUserThemeStore } from "./theme/userThemeStore.js";
import { ADMIN_ROLE, RoleDirectory, createPgRoleMemberStore, parseRoles } from "./auth/roles.js";
import { createMemoryIdentityRegistry, createPgIdentityRegistry } from "./session/identityRegistry.js";
import { conversationTree, createMemoryAuthorStore, createPgAuthorStore, isOwnText, steeringAuthor, type Author } from "./session/authorStore.js";
import {
  answerUntaint as answerUntaintCard,
  taintingAuthors,
  UNTAINT_CONTRIB,
  untaintMessage,
  type UntaintAnswerDeps,
  type UntaintRequest,
} from "./session/taint.js";
import {
  answerHeld as answerHeldCard,
  createMemoryHeldMessageStore,
  createPgHeldMessageStore,
  createPgPrivacySettingsStore,
  DEFAULT_AUTOMATED_POLICY,
  HELD_CONTRIB,
  heldCardEvent,
  heldCardMessage,
  inboundAction,
  parseAutomatedPolicy,
  type HeldAttachments,
  type HeldDeps,
} from "./session/heldMessages.js";
import { SEAL_CONTRIB, answerSeal, sealMessage, sealReasonOf, type SealAnswerDeps } from "./session/seal.js";
import { MAKE_PRIVATE_CONTRIB, answerMakePrivate, makePrivateMessage, type MakePrivateAnswerDeps } from "./session/makePrivate.js";
import {
  answerWorkspaceExpand,
  parseWorkspaceLimits,
  WORKSPACE_EXPAND_CONTRIB,
  workspaceExpandMessage,
  type WorkspaceVolumeClient,
} from "./session/workspaceVolume.js";
import type { WorkspaceToolsWiring } from "./agent/workspaceTools.js";
import { mintConvToken } from "./auth/convToken.js";
import { createMcpEndpoint, resolveConversation } from "./agent/mcpServer.js";
import { createWorkspaceToolsEndpoint, WORKSPACE_TOOLS_SERVER } from "./agent/workspaceToolsMcp.js";
import { readWorkspaceFileBase64, IMAGE_MAX_BYTES, type ImageToolsWiring } from "./agent/imageTools.js";
import type { VideoToolsWiring } from "./agent/videoTools.js";
import type { ConversationToolsWiring } from "./agent/conversationTools.js";
import { CONV_TOKEN_HEADER, createBrokerMcpProxy } from "./agent/brokerMcpProxy.js";
import { createWorkspaceMcpProxy } from "./agent/workspaceMcpProxy.js";
import { createMcpServerRegistry, offeredMcpServers, type OfferedMcpServer } from "./agent/mcpServerRegistry.js";
import {
  type SubagentManager,
  type SubagentStatus,
} from "./agent/subagentTools.js";
import { createSubagentManager, DEFAULT_SUBAGENT_LIMITS } from "./session/subagentManager.js";
import { createSubagentReporter } from "./session/subagentCompletion.js";
import { createRouterSubagentCreator } from "./session/routerSubagents.js";
import { unansweredInterrupt } from "./session/danglingRun.js";
import { orphanedAnswerPrompt, orphanedChoicePrompt } from "./session/orphanedAnswer.js";
import { answerApprovalFromLog, loggedApproval } from "./session/approvalAnswer.js";
import { settleAnsweredCards, type AnsweredCardsDeps } from "./session/answeredCards.js";
import type { InboxConversation } from "./session/approvalInbox.js";
import { randomUUID } from "node:crypto";
import { createHttpSchedulerClient } from "./agent/schedulerClient.js";
import type { ConversationOwnerLookup, SchedulerToolsWiring } from "./agent/schedulerTools.js";
import { createResourceLookup } from "./agent/resourceMapping.js";
import { parseScooterEnv } from "./config/scooterEnv.js";
import { resolverFromEnv, type AsyncIdentityResolver } from "./auth/identity.js";
import { createWebhooksCallerVerifier } from "./auth/webhooksCaller.js";
import { callerAuthFromEnv, type CallerVerdict } from "./auth/callerAuth.js";
import { withIdentityStore, createPgIdentityStore } from "./auth/identityStore.js";
import { withAlbVerification } from "./auth/albVerify.js";
import type { IncomingMessage } from "node:http";
import { createMetrics, type MetricsSink } from "./metrics/metrics.js";
import { parsePriceTable } from "./metrics/pricing.js";
import { createGooseUsageReader } from "./metrics/gooseUsage.js";
import { gooseSessionDbPath } from "./acp/gooseSessionDb.js";
import type { ExecBackend, SandboxRef, SessionId } from "./types.js";
import { resumeUnlessEnded } from "./session/resumeGuard.js";
import { formatError, logger, type Logger } from "./log.js";
import { assertFileCount, uploadLimitsFromEnv } from "./config/uploads.js";
import type { Visibility } from "./session/visibility.js";
import { createAccessCheck } from "./session/access.js";

const hostLog = logger("agent-host");

/** Decoded byte length of a base64 string, computed without allocating a Buffer so an
 *  oversize upload is rejected before decoding. */
function base64ByteLength(b64: string): number {
  const len = b64.length;
  if (len === 0) return 0;
  const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.floor((len * 3) / 4) - pad;
}

/** The shared transcript recorder for the test harness, off unless TRANSCRIPT_RECORD_DIR is set. */
const transcriptRecorder = createRecorder(process.env.TRANSCRIPT_RECORD_DIR);

export interface AgentHostConfig {
  port: number;
  namespace: string;
  workspaceImage: string;
  /** Ephemeral per-pod volume (an emptyDir) for uploaded assets and goose state; nothing
   *  answering "which conversations exist?" may depend on it. */
  localStatePath: string;
  /** Ephemeral scratch for the agent process (goose's per-conversation cwd), an emptyDir
   *  rather than the durable PVC. */
  scratchPath: string;
  /** ACP agent launch (goose); `fake` marks the bundled dummy agent. */
  agent: { command: string; args: string[]; env: Record<string, string>; fake?: boolean };
  /** The default model and the ids offered for per-conversation selection, both derived
   *  from `modelCatalog`. */
  model?: string;
  availableModels: string[];
  /** The full model catalog (ids, hints, default), powering the model MCP tools and GET /models. */
  modelCatalog: ModelCatalog;
  /** Agent display name (the assistant introduces itself as this). */
  agentName: string;
  /** Directory of markdown skills injected into the agent, read per conversation into .goosehints. */
  skillsDir: string;
  /** scooter.ui.themes ConfigMap mount, read on each GET /themes. */
  themesDir: string;
  /** Agent tools contribs make wait on the user, from BLOCKING_TOOLS_JSON. */
  blockingTools?: Record<string, BlockingTool>;
  /** Tools whose disclosed values history keeps only a reference of, from SENSITIVE_TOOLS_JSON. */
  sensitiveTools?: ReadonlySet<string>;
  /** Card kinds only the broker may raise, from GATED_CARD_KINDS_JSON. */
  gatedCardKinds?: ReadonlySet<string>;
  /** Deployment hooks, from AGENT_HOOKS_JSON. */
  hooks?: HookDef[];
  /** Skill providers, from SKILL_PROVIDERS_JSON. */
  skillProviders?: SkillProviderDef[];
  /** Stop-hook continuations per turn, from AGENT_HOOKS_MAX_STOP_BLOCKS. */
  maxStopBlocks?: number;
  /** Suspend conversations idle longer than this many ms, 0 for off. */
  idleSuspendMs: number;
  /** How often the idle sweep runs (ms). */
  idleSweepIntervalMs: number;
  /** Default retention for unfiled conversations, in ms; 0 keeps them. */
  retentionMaxAgeMs: number;
  /** How often the retention reap runs (ms), defaulting to 6h. */
  retentionSweepIntervalMs: number;
  /** Hard per-command exec timeout (ms) after which a runaway shell command is aborted; 0 = off. */
  commandTimeoutMs: number;
  /** Dead-on-arrival run watchdog (ms): a run with no ACP activity within this window ends
   *  with a RUN_ERROR; 0 = off. */
  firstActivityTimeoutMs: number;
  // Sandbox cold-start budget (ms) for setup and pod waits; 0 = off.
  workspaceWaitMs: number;
  /** Liveness probe cadence (ms) at which an active run checks the agent process is alive,
   *  force-terminating only when it has died; 0 = off. */
  livenessProbeMs: number;
  /** OpenTelemetry metrics exported over OTLP, off by default. */
  observability: {
    enabled: boolean;
    /** deployment.environment resource attribute (e.g. "dev", "prod"). */
    environment?: string;
    /** Raw JSON of the per-model price table (USD per 1M tokens); empty means tokens are
     *  counted and cost omitted. */
    pricingJson: string;
  };
}

export interface AgentHostConfigExtra {
  /** Skip real Sandbox provisioning (local UI testing with the dummy agent). */
  fakeWorkspace: boolean;
}

export function configFromEnv(): AgentHostConfig & AgentHostConfigExtra {
  const catalog = catalogFromEnv();
  // GOOSE_BIN=fake runs the bundled dummy ACP agent (no model, no AWS).
  const useFakeAgent = process.env.GOOSE_BIN === "fake";
  const fakeAgentPath = new URL("./fakeAgent.js", import.meta.url).pathname;
    // The agent and the workspace are separate choices: GOOSE_BIN=fake picks a deterministic
    // agent, while the workspace is faked only out of a cluster (or with FAKE_WORKSPACE=1).
    const inCluster = process.env.KUBERNETES_SERVICE_HOST !== undefined;
    const fakeWorkspace =
      process.env.FAKE_WORKSPACE === "1" || (useFakeAgent && !inCluster);
  // Outside a cluster the /var/lib paths are not writable, so default to an OS temp dir.
  const defaultStatePath = fakeWorkspace
    ? join(tmpdir(), "agent-host", "conversations")
    : "/var/lib/agent-host/conversations";
  const defaultScratchPath = fakeWorkspace ? join(tmpdir(), "agent-scratch") : "/var/lib/agent-scratch";
  return {
    port: Number(process.env.PORT ?? 8080),
    namespace: process.env.NAMESPACE ?? "scooter",
    workspaceImage: process.env.WORKSPACE_IMAGE ?? "agent-workspace-os:latest",
    // An ephemeral per-pod cache of the conversations this pod serves, never the durable
    // record; STATE_PATH is the older name, still honored.
    localStatePath: process.env.LOCAL_STATE_PATH ?? process.env.STATE_PATH ?? defaultStatePath,
    scratchPath: process.env.SCRATCH_PATH ?? defaultScratchPath,
    // Defaults to suspending after 30 min idle with a sweep every minute, and 0 disables.
    idleSuspendMs: Number(process.env.IDLE_SUSPEND_MS ?? 30 * 60 * 1000),
    idleSweepIntervalMs: Number(process.env.IDLE_SWEEP_INTERVAL_MS ?? 60 * 1000),
    // Unfiled conversations are kept by default.
    retentionMaxAgeMs: Number(process.env.RETENTION_MAX_AGE_MS ?? 0),
    retentionSweepIntervalMs: Number(process.env.RETENTION_SWEEP_INTERVAL_MS ?? 6 * 60 * 60 * 1000),
    // Hard per-command exec timeout, defaulting to 5 min, with COMMAND_TIMEOUT_MS=0 disabling it.
    commandTimeoutMs: Number(process.env.COMMAND_TIMEOUT_MS ?? 5 * 60 * 1000),
    // Dead-on-arrival run watchdog; FIRST_ACTIVITY_TIMEOUT_MS=0 disables.
    firstActivityTimeoutMs: Number(process.env.FIRST_ACTIVITY_TIMEOUT_MS ?? 60 * 1000),
    // Sandbox cold-start budget; WORKSPACE_WAIT_MS=0 disables.
    workspaceWaitMs: Number(process.env.WORKSPACE_WAIT_MS ?? 5 * 60 * 1000),
    livenessProbeMs: Number(process.env.AGENT_LIVENESS_PROBE_MS ?? 30 * 1000),
    fakeWorkspace,
    // The default model and the offered ids are derived from the catalog.
    modelCatalog: catalog,
    model: catalog.defaultId,
    availableModels: availableIds(catalog),
    agentName: process.env.AGENT_NAME ?? "Scooter",
    skillsDir: process.env.SKILLS_DIR ?? "/etc/scooter/skills",
    themesDir: process.env.THEMES_DIR ?? "/etc/scooter/themes",
    blockingTools: parseBlockingTools(process.env.BLOCKING_TOOLS_JSON, (m) => hostLog.warn(m)),
    sensitiveTools: parseSensitiveTools(process.env.SENSITIVE_TOOLS_JSON, (m) => hostLog.warn(m)),
    gatedCardKinds: parseGatedCardKinds(process.env.GATED_CARD_KINDS_JSON),
    hooks: parseHooks(process.env.AGENT_HOOKS_JSON, (m) => hostLog.warn(m)),
    skillProviders: parseSkillProviders(process.env.SKILL_PROVIDERS_JSON, (m) => hostLog.warn(m)),
    maxStopBlocks: Number(process.env.AGENT_HOOKS_MAX_STOP_BLOCKS ?? "") || 3,
    observability: {
      // Off unless OTEL_METRICS_ENABLED=1; the OTLP endpoint comes from the standard
      // OTEL_EXPORTER_OTLP_* env.
      enabled: process.env.OTEL_METRICS_ENABLED === "1",
      environment: process.env.OTEL_DEPLOYMENT_ENVIRONMENT || undefined,
      pricingJson: readPricing(),
    },
    agent: useFakeAgent
      ? { command: process.execPath, args: [fakeAgentPath], env: {}, fake: true }
      : {
          command: process.env.GOOSE_BIN ?? "goose",
          args: ["acp"],
          env: bedrockEnv(),
        },
  };
}

/** The per-model price table JSON, inline (AGENT_PRICING_JSON) or from a mounted file
 *  (AGENT_PRICING_FILE); empty when neither is set or the file is unreadable. */
function readPricing(): string {
  if (process.env.AGENT_PRICING_JSON) return process.env.AGENT_PRICING_JSON;
  const file = process.env.AGENT_PRICING_FILE;
  if (file) {
    try {
      return readFileSync(file, "utf8");
    } catch (e) {
      // Cost metrics are best-effort, but an explicitly set AGENT_PRICING_FILE that cannot be
      // read is a misconfiguration, so log it as an error.
      // eslint-disable-next-line no-console
      hostLog.errorWith("AGENT_PRICING_FILE unreadable; cost metrics DISABLED (misconfig?)", e, { file });
    }
  }
  return "";
}

/** Parse the price table, tolerating an empty/invalid value (cost just omitted). */
function safeParsePrices(json: string) {
  if (!json.trim()) return {};
  try {
    return parsePriceTable(json);
  } catch (e) {
    // Malformed pricing JSON is an explicit-config failure, so log it as an error.
    // eslint-disable-next-line no-console
    hostLog.errorWith("invalid pricing JSON; cost metrics DISABLED (misconfig?)", e);
    return {};
  }
}

/** Resolve the model for a conversation: an explicit pick if it is an offered model, else
 *  the configured default. */
export function resolveModel(
  requested: string | undefined,
  config: Pick<AgentHostConfig, "model" | "availableModels">,
): string | undefined {
  if (requested && (config.availableModels.includes(requested) || requested === config.model)) {
    return requested;
  }
  return config.model;
}

/** The model the in-pod floor provider (goose / the SDK) launches with: the conversation's
 *  pick when that provider serves it, else the provider's own default. With no catalog
 *  hints this is plain resolveModel. Why: issue #897, a BYOC-only id handed to goose. */
export function resolveFloorModel(
  requested: string | undefined,
  config: Pick<AgentHostConfig, "model" | "availableModels" | "modelCatalog">,
  tag: string,
  conversationId?: string,
): string | undefined {
  const cat = config.modelCatalog;
  // A catalog with no group for this provider says nothing about what it serves, so keep the
  // pick (the fake e2e stack's catalog tags only byoc/claude-code yet runs the goose path).
  const listsTag = cat?.models.some((m) => m.providers.includes(tag) || m.defaultFor.includes(tag));
  if (!cat || !listsTag) return resolveModel(requested, config);
  if (requested && modelAllowedFor(cat, requested, tag)) return requested;
  return defaultFor(cat, tag, conversationId) ?? resolveModel(undefined, config);
}

/** An unset conversation's model; connected BYOC outranks the floor. */
export async function resolveUnsetDefault(
  config: Pick<AgentHostConfig, "model" | "availableModels" | "modelCatalog"> & { fakeWorkspace?: boolean },
  byocConnected: ((owner: string) => Promise<boolean>) | undefined,
  owner: string | undefined,
  conversationId: string | undefined,
): Promise<{ model: string | undefined; provider: string | undefined }> {
  const cat = config.modelCatalog;
  const offersByoc = cat?.models.some((m) => m.providers.includes("byoc"));
  if (cat && offersByoc && owner && byocConnected && (await byocConnected(owner))) {
    return { model: defaultFor(cat, "byoc", conversationId), provider: "byoc" };
  }
  const tag = floorTagOf(config);
  const model = resolveFloorModel(undefined, config, tag, conversationId);
  // An untagged floor names no group, so the UI keeps its own guess.
  const tagged = cat?.models.some((m) => m.id === model && m.providers.includes(tag));
  return { model, provider: tagged ? tag : undefined };
}

/** The catalog tag of the in-pod floor provider, from GOOSE_PROVIDER: the in-cluster Claude
 *  SDK is "claude-code", goose's GitHub Copilot provider is "copilot" (Copilot's own model
 *  ids, a separate namespace from Bedrock's), and every other goose provider is "goose". */
export function floorTagOf(
  config: { fakeWorkspace?: boolean },
  env: NodeJS.ProcessEnv = process.env,
): "claude-code" | "copilot" | "goose" {
  if (config.fakeWorkspace) return "goose";
  if (env.GOOSE_PROVIDER === "claude-code") return "claude-code";
  if (env.GOOSE_PROVIDER === "github_copilot") return "copilot";
  return "goose";
}

/** Owners whose fake workspace starts slowly when FAKE_WORKSPACE_COLD_MS is set (e2e). */
export const COLD_POD_OWNER_PREFIX = "cold-pod-";

/** No-op provisioner for local UI testing (no cluster); `coldMs` says how long a
 *  conversation's workspace takes to come up, 0 for at once. */
export function createNoopProvisioner(coldMs: (threadId: string) => number = () => 0): WorkspaceProvisioner {
  const startUp = async (threadId: string) => {
    const ms = coldMs(threadId);
    if (ms > 0) await new Promise((r) => setTimeout(r, ms));
  };
  return {
    refFor(id) {
      return { name: `fake-${id}`, namespace: "local" };
    },
    async create(id, threadId) {
      await startUp(threadId ?? id);
      return { name: `fake-${id}`, namespace: "local" };
    },
    async suspend() {},
    async resume(ref, threadId) {
      if (threadId) await startUp(threadId);
      return ref;
    },
    async destroy() {},
  };
}

/** DSN for the shared Postgres holding the webhooks conversation_map, from WEBHOOKS_DB_DSN
 *  or the WEBHOOKS_DB_* components; empty when no DB is configured. */
function webhooksResourceDsn(): string {
  const explicit = process.env.WEBHOOKS_DB_DSN;
  if (explicit) return explicit;
  const pw = process.env.WEBHOOKS_DB_PASSWORD;
  if (!pw) return "";
  const host = process.env.WEBHOOKS_DB_HOST ?? "agent-shared-db";
  const port = process.env.WEBHOOKS_DB_PORT ?? "5432";
  const name = process.env.WEBHOOKS_DB_NAME ?? "webhooks";
  const user = process.env.WEBHOOKS_DB_USER ?? "webhooks";
  return `postgresql://${user}:${encodeURIComponent(pw)}@${host}:${port}/${name}`;
}

/** DSN for the BYOC database, where agent-host writes the byoc.remote_agents liveness badge
 *  alongside byoc-controller; not derived from the webhooks DSN. */
function byocResourceDsn(): string {
  const explicit = process.env.BYOC_DB_DSN;
  if (explicit) return explicit;
  const pw = process.env.BYOC_DB_PASSWORD;
  if (!pw) return "";
  const host = process.env.BYOC_DB_HOST ?? "agent-shared-db";
  const port = process.env.BYOC_DB_PORT ?? "5432";
  const name = process.env.BYOC_DB_NAME ?? "byoc";
  const user = process.env.BYOC_DB_USER ?? "byoc";
  return `postgresql://${user}:${encodeURIComponent(pw)}@${host}:${port}/${name}`;
}

/** DSN for the agent_host database (the tables agent-host owns), independent of the
 *  webhooks DSN so agent-host's own state does not disappear when webhooks is disabled. */
function agentHostResourceDsn(): string {
  return agentHostDsnFromEnv();
}

/** Parse an optional static id->email map from AUTH_SUB_EMAIL_MAP ("sub=email" pairs,
 *  comma or semicolon separated). */
function parseIdentityMap(raw: string | undefined): Record<string, string> | undefined {
  if (!raw) return undefined;
  const out: Record<string, string> = {};
  for (const pair of raw.split(/[;,]/)) {
    const i = pair.indexOf("=");
    if (i <= 0) continue;
    const k = pair.slice(0, i).trim();
    const v = pair.slice(i + 1).trim();
    if (k && v) out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

/** Drain a conversation's event stream into an array, returning what was read on a read error. */
async function collectEventsSafe(it: AsyncIterable<AguiEvent>): Promise<AguiEvent[]> {
  const out: AguiEvent[] = [];
  try {
    for await (const e of it) out.push(e);
  } catch {
    /* a partial read is fine */
  }
  return out;
}

/** Env vars always forwarded from the agent-host to goose: provider/model selection, AWS
 *  credentials (including the IRSA vars the EKS pod-identity webhook injects), and Ollama. */
export const GOOSE_ENV_ALLOWLIST: readonly string[] = [
  "GOOSE_PROVIDER", "GOOSE_MODEL", "GOOSE_CONTEXT_LIMIT",
  "AWS_PROFILE", "AWS_REGION", "AWS_DEFAULT_REGION",
  "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN",
  // IRSA (EKS pod identity) — the credential source in-cluster.
  "AWS_ROLE_ARN", "AWS_WEB_IDENTITY_TOKEN_FILE", "AWS_STS_REGIONAL_ENDPOINTS",
  "AWS_ROLE_SESSION_NAME",
  // Ollama: GOOSE_PROVIDER=ollama + OLLAMA_HOST points goose at it.
  "OLLAMA_HOST",
  // GitHub Copilot: GOOSE_PROVIDER=github_copilot + the GitHub token goose exchanges for a
  // Copilot API token (cached under the pod's $HOME); HOST/TOKEN_URL for GitHub Enterprise.
  "GITHUB_COPILOT_TOKEN", "GITHUB_COPILOT_HOST", "GITHUB_COPILOT_TOKEN_URL",
];

/** goose's pod-level env: the allowlist plus the deployer's extra names from
 *  AGENT_ENV_PASSTHROUGH (comma or whitespace separated), each copied only when set. */
export function bedrockEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const extra = (env.AGENT_ENV_PASSTHROUGH ?? "").split(/[\s,]+/).filter(Boolean);
  const out: Record<string, string> = {};
  for (const k of [...GOOSE_ENV_ALLOWLIST, ...extra]) {
    if (env[k]) out[k] = env[k]!;
  }
  // Auto-compaction threshold (fraction of the context window, 0.0 disables), set
  // explicitly so it is visible per deploy and cannot drift with goose versions.
  out.GOOSE_AUTO_COMPACT_THRESHOLD = env.GOOSE_AUTO_COMPACT_THRESHOLD ?? "0.8";
  return out;
}

/** goose's launch env for one conversation: the pod-level env plus the resolved model and
 *  that model's declared context window. A pod-level GOOSE_CONTEXT_LIMIT wins over the
 *  per-model value, and with neither goose falls back to its own model table. */
export function gooseLaunchEnv(
  base: Record<string, string>,
  catalog: ModelCatalog,
  model: string | undefined,
): Record<string, string> {
  const limit = contextLimitOf(catalog, model);
  return {
    ...base,
    ...(model ? { GOOSE_MODEL: model } : {}),
    ...(limit !== undefined && !base.GOOSE_CONTEXT_LIMIT ? { GOOSE_CONTEXT_LIMIT: String(limit) } : {}),
  };
}

/** The agent's per-conversation identity env: USER/LOGNAME become its OTel user.name, and
 *  OTEL_RESOURCE_ATTRIBUTES gains Scooter's namespace and the Langfuse user and session after
 *  any existing value. */
export function agentIdentityEnv(
  user: string,
  conversationId: string,
  existingAttrs: string | undefined,
): Record<string, string> {
  // goose's Rust SDK does not percent-decode, so escape only what splits the list.
  const attrs = [
    // Overrides the agent's own namespace; service.name is unchanged.
    ["service.namespace", "scooter"],
    ["user.id", user],
    ["langfuse.user.id", user],
    ["langfuse.session.id", conversationId],
  ].map(([k, v]) => `${k}=${v!.replace(/[%,]/g, encodeURIComponent)}`);
  return {
    USER: user,
    LOGNAME: user,
    OTEL_RESOURCE_ATTRIBUTES: [existingAttrs, ...attrs].filter(Boolean).join(","),
  };
}

/** Wall-clock budget for the startup hydrate (see hydrateWithRetry). */
export const HYDRATE_BUDGET_MS = 60_000;

/** Hydrate at startup, retrying until a wall-clock budget expires, since a cold Postgres
 *  must not be read as a broken one. */
export async function hydrateWithRetry(
  hydrate: () => Promise<void>,
  log: Pick<Logger, "warn" | "errorWith">,
  opts: {
    budgetMs?: number;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
  } = {},
): Promise<void> {
  const budgetMs = opts.budgetMs ?? HYDRATE_BUDGET_MS;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const started = now();
  for (let attempt = 1; ; attempt++) {
    try {
      await hydrate();
      return;
    } catch (err) {
      const elapsed = now() - started;
      // A schema older than the code will not fix itself by waiting: fail now, and say why.
      if (isSchemaMismatch(err)) {
        const mismatch = asSchemaMismatch(err);
        log.errorWith(
          "hydrate failed: database schema is behind this build; refusing to serve",
          mismatch,
          { attempts: attempt, waited_ms: elapsed, hint: mismatch.hint, ...mismatch.detail },
        );
        throw mismatch;
      }
      // Cap the backoff so the tail of the budget is not spent asleep.
      const delay = Math.min(250 * 2 ** (attempt - 1), 5_000);
      if (elapsed + delay >= budgetMs) {
        log.errorWith(
          "hydrate failed; cannot read the conversation source of truth, refusing to serve on a stale view",
          err,
          { attempts: attempt, waited_ms: elapsed, budget_ms: budgetMs },
        );
        throw err;
      }
      log.warn("hydrate attempt failed; retrying", {
        attempt,
        waited_ms: elapsed,
        budget_ms: budgetMs,
        retry_in_ms: delay,
        error: formatError(err),
      });
      await sleep(delay);
    }
  }
}

export async function main(
  config: AgentHostConfig & Partial<AgentHostConfigExtra> = configFromEnv(),
): Promise<() => Promise<void>> {
  // Per-conversation service origins (<label>.<WORKSPACE_DOMAIN>); undefined keeps /c/<id>/.
  const workspaceOrigins = workspaceOriginsFromEnv();
  const workspaceUserNamespace = process.env.WORKSPACE_USER_NAMESPACE === "1";
  // Fail fast: an unconfined workspace's SYS_ADMIN is node root.
  if (!config.fakeWorkspace) {
    await checkWorkspaceConfinement({
      userNamespace: workspaceUserNamespace,
      allowUnconfined: process.env.WORKSPACE_ALLOW_UNCONFINED === "1",
      serverVersion: () => defaultKubeConfig().makeApiClient(VersionApi).getCode(),
    });
  }
  // The provisioner: noop for a fake workspace (which has no CR to size), else the k8s
  // provisioner, kept typed because it also exposes the size ops.
  const k8sProvisioner: K8sProvisioner | null = config.fakeWorkspace
    ? null
    : createK8sProvisioner({
        namespace: config.namespace,
        workspaceImage: config.workspaceImage,
        // imagePullPolicy for the workspace pod; WORKSPACE_PULL_POLICY=IfNotPresent on a
        // side-loaded local cluster.
        workspacePullPolicy:
          (process.env.WORKSPACE_PULL_POLICY as "Always" | "IfNotPresent" | "Never") || undefined,
        // The workspace is the NixOS systemd-PID-1 image, so provision SYS_ADMIN + tmpfs
        // /run,/tmp.
        systemdImage: true,
        // RuntimeClass for the workspace pod (WORKSPACE_RUNTIME_CLASS, e.g. "crun"); a
        // cgroup-delegating runtime lets systemd PID 1 run non-privileged in a private
        // cgroup namespace.
        workspaceRuntimeClass: process.env.WORKSPACE_RUNTIME_CLASS || undefined,
        volumeClaims: parseVolumeClaims(process.env.WORKSPACE_VOLUME_CLAIMS),
        // WORKSPACE_USER_NAMESPACE=1 runs the workspace in its own user namespace with an unmasked /proc.
        workspaceUserNamespace,
        // WORKSPACE_UPDATE_POLICY=immediate replaces a running pod on a template change.
        updatePolicy: process.env.WORKSPACE_UPDATE_POLICY === "immediate" ? "immediate" : "deferred",
        // WORKSPACE_RESOURCES is a JSON {requests,limits} override of the provisioner's
        // Guaranteed 2cpu/4Gi default.
        workspaceResources: process.env.WORKSPACE_RESOURCES
          ? (JSON.parse(process.env.WORKSPACE_RESOURCES) as {
              requests?: { cpu?: string; memory?: string };
              limits?: { cpu?: string; memory?: string };
            })
          : undefined,
        // A disk-backed PVC upper for the overlay Nix store at /nix/.scooter-rw, persisting
        // runtime nix builds across suspend/resume; WORKSPACE_OVERLAY_STORE=0 opts out.
        overlayStore: (process.env.WORKSPACE_OVERLAY_STORE || "1") !== "0",
        overlayStorage: process.env.WORKSPACE_OVERLAY_STORAGE || undefined,
        // Warm overlay pool: reserve a pooled PV before each start.
        warmStore: process.env.WARM_STORE_URL
          ? {
              reserve: createWarmStoreReserver({
                url: process.env.WARM_STORE_URL,
                tokenPath: process.env.WARM_STORE_TOKEN_PATH || undefined,
                timeoutMs: Number(process.env.WARM_STORE_RESERVE_TIMEOUT_MS) || undefined,
              }),
              storageClass: process.env.WARM_STORE_STORAGE_CLASS || undefined,
            }
          : undefined,
        // Deployment-supplied tool injection: SCOOTER_CONFIGMAP, SCOOTER_TOKEN_AUDIENCES
        // (CSV) and SCOOTER_ENV (JSON, or k=v;k=v).
        scooterConfigMap: process.env.SCOOTER_CONFIGMAP || undefined,
        // A consumer patch deep-merged onto each generated Sandbox, read fresh at create time.
        manifestOverlayConfigMap: process.env.WORKSPACE_MANIFEST_OVERLAY_CONFIGMAP || undefined,
        // A ConfigMap of deployment config files mounted as a flat dir at
        // /etc/scooter/config, so multi-line config survives the controller's
        // newline mangling.
        configFilesConfigMap: process.env.SCOOTER_CONFIG_FILES_CONFIGMAP || undefined,
        extraTokenAudiences: (process.env.SCOOTER_TOKEN_AUDIENCES || "")
          .split(",").map((s) => s.trim()).filter(Boolean),
        extraEnv: parseScooterEnv(process.env.SCOOTER_ENV),
        // Public chat UI base URL, from which each workspace gets its own CONVERSATION_URL.
        publicUrl: process.env.PUBLIC_URL || undefined,
        workspaceOrigins,
        // The deployment's named size catalog and default preset, for the resize tools and
        // the UI picker.
        sizePresetsJson: process.env.WORKSPACE_SIZES_JSON || undefined,
        defaultSizeName: process.env.WORKSPACE_DEFAULT_SIZE_NAME || undefined,
      });
  // Bound once the session manager exists; the cold-pod hold keys on the owner.
  let ownerOf: (threadId: string) => string | undefined = () => undefined;
  const coldPodMs = Number(process.env.FAKE_WORKSPACE_COLD_MS) || 0;
  const provisioner =
    k8sProvisioner ??
    createNoopProvisioner((threadId) =>
      coldPodMs > 0 && ownerOf(threadId)?.startsWith(COLD_POD_OWNER_PREFIX) ? coldPodMs : 0,
    );
  // A noop provisioner creates no workspace and every turn hangs, so say which one was
  // selected at boot.
  hostLog.info("workspace provisioner selected", {
    provisioner: config.fakeWorkspace ? "noop" : "k8s",
    fake_sandbox: config.fakeWorkspace,
    in_cluster: process.env.KUBERNETES_SERVICE_HOST !== undefined,
  });
  // Disable goose's host-side built-ins; fatal on a real deployment.
  ensureGooseConfig(process.env.HOME, { fatal: !config.fakeWorkspace });
  // The event log lives in Postgres and the file store keeps what is still on the state
  // volume (assets, goose state); without a DSN the event log is unavailable rather than
  // silently written to an emptyDir.
  const localStore = createFileConversationStore(config.localStatePath);
  // The append fence's claim source, late-bound because the ownership tracker is built
  // further down and nothing appends before boot finishes.
  let observedGeneration: ((id: SessionId) => number | undefined) | undefined;
  // Late-bound: the tracker and session manager are built later.
  let onAppendFenced: ((id: SessionId) => void) | undefined;
  const podName = process.env.POD_NAME;
  // Single-replica (no POD_NAME) has no second writer to fence against.
  const rowFence: AppendFence | undefined = podName
    ? { pod: podName, generation: (id) => observedGeneration?.(id) }
    : undefined;
  const eventStore = agentHostResourceDsn()
    ? createPgEventStore({
        dsn: agentHostResourceDsn(),
        fence: rowFence,
        onFenced: (id) => onAppendFenced?.(id),
      })
    : undefined;
  hostLog.info("conversation event log", { backend: eventStore ? "postgres" : "none" });
  const fileStore: ConversationStore = eventStore
    ? withPgEvents(localStore, eventStore)
    : localStore;

  // Linked resources come from Postgres when a DSN is configured, with the file store as
  // the read-through source so links still only on disk keep showing.
  const sharedDsn = webhooksResourceDsn();
  const agentHostDsn = agentHostResourceDsn();
  // agent_host stores share one pool to bound this pod's connections.
  const agentHostPool = agentHostDsn
    ? createPgPool("agentHost", { connectionString: agentHostDsn, max: 8 })
    : undefined;
  const agentHostDb = agentHostPool ? drizzle(agentHostPool) : undefined;
  const linkStore = sharedDsn
    ? createPgLinkStore({
        dsn: sharedDsn,
        legacy: fileStore.listLinks
          ? { listLinks: (id) => fileStore.listLinks!(id) }
          : undefined,
        typeAliases: parseLinkTypeAliases(process.env.LINK_TYPE_ALIASES_JSON, (m) => hostLog.warn(m)),
      })
    : undefined;
  hostLog.info("link store selected", { backend: linkStore ? "postgres" : "file" });

  // Conversation metadata (the sidebar list and what hydrate rebuilds from) lives in the
  // agent_host database, seeded from the file store when the table is empty.
  const metaStore = agentHostDsn
    ? createPgMetaStore({
        db: agentHostDb,
        legacy: fileStore.listConversations
          ? { listConversations: () => fileStore.listConversations!() }
          : undefined,
      })
    : undefined;
  hostLog.info("conversation metadata store selected", { backend: metaStore ? "postgres" : "file" });
  // The sidebar's "!" state, only when a contrib provides the awaiting-input database.
  const awaitingDsn = awaitingInputDsnFromEnv();
  const awaitingInput = awaitingDsn ? createPgAwaitingInputStore({ dsn: awaitingDsn }) : undefined;
  hostLog.info("awaiting-input store selected", { backend: awaitingInput ? "postgres" : "none" });

  // Decorate rather than replace the file store, delegating everything else through the
  // original since several of its methods call siblings via `this`; saveMeta writes both
  // Postgres (authoritative) and the file copy.
  const overrides: Partial<ConversationStore> = {
    ...(linkStore
      ? {
          addLink: (id: SessionId, link: ConversationLink) => linkStore.addLink(id, link),
          listLinks: (id: SessionId) => linkStore.listLinks(id),
        }
      : {}),
    ...(metaStore
      ? {
          saveMeta: async (meta) => {
            await metaStore.saveMeta(meta);
            await fileStore.saveMeta?.(meta);
          },
          touchActivity: (id: SessionId, at: number, web?: { service?: string }) => metaStore.touchActivity(id, at, web),
          readWebActivity: (id: SessionId) => metaStore.readWebActivity(id),
          readLastActivity: (id: SessionId) => metaStore.readLastActivity(id),
          readRouterMeta: (id: SessionId) => metaStore.readRouterMeta(id),
          readLifetimes: (ids: SessionId[]) => metaStore.readLifetimes(ids),
          setVisibility: (id: SessionId, v: Visibility) => metaStore.setVisibility(id, v),
          seal: (id: SessionId, reason: string, at: number) => metaStore.seal(id, reason, at),
          setOneshot: (id: SessionId) => metaStore.setOneshot(id),
          readAccess: (id: SessionId) => metaStore.readAccess(id),
          listConversations: () => metaStore.listConversations(),
          readMeta: (id: SessionId) => metaStore.readMeta(id),
          listByWorkspaceRef: (name: string) => metaStore.listByWorkspaceRef(name),
          listUnrecorded: () => metaStore.listUnrecorded(),
          removeConversation: async (id: SessionId) => {
            await metaStore.removeConversation(id);
            await fileStore.removeConversation?.(id);
            // withPgEvents leaves the event rows to this caller (#683).
            await eventStore?.removeConversation(id);
            // Its links and hidden vars live in the webhooks database, beyond any foreign key.
            await linkStore?.deleteByConversation(id);
            // Outside any foreign key; best-effort, and set already logs.
            await awaitingInput?.set(id, null).catch(() => undefined);
          },
        }
      : {}),
  };
  const store: ConversationStore =
    Object.keys(overrides).length > 0
      ? new Proxy(fileStore, {
          get(target, prop, receiver) {
            const override = overrides[prop as keyof ConversationStore];
            if (override) return override;
            const value = Reflect.get(target, prop, receiver);
            return typeof value === "function" ? value.bind(target) : value;
          },
        })
      : fileStore;
  // Mirror run boundaries onto the conversations row for the sidebar's active/unread dot. Hooked on
  // durable appends so synthetic terminals (dangling-run settle, hand-off close) clear it too.
  if (metaStore) {
    store.onAppend?.((id, { event }) => {
      const at = typeof event.ts === "number" ? event.ts : Date.now();
      if (event.type === "RUN_STARTED") void metaStore.setRunState(id, true, at);
      // An interrupt (awaiting approval) ends the turn too: the agent is waiting on the user.
      else if (event.type === "RUN_FINISHED" || event.type === "RUN_ERROR") void metaStore.setRunState(id, false, at);
    });
  }
  if (awaitingInput) {
    // A pending interrupt (a question or an approval) shows as "!" until every one is settled.
    const syncAwaiting = createAwaitingInputSync({
      store: awaitingInput,
      readEvents: async (id) => {
        const events: AguiEvent[] = [];
        for await (const e of store.readEvents(id)) events.push(e);
        return events;
      },
    });
    store.onAppend?.((id, { event }) => {
      if (changesAwaiting(event)) void syncAwaiting(id);
    });
  }
  // Fallback target discovery from the webhooks conversation_map when a conversation's link
  // has no structured `ref`, wired only when a DSN is available.
  const webhooksDsn = webhooksResourceDsn();
  const resourceLookup = webhooksDsn ? createResourceLookup({ dsn: webhooksDsn }) : undefined;
  const notifyAwaitingInput = createAwaitingInputNotifier({
    targets: parseAwaitingInputNotify(process.env.AWAITING_INPUT_NOTIFY_JSON),
    broker: async () => {
      const url = (process.env.BROKER_URL ?? "").replace(/\/$/, "");
      return url ? { url, headers: await sharedBrokerAuthHeaders() } : null;
    },
    listLinks: async (id) => (await store.listLinks?.(id)) ?? [],
    resourceLookup,
    publicUrl: process.env.PUBLIC_URL || undefined,
  });
  if (notifyAwaitingInput) store.onAppend?.((id, { event }) => void notifyAwaitingInput(id, event));
  // Image/media assets: metadata in Postgres and bytes on the assets PVC (ASSETS_PATH, else
  // LOCAL_STATE_PATH), or PVC-only without a DSN.
  const assetsPath = process.env.ASSETS_PATH ?? config.localStatePath;
  const assetCaps = {
    maxBytes: Number(process.env.ASSET_MAX_BYTES) || undefined,
    videoMaxBytes: Number(process.env.ASSET_VIDEO_MAX_BYTES) || undefined,
  };
  // withStaging lets the bridge reference an agent-produced image before its write lands.
  const assets = withStaging(
    agentHostResourceDsn()
      ? createHybridAssetStore({ dsn: agentHostResourceDsn(), db: agentHostDb, bytesRoot: assetsPath, ...assetCaps })
      : createPvcAssetStore({ root: assetsPath, ...assetCaps }),
    { maxBytes: assetCaps.maxBytes },
  );
  hostLog.info("asset store", {
    backend: agentHostResourceDsn() ? "hybrid (pg+pvc)" : "pvc-only",
    path: assetsPath,
  });
  // Per-file cap for materialized (non-image) uploads, separate from ASSET_MAX_BYTES since
  // files go straight into the workspace.
  const uploadLimits = uploadLimitsFromEnv();
  const fileMaxBytes = uploadLimits.maxFileBytes;
  const server = createAguiServer();
  // The privileged /agui `owner` field is honored only for the trusted webhooks caller,
  // whose SA token is verified via k8s TokenReview.
  // Shared with POST /conversations, which honors the same body `owner`.
  const ownerVerifier = createWebhooksCallerVerifier({
    expectedServiceAccount: process.env.WEBHOOKS_SERVICE_ACCOUNT,
    audience: process.env.WEBHOOKS_TOKEN_AUDIENCE || "agent-host",
  });
  server.useOwnerVerifier(ownerVerifier);
  // Services that may reach any conversation; broader than who may set owners.
  const conversationServiceVerifier = createWebhooksCallerVerifier({
    expectedServiceAccount: process.env.CONVERSATION_SERVICE_ACCOUNTS ?? process.env.WEBHOOKS_SERVICE_ACCOUNT,
    audience: process.env.WEBHOOKS_TOKEN_AUDIENCE || "agent-host",
  });
  // Only the broker may link a forge account to a user.
  const brokerVerifier = createWebhooksCallerVerifier({
    expectedServiceAccount: process.env.BROKER_SERVICE_ACCOUNT,
    audience: process.env.WEBHOOKS_TOKEN_AUDIENCE || "agent-host",
  });

  // Bring-your-own-Claude is gated on REMOTE_AGENT_JOIN_SECRET; absent means no route and no
  // remote provider.
  const remoteAgentJoinSecret = process.env.REMOTE_AGENT_JOIN_SECRET;
  // The BYOC controller's in-cluster base URL, through which ownership resolution, every ACP
  // frame and the one-liner's session mint go; empty means no BYO path.
  const byocControllerUrl = (process.env.BYOC_CONTROLLER_URL ?? "").trim();
  // Durable online/offline binding on the shared Postgres so the "Connected" badge is correct
  // across replicas; absent DSN means in-memory only.
  const remoteAgentDsn = byocResourceDsn();
  const remoteAgentStore =
    remoteAgentJoinSecret && remoteAgentDsn ? createPgRemoteAgentStore({ dsn: remoteAgentDsn }) : undefined;
  const remoteAgentRegistry = remoteAgentJoinSecret
    ? createRemoteAgentRegistry({
        // Fire-and-forget DB persistence on connect/disconnect (best-effort).
        onOnline: remoteAgentStore ? (owner) => void remoteAgentStore.markOnline(owner) : undefined,
        onOffline: remoteAgentStore ? (owner) => void remoteAgentStore.markOffline(owner) : undefined,
      })
    : undefined;
  // The Settings "Connect your Claude agent" backing (mint one-liner + connected badge), only
  // when BYO is enabled.
  const remoteAgentUi =
    remoteAgentRegistry && remoteAgentJoinSecret
      ? createRemoteAgentUi({
          joinSecret: remoteAgentJoinSecret,
          // The session is minted in-cluster (controllerUrl) and the container connects to the
          // public ingress (publicByocUrl).
          controllerUrl: byocControllerUrl,
          publicByocUrl: process.env.BYOC_PUBLIC_URL || undefined,
          // The badge reads the controller, the only component that knows whether a container
          // is attached.
          statusAsync: async (owner: string) => {
            const offline = { connected: false, lastAuthFailure: null };
            if (!byocControllerUrl) return offline;
            try {
              const res = await fetch(
                `${byocControllerUrl.replace(/\/$/, "")}/byoc/status?owner=${encodeURIComponent(owner)}`,
                { headers: { Accept: "application/json" } },
              );
              if (!res.ok) return offline;
              const body = (await res.json()) as {
                status?: string;
                lastAuthFailure?: { reason: string; at: string } | null;
              };
              return {
                // Only "connected" counts; "minted" means no container has dialled in yet.
                connected: body.status === "connected",
                // The controller's record of the owner's most recent rejected attempt, for the
                // Settings page.
                lastAuthFailure: body.lastAuthFailure ?? null,
              };
            } catch {
              return offline; // a controller blip degrades the badge, never a run
            }
          },
          image: process.env.REMOTE_AGENT_IMAGE || undefined,
        })
      : undefined;

  // Metrics, off unless OTEL_METRICS_ENABLED=1; cost needs goose's per-session token usage
  // under its $HOME.
  const metrics: MetricsSink = createMetrics({
    enabled: config.observability.enabled,
    serviceName: "agent-host",
    environment: config.observability.environment,
    prices: safeParsePrices(config.observability.pricingJson),
    usageReader:
      config.observability.enabled && !config.fakeWorkspace && process.env.HOME
        ? createGooseUsageReader({ gooseHome: process.env.HOME })
        : undefined,
  });

  const callerAuth = callerAuthFromEnv(callerVerdictReporter(metrics));
  server.useCallerAuth(callerAuth);
  hostLog.info("caller auth", { mode: callerAuth.mode });

  // A failed durable append must leave a trace, so record it as a metric an operator can
  // alert on.
  store.onAppendError?.((conversationId) => {
    metrics.persistenceError?.({ conversationId });
  });

  // Multi-replica fencing: with POD_NAME set, follow the conversations row (the store the append
  // fence checks) so this pod stops appending to a conversation reassigned away from it.
  if (podName && !agentHostDsn) {
    hostLog.warn("POD_NAME set without an agent_host DSN: no ownership source, running unfenced");
  }
  const ownership =
    podName && agentHostDsn
      ? createPgOwnershipGuard(
          podName,
          createPgAssignmentSource(agentHostListenDsnFromEnv(), agentHostPool!),
        )
      : undefined;
  // Hand the tracker's cached epoch to the append fence; undefined narrows the fence to pod
  // identity.
  observedGeneration = (id) => ownership?.guard.observedGeneration?.(id);
  // The assignment table: the agent_host.conversations row, the same store the guard and the
  // append fence read. Multi-replica without a DSN has no assignment table (see the guard above).
  const conversationRegistry =
    podName && agentHostDsn ? createPgConversationRegistry({ db: agentHostDb, fence: rowFence }) : undefined;

  const sessions = createSessionManager({
    provisioner,
    store,
    ownershipGuard: ownership?.guard,
    conversationRegistry,
    // With selfPod set, hydrate() adopts every Conversation the controller assigned to this
    // pod instead of replaying the local store.
    selfPod: podName,
    handoffGraceMs: Number(process.env.HANDOFF_GRACE_MS ?? 5_000),
    bridgeFactory: ({ conversationId, sandbox, model, pickedProvider, owner, workspaceReady, runGate }) => {
      // Exec + ACP client are connected lazily/asynchronously; the bridge is
      // created synchronously and starts the connection in start().
      const bridge = makeBridge(conversationId, sandbox, config, model, metrics, owner, pickedProvider, workspaceReady, runGate);
      // The agent names the conversation with a <title>…</title> marker; a later one renames.
      bridge.onTitle((title, rename) => sessions.setTitle(conversationId, title, { rename }));
      return bridge;
    },
    // After a revive rebuilds the bridge, re-raise any approval interrupts a rollout dropped,
    // since the request still sits pending in the broker.
    onRevived: (id) => {
      void reRaisePendingApprovals(id).catch((err) =>
        hostLog.errorWith("re-raise pending AWS interrupts failed", err, { conversation_id: id }),
      );
    },
    // Keep the pod up while a background job not yet announced as complete is still running,
    // so the idle sweep does not kill it.
    // Reconnect exec clients after a stop or restart.
    onWorkspaceCycled: (ref) => bumpWorkspaceEpoch(ref),
    hasRunningBackgroundJob: async (id) => {
      if (!jobManager) return false;
      const jobs = await jobManager.list(id as SessionId);
      for (const job of jobs) {
        if (job.notifiedAt) continue; // already announced complete
        const st = await jobManager.check(id as SessionId, job.jobId);
        if (st.state === "running") return true;
      }
      return false;
    },
  });
  ownerOf = (threadId) => sessions.get(threadId as SessionId)?.owner;
  /** The broker's key for a conversation; subagents share their root's. */
  const keyOf = (id: string): string => {
    const name = sessions.get(id as SessionId)?.sandbox.name;
    return name ? workspaceKey(name) : id;
  };

  // Set once the notification bus exists.
  let onConversationGained: ((id: string) => void) | undefined;
  // Settlement on ownership gain: the row feed always fires when a conversation moves to
  // this pod, so a stranded run gets terminated or resume-nudged there.
  if (ownership) {
    ownership.guard.onGained = (id, generation) => {
      // Load it first: the router may hand this pod one it never hydrated.
      void sessions
        .ensureReadable(id as SessionId)
        .then(() => sessions.reconcileDanglingRun(id as SessionId, generation))
        .then(() => onConversationGained?.(id))
        .catch((err) => hostLog.errorWith("ownership-gain settlement failed", err, { conversation_id: id }));
    };
    // The fence only stops writes; this stops the run itself.
    ownership.guard.onLost = (id) => {
      void sessions
        .relinquish(id as SessionId)
        .catch((err) => hostLog.errorWith("ownership-loss teardown failed", err, { conversation_id: id }));
    };
    // A refused append is authoritative: stop the run, whatever the cache says.
    onAppendFenced = (id) => {
      void sessions
        .stopFencedRun(id)
        .catch((err) => hostLog.errorWith("stopping a fenced run failed", err, { conversation_id: id }));
    };
  }

  /** Broker auth headers (the agent-host SA token), shared by the approval calls. */
  const brokerAuthHeaders = sharedBrokerAuthHeaders;

  /** The contribs that raise approvals (name -> where its verbs live on the broker), rendered
   *  by modules/platform.nix; unset or malformed means no approvals are relayed. */
  const approvalContribs: Record<string, ApprovalContrib> = (() => {
    const raw = process.env.APPROVAL_CONTRIBS_JSON;
    if (!raw || !raw.trim()) return {};
    try {
      const parsed = JSON.parse(raw) as Record<string, ApprovalContrib>;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch (e) {
      hostLog.errorWith("APPROVAL_CONTRIBS_JSON is not valid JSON; no approvals will be relayed", e as Error);
      return {};
    }
  })();

  /** On revive, ask each approval contrib with a `pendingPath` for this conversation's
   *  pending requests and re-raise an interrupt for each (idempotent by request id). */
  const reRaisePendingApprovals = async (id: string): Promise<void> => {
    const brokerUrl = (process.env.BROKER_URL ?? "").replace(/\/$/, "");
    if (!brokerUrl) return; // no broker (local/dev) — nothing to re-raise
    const bridge = sessions.get(id as SessionId)?.bridge;
    if (!bridge) return;
    const headers = await brokerAuthHeaders();
    for (const [contrib, cfg] of Object.entries(approvalContribs)) {
      if (!cfg.pendingPath) continue;
      // aws keys by workspace key; handoff and commits by conversation id.
      const pending = await fetchPendingApprovalsByKeys(
        brokerUrl, cfg.pendingPath, [keyOf(id), id], headers,
        (status) => hostLog.warn("broker pending-approvals returned a non-2xx", { conversation_id: id, contrib, status }),
      ).catch((err) => {
        // One contrib's broker being unreachable must not stop the others' re-raises.
        hostLog.warn("pending-approvals fetch failed", { conversation_id: id, contrib, error: formatError(err) });
        return [];
      });
      for (const req of pending) {
        raiseApprovalInterrupt(bridge, id, contrib, req, resolveApprovalForBroker);
      }
    }
  };

  /** POST <brokerPrefix>/{requestId}/{optionId} as the approver; the optionId is the verb. */
  const relayApproval = async (
    contrib: string,
    requestId: string,
    optionId: string,
    approver: ApproverIdentity,
    result?: Record<string, unknown>,
  ): Promise<Response> => {
    const cfg = approvalContribs[contrib];
    if (!cfg) throw new Error(`no approval routing configured for contrib '${contrib}' (APPROVAL_CONTRIBS_JSON)`);
    const prefix = cfg.brokerPrefix.replace(/\/$/, "");
    const relay = approverForBroker(approver, result);
    return fetch(`${(process.env.BROKER_URL ?? "").replace(/\/$/, "")}${prefix}/${encodeURIComponent(requestId)}/${encodeURIComponent(optionId)}`, {
      method: "POST",
      headers: { ...(await brokerAuthHeaders()), ...relay.headers },
      body: relay.body,
    });
  };

  /** Relay the user's answer to the contrib's broker half (POST
   *  <brokerPrefix>/{requestId}/{optionId}) with the approver's identity, throwing on a
   *  failed relay and feeding the failure, or the answer's `agent_message`, to the agent. */
  const resolveApprovalForBroker = async (
    sessionId: string,
    contrib: string,
    requestId: string,
    optionId: string,
    approver: ApproverIdentity,
    result?: Record<string, unknown>,
  ): Promise<void> => {
    const brokerUrl = (process.env.BROKER_URL ?? "").replace(/\/$/, "");
    if (!brokerUrl) {
      hostLog.warn("BROKER_URL unset; cannot relay approval", { contrib, request_id: requestId });
      return;
    }
    // Throws on an unrouted contrib: a security decision just went nowhere.
    const res = await relayApproval(contrib, requestId, optionId, approver, result);
    // 409: the request was already decided or replaced, so the agent has nothing to fix.
    if (res.status === 409) {
      const body = await res.text().catch(() => "");
      hostLog.info("approval answered for a request no longer awaiting one", {
        conversation_id: sessionId,
        contrib,
        request_id: requestId,
        decision: optionId,
        body: body.slice(0, 500),
      });
      return;
    }
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      // `errors` under `detail` is the shape scooter_broker_lib raises RequestError as.
      let detail = body.slice(0, 1500);
      try {
        const j = JSON.parse(body);
        const errs = j?.detail?.errors ?? j?.errors;
        if (Array.isArray(errs) && errs.length) detail = errs.join("\n");
      } catch {
        /* not JSON — use the raw body */
      }
      // Tell the agent, not just the log, since it is blocked on this answer.
      void sessions
        .prompt(
          sessionId as SessionId,
          `Your ${contrib} request was answered "${optionId}", but the broker could NOT ` +
            "complete it. Do NOT retry the request; instead, help the user fix the broker " +
            "setup, then they can answer again. Broker error:\n\n" + detail,
          undefined, undefined, undefined, undefined, undefined, "broker",
        )
        .catch((e) => hostLog.errorWith("failed to feed the approval failure to the agent", e));
      throw new Error(`broker rejected ${contrib} '${optionId}' for ${requestId}: ${res.status} ${body.slice(0, 500)}`);
    }
    // The agent is not waiting on the card, so wake it with the outcome.
    const message = approvalAgentMessage(await res.text().catch(() => ""));
    if (!message) return;
    brokerNotice(sessionId, "broker.approval.answered", message);
  };

  // Background jobs (run_background): the job's output stays on the workspace PVC, and the
  // registry of which jobs a conversation has lives in Postgres with the file registry as
  // the read-through source.
  const fileJobRegistry: JobRegistry | undefined = store.saveJob
    ? {
        saveJob: (id, job) => store.saveJob!(id, job),
        listJobs: (id) => store.listJobs!(id),
        updateJob: store.updateJob ? (id, job) => store.updateJob!(id, job) : undefined,
      }
    : undefined;
  const jobsDsn = agentHostDsn;
  // No database means no registry, since falling back to the emptyDir-backed file registry
  // would lose jobs on the next rollout.
  const jobRegistry = jobsDsn ? createPgJobStore({ db: agentHostDb, legacy: fileJobRegistry }) : undefined;
  hostLog.info("background-job registry", {
    backend: jobRegistry ? "postgres" : "none",
    ...(jobRegistry ? {} : { reason: "no agent_host DSN — background jobs are disabled" }),
  });

  // Personal skills: the per-user half of the agent's skills, authored in the settings page.
  // No database means the settings tab reports itself unconfigured and only the deployment's
  // ConfigMap skills are injected.
  const userSkillStore = agentHostDsn ? createPgUserSkillStore({ db: agentHostDb }) : undefined;
  // Per-owner memory of the extra ACP agents, durable across pods.
  const agentMemoryStore = agentHostDb ? createPgAgentMemoryStore({ db: agentHostDb }) : undefined;
  const acpAgents = acpAgentsFromEnv();
  hostLog.info("personal skills", {
    backend: userSkillStore ? "postgres" : "none",
    ...(userSkillStore ? {} : { reason: "no agent_host DSN — personal skills are disabled" }),
  });
  // Without a database, identities live only in this process.
  const identityRegistry = agentHostDsn ? createPgIdentityRegistry({ db: agentHostDb }) : createMemoryIdentityRegistry();
  const authorStore = agentHostDsn
    ? createPgAuthorStore({ db: agentHostDb })
    : createMemoryAuthorStore({ family: (id) => conversationTree(sessions, id) });
  // Without a database, held messages last until a restart.
  const heldMessages = agentHostDsn ? createPgHeldMessageStore({ db: agentHostDb }) : createMemoryHeldMessageStore();
  const privacySettings = agentHostDsn ? createPgPrivacySettingsStore({ db: agentHostDb }) : undefined;
  const automatedDefault = (() => {
    const raw = process.env.AUTOMATED_SENDERS_POLICY;
    const policy = parseAutomatedPolicy(raw);
    if (raw && !policy) hostLog.warn("AUTOMATED_SENDERS_POLICY is not trust, hold, untrusted or drop; using the default", { value: raw });
    return policy ?? DEFAULT_AUTOMATED_POLICY;
  })();
  // Without a database every hook stays on.
  const userHookSettings = agentHostDsn ? createPgUserHookSettingsStore({ db: agentHostDb }) : undefined;
  // Without a database nobody has hooks of their own.
  const userHookStore = agentHostDsn ? createPgUserHookStore({ db: agentHostDb }) : undefined;
  // Without a database the theme choice stays in each browser.
  const userThemes = agentHostDsn ? createPgUserThemeStore({ db: agentHostDb }) : undefined;
  // Without a database only Nix lists role members.
  const declaredRoles = parseRoles(process.env.SCOOTER_ROLES);
  const roleMembers = agentHostDsn ? createPgRoleMemberStore({ db: agentHostDb }) : undefined;
  const roles = new RoleDirectory(declaredRoles, roleMembers);
  if (declaredRoles.get(ADMIN_ROLE)!.members.length === 0) {
    hostLog.warn("scooter.roles.admin lists nobody; the Users and Roles tabs are hidden until an admin is configured");
  }
  /** Ask the broker to re-read role members and sync OpenFGA now. */
  const nudgeBrokerRoles = async (): Promise<void> => {
    const url = (process.env.BROKER_URL ?? "").replace(/\/$/, "");
    if (!url) return;
    const res = await fetch(`${url}/roles/sync`, { method: "POST", headers: await brokerAuthHeaders() });
    if (!res.ok) throw new Error(`broker /roles/sync answered ${res.status}`);
  };
  const hookFolders = agentHostDsn && (config.hooks ?? []).length > 0 ? createPgFolderReader({ db: agentHostDb }) : undefined;
  const gettingStartedPath = process.env.GETTING_STARTED_PATH ?? "";
  const gettingStartedOf =
    gettingStartedPath && process.env.BROKER_URL && (config.hooks ?? []).length > 0
      ? createGettingStartedReader({ brokerUrl: process.env.BROKER_URL, path: gettingStartedPath, headers: brokerAuthHeaders })
      : undefined;
  const hooksLog = logger("hooks");
  hostLog.info("conversation hooks", {
    hooks: (config.hooks ?? []).map((h) => `${h.id}@${h.event}`),
    opt_outs: userHookSettings ? "postgres" : "none",
    user_hooks: userHookStore ? "postgres" : "none",
  });

  const hookRunnerFor = (
    conversationId: string,
    exec: ExecBackend,
    sandbox: SandboxRef,
    owner?: string,
  ): HookRunner | undefined => {
    const hooks = config.hooks ?? [];
    const mine = userHookStore && owner ? userHookStore : undefined;
    if (hooks.length === 0 && !mine) return undefined;
    return createHookRunner({
      hooks,
      ...(mine ? { userHooks: async () => (await mine.listEnabled(owner!)).map(userHookDef) } : {}),
      exec,
      ...(config.fakeWorkspace ? {} : { workspaceReady: () => workspacePodReady(sandbox) }),
      disabled: async () => {
        if (!userHookSettings || !owner) return new Set<string>();
        const choices = await userHookSettings.list(owner);
        return new Set([...choices].filter(([, on]) => !on).map(([id]) => id));
      },
      onRun: (rec) => {
        hooksLog.info("hook ran", {
          conversation_id: conversationId,
          hook: rec.id,
          ...(rec.source ? { source: rec.source } : {}),
          event: rec.event,
          decision: rec.decision,
          duration_ms: rec.ms,
          ...(rec.error ? { error: rec.error } : {}),
        });
        // User hook names are free text, so they share one metric label.
        metrics.hookRun?.({ event: rec.event, hook: rec.source === "user" ? "user" : rec.id, decision: rec.decision });
      },
    });
  };

  /**
   * One owner's enabled personal skills, shaped to merge with the directory-loaded ones.
   *
   * Never throws: a database hiccup must start the conversation on the deployment's skills
   * rather than not at all.
   */
  const personalSkillsFor = async (owner?: string): Promise<Skill[]> => {
    if (!userSkillStore || !owner) return [];
    const rows = await userSkillStore.listEnabled(owner);
    return rows.map((r) => personalSkill({ name: r.name, description: r.description, body: r.body }));
  };

  // Every pod lookup waits out a cold start as long as setup does.
  const podWaitMs = config.workspaceWaitMs > 0 ? config.workspaceWaitMs : 90_000;

  const convTokenSecret = process.env.CONV_TOKEN_SECRET ?? "";
  const brokerTokenPath = process.env.BROKER_TOKEN_PATH ?? "/var/run/secrets/broker/token";
  /** This pod's broker SA token, re-read since kubelet rotates it. */
  const brokerSaToken = async (): Promise<string | undefined> => {
    try {
      const { readFile } = await import("node:fs/promises");
      return (await readFile(brokerTokenPath, "utf8")).trim();
    } catch (err) {
      // ENOENT is local dev; anything else must not go unauthenticated silently.
      if ((err as { code?: string })?.code !== "ENOENT") {
        hostLog.warn("could not read the broker SA token; the broker will reject our calls", {
          path: brokerTokenPath,
          error: formatError(err),
        });
      }
      return undefined;
    }
  };
  // The broker base URL; unset, agent-tools calls fail with a clear error.
  const brokerUrl = (process.env.BROKER_URL ?? "").replace(/\/$/, "");
  /** GETs a broker path as one conversation: SA token plus conversation token. */
  const fetchBrokerAs = async (conversationId: string, path: string, signal: AbortSignal): Promise<string> => {
    const sa = await brokerSaToken();
    const res = await fetch(`${brokerUrl}/${path}`, {
      signal,
      headers: {
        ...(sa ? { Authorization: `Bearer ${sa}` } : {}),
        [CONV_TOKEN_HEADER]: mintConvToken(conversationId, convTokenSecret),
      },
    });
    const body = await res.text();
    if (!res.ok) throw new Error(`broker ${path}: HTTP ${res.status}: ${body.slice(0, 300)}`);
    return body;
  };

  // The fake workspace runs no providers.
  const skillProviders = config.fakeWorkspace ? [] : (config.skillProviders ?? []);
  hostLog.info("skill providers", { providers: skillProviders.map((p) => p.id) });
  const skillProviderRegistry = createSkillProviderRegistry({
    providers: skillProviders,
    workspaceFor: (id) => sessions.get(id)?.sandbox,
    connect: (ref) => connectWorkspace(ref, { readyDeadlineMs: podWaitMs }),
    ready: (ref) => workspacePodReady(ref),
    ...(brokerUrl && convTokenSecret ? { fetchBroker: fetchBrokerAs } : {}),
  });

  const lastDropped = new Map<string, string>();
  /** Personal skills plus provided ones; never throws. */
  const userSkillsFor = async (conversationId: string, owner?: string): Promise<Skill[]> => {
    const [personal, files] = await Promise.all([
      personalSkillsFor(owner),
      skillProviderRegistry.skills(conversationId, owner),
    ]);
    if (!files.length) return personal;
    const taken = new Set([...loadSkills(config.skillsDir).map((s) => s.name), ...personal.map((s) => s.name)]);
    const { skills, dropped } = pickProvidedSkills(files, taken);
    // Logged when it changes, since this runs on every message.
    const droppedKey = JSON.stringify(dropped);
    if (dropped.length && lastDropped.get(conversationId) !== droppedKey) {
      hostLog.info("left out provided skills", { conversation_id: conversationId, dropped: dropped.slice(0, 20) });
    }
    lastDropped.set(conversationId, droppedKey);
    return [...personal, ...skills];
  };

  // Resume the pod, then cancel any deferred stop.
  const healingResume = (id: SessionId, sb: SandboxRef) => {
    const resume = resumeUnlessEnded(sessions, provisioner, id, sb, conversationRegistry);
    return async () => {
      await resume();
      sessions.noteWorkspaceResumed?.(id);
    };
  };

  // A conversation's pod-exec client, resuming a suspended workspace on first use.
  const workspaceClientFor = (id: string) => {
    const sb = sessions.get(id as SessionId)!.sandbox;
    return deferredSandboxApi(sb, podWaitMs, healingResume(id as SessionId, sb));
  };
  const jobsEnabled = process.env.AGENT_BACKGROUND_JOBS !== "0" && !config.fakeWorkspace && !!jobRegistry;
  const jobManager = jobsEnabled
    ? createJobManager({
        client: workspaceClientFor,
        registry: jobRegistry!,
        containerOom: async (id, since) => workspaceContainerOomSince(sessions.get(id)!.sandbox, since),
        cleanupTtlMs: Number(process.env.BACKGROUND_JOB_TTL_MS ?? 10 * 60 * 1000),
      })
    : undefined;

  // Identity resolution, composed as layers over the base resolver (base -> [ALB signature
  // verify] -> [sub->email store + static map]), with verification before the store so an
  // unverified email is never learned.
  const identityStore = webhooksDsn ? createPgIdentityStore({ dsn: webhooksDsn }) : undefined;
  const staticIdentityMap = parseIdentityMap(process.env.AUTH_SUB_EMAIL_MAP);

  /** Resolve an owner id to an email for per-user cost metrics (static map first, then the
   *  identity store), null when unknown. */
  const resolveOwnerEmail = async (id: string | undefined): Promise<string | null> => {
    if (!id) return null;
    const mapped = staticIdentityMap?.[id];
    if (mapped) return mapped;
    try {
      return (await identityStore?.get(id))?.email ?? null;
    } catch {
      return null;
    }
  };
  let identityResolver: AsyncIdentityResolver = resolverFromEnv();
  if (process.env.AUTH_ALB_VERIFY === "1") {
    identityResolver = withAlbVerification(identityResolver, {
      region: process.env.AUTH_ALB_REGION || process.env.AWS_REGION || "us-east-1",
      dataHeader: process.env.AUTH_ALB_DATA_HEADER || "x-amzn-oidc-data",
    });
  }
  const resolveUser =
    identityStore || staticIdentityMap
      ? withIdentityStore(identityResolver, { store: identityStore, staticMap: staticIdentityMap }).resolve
      : (req: IncomingMessage) => identityResolver.resolve(req);
  // Own a UI-created conversation to its ingress-authenticated creator, the same resolver
  // /whoami uses.
  server.useIdentityResolver(resolveUser);
  // Who may see and drive a conversation (session/visibility.ts), checked by the management
  // API, POST /agui and the web-service proxy. Trusted services reach any conversation.
  const accessCheck = createAccessCheck({
    readAccess: store.readAccess ? (id) => store.readAccess!(id as SessionId) : undefined,
    memory: (id) => {
      const c = sessions.get(id as SessionId);
      return c ? { owner: c.owner, visibility: c.visibility } : undefined;
    },
    trustedService: conversationServiceVerifier,
  });
  server.useAccessCheck(accessCheck);
  // Only the web tools' injectable fetch remains here, and nothing overrides it in
  // production.
  const agentToolsWiring: { fetchImpl?: typeof fetch } | undefined = undefined;

  // Model self-selection tools (list_models / switch_model), offered when the deployment has
  // more than one model.
  const modelToolsWiring =
    config.modelCatalog.models.length > 1
      ? {
          catalog: config.modelCatalog,
          currentModel: (id: string) => sessions.get(id)?.model,
          modelSetBy: (id: string) => sessions.get(id)?.modelSetBy,
          switchModel: (id: string, model: string) => sessions.switchModelNow(id, model),
        }
      : undefined;

  // Renaming (set_conversation_title), the agent's only way past the name-once gate on the
  // <title> marker; `force` is what distinguishes a deliberate rename from that marker.
  const titleToolsWiring = {
    currentTitle: (id: string) => sessions.get(id)?.title,
    userTitled: async (id: string) => {
      await sessions.refreshRouterMeta(id as SessionId).catch(() => {}); // memory still decides
      return sessions.get(id)?.userTitled === true;
    },
    setTitle: (id: string, title: string) => sessions.setTitle(id, title, { force: true }),
  };

  // Growing /workspace; off without WORKSPACE_VOLUME_MAX_STORAGE.
  const workspaceLimits = k8sProvisioner
    ? parseWorkspaceLimits(process.env.WORKSPACE_VOLUME_MAX_STORAGE, process.env.WORKSPACE_VOLUME_AUTO_MAX_STORAGE)
    : undefined;
  const workspaceVolume: WorkspaceVolumeClient | undefined = k8sProvisioner
    ? {
        getWorkspace: (id) => k8sProvisioner.getWorkspace(keyOf(id)),
        growWorkspace: (id, size) => k8sProvisioner.growWorkspace(keyOf(id), size),
      }
    : undefined;
  const workspaceToolsWiring: WorkspaceToolsWiring | undefined =
    workspaceLimits && workspaceVolume
      ? {
          limits: workspaceLimits,
          volume: workspaceVolume,
          requestApproval: async (id, req) => {
            const bridge = sessions.get(id as SessionId)?.bridge;
            if (!bridge) throw new Error("this conversation has no live run to show the card in");
            const requestId = `workspace-${randomUUID()}`;
            bridge.raiseInterrupt({
              id: requestId,
              message: workspaceExpandMessage(req, workspaceLimits),
              options: [
                { optionId: "approve", name: `Grow to ${req.size}`, kind: "allow_once" },
                { optionId: "deny", name: "Don't", kind: "reject_once" },
              ],
              metadata: { contrib: WORKSPACE_EXPAND_CONTRIB, requestId, workspace: req },
              onAnswer: (optionId, approver) => {
                if (optionId === null) return;
                void answerWorkspace(id, requestId, optionId, approver ?? { id }).catch((e) => {
                  hostLog.errorWith("workspace growth answer NOT applied", e, { conversation_id: id, request_id: requestId });
                  untaintDeps.tell(id, `The owner's answer to your workspace request could not be applied: ${e instanceof Error ? e.message : String(e)}`);
                });
              },
            });
          },
        }
      : undefined;

  // Workspace right-sizing tools; absent for a fake workspace.
  const resourceToolsWiring = k8sProvisioner
    ? {
        currentResources: async (id: string): Promise<WorkspaceResources> =>
          (await k8sProvisioner.getSize(keyOf(id))) ?? {},
        setResources: async (id: string, r: WorkspaceResources | { size: string }): Promise<boolean> => {
          await k8sProvisioner.setSize(keyOf(id), r, id);
          return true; // recorded — it applies on the next workspace restart
        },
        availableSizes: async () => k8sProvisioner.getSizes(),
        restartWorkspace: (id: string) => sessions.restartWorkspace!(id as SessionId),
        stopWorkspace: (id: string) => sessions.stopWorkspace!(id as SessionId),
        webActivity: (id: string) => sessions.webActivity!(id as SessionId),
        notifyUser: (id: string, text: string) => sessions.addNote?.(id as SessionId, "sandbox", text),
        waitForWorkspace: async (id: string, timeoutMs: number) => {
          const conv = sessions.get(id as SessionId);
          const sb = conv?.sandbox;
          if (!sb) return "this conversation has no workspace";
          // Only revive() resumes it; don't poll for a pod.
          if (conv.status === "suspended") return "this conversation is suspended, so its workspace is stopped; it restarts with the next message";
          return waitForWorkspacePod(sb, { timeoutMs, ensureRunning: healingResume(id as SessionId, sb) });
        },
        workspace: workspaceToolsWiring,
      }
    : undefined;

  // conversation_status and make_conversation_private, which only asks the owner.
  const conversationToolsWiring: ConversationToolsWiring = {
    get: (id) => sessions.get(id as SessionId),
    currentVisibility: async (id) =>
      (await store.readAccess?.(id as SessionId))?.visibility ?? sessions.get(id as SessionId)?.visibility ?? "shared",
    sealed: async (id) => (await store.readAccess?.(id as SessionId))?.sealed,
    requestSeal: store.seal
      ? async (id, reason) => {
          const bridge = sessions.get(id as SessionId)?.bridge;
          if (!bridge) throw new Error("this conversation has no live run to show the card in");
          const requestId = `seal-${randomUUID()}`;
          bridge.raiseInterrupt({
            id: requestId,
            message: sealMessage(reason),
            options: [
              { optionId: "approve", name: "Seal for good", kind: "allow_once" },
              { optionId: "deny", name: "Don't seal", kind: "reject_once" },
            ],
            metadata: { contrib: SEAL_CONTRIB, requestId, reason },
            onAnswer: (optionId, approver) => {
              if (optionId === null) return;
              void answerSealCard(id, optionId, approver ?? { id }, reason).catch((e) => {
                hostLog.errorWith("seal answer NOT applied", e, { conversation_id: id, request_id: requestId });
                untaintDeps.tell(id, `The owner's answer to your seal request could not be applied: ${e instanceof Error ? e.message : String(e)}`);
              });
            },
          });
        }
      : undefined,
    requestPrivate: async (id, reason) => {
      const bridge = sessions.get(id as SessionId)?.bridge;
      if (!bridge) throw new Error("this conversation has no live run to show the card in");
      const requestId = `private-${randomUUID()}`;
      bridge.raiseInterrupt({
        id: requestId,
        message: makePrivateMessage(reason),
        options: [
          { optionId: "approve", name: "Make private", kind: "allow_once" },
          { optionId: "deny", name: "Keep shared", kind: "reject_once" },
        ],
        metadata: { contrib: MAKE_PRIVATE_CONTRIB, requestId, reason },
        onAnswer: (optionId, approver) => {
          if (optionId === null) return;
          void answerPrivate(id, optionId, approver ?? { id }).catch((e) => {
            hostLog.errorWith("make-private answer NOT applied", e, { conversation_id: id, request_id: requestId });
            untaintDeps.tell(id, `The owner's answer to your make-private request could not be applied: ${e instanceof Error ? e.message : String(e)}`);
          });
        },
      });
    },
    resources: resourceToolsWiring?.currentResources,
    taint: async (id, owner) => taintingAuthors(await authorStore.listTree(id), owner),
    requestUntaint: async (id, authors, reason) => {
      const bridge = sessions.get(id as SessionId)?.bridge;
      if (!bridge) throw new Error("this conversation has no live run to show the card in");
      const requestId = `untaint-${randomUUID()}`;
      const shown: UntaintRequest = {
        authors: authors.map(({ conversationId, kind, author, lastAt }) => ({ conversationId, kind, author, lastAt })),
        reason,
      };
      bridge.raiseInterrupt({
        id: requestId,
        message: untaintMessage(authors, reason),
        options: [
          { optionId: "approve", name: "Clear taint", kind: "allow_once" },
          { optionId: "deny", name: "Keep it", kind: "reject_once" },
        ],
        metadata: { contrib: UNTAINT_CONTRIB, requestId, untaint: shown },
        onAnswer: (optionId, approver) => {
          if (optionId === null) return;
          void answerUntaint(id, requestId, optionId, approver ?? { id }).catch((e) => {
            hostLog.errorWith("untaint answer NOT recorded", e, { conversation_id: id, request_id: requestId });
            untaintDeps.tell(id, `The owner's answer to your untaint request could not be applied: ${e instanceof Error ? e.message : String(e)}`);
          });
        },
      });
    },
  };

  /** The tree's owner and visibility, fresh from the store. */
  const rootAccess = async (id: string) => {
    if (!sessions.get(id as SessionId)) await sessions.ensureReadable(id as SessionId);
    let root = sessions.get(id as SessionId);
    while (root?.parentId) root = sessions.get(root.parentId as SessionId);
    if (!root) return undefined;
    const fresh = await store.readAccess?.(root.id as SessionId);
    return { owner: root.owner, visibility: fresh?.visibility ?? root.visibility, sealed: fresh?.sealed };
  };
  const untaintDeps: UntaintAnswerDeps = {
    access: rootAccess,
    events: (id) => collectEventsSafe(store.readEvents(id as SessionId)),
    store: authorStore,
    tell: (id, text) => brokerNotice(id, "broker.approval.answered", text),
  };
  const answerUntaint = (id: string, requestId: string, optionId: string, approver: ApproverIdentity) =>
    answerUntaintCard(untaintDeps, id, requestId, optionId, approver);
  const heldDeps: HeldDeps = {
    owner: async (id) => (await rootAccess(id))?.owner,
    held: heldMessages,
    authors: authorStore,
    deliver: (m) =>
      sessions.enqueueByThread(m.conversationId as never, m.text, m.source, undefined, {
        images: m.attachments.images,
        files: m.attachments.files,
        provider: m.provider,
        sender: m.author.kind === "identity" ? { id: m.author.id, level: m.senderLevel ?? 100 } : undefined,
      }),
  };
  const answerHeld = (id: string, requestId: string, optionId: string, approver: ApproverIdentity) =>
    answerHeldCard(heldDeps, id, requestId, optionId, approver);
  /** Whether `author`'s text stops the tree acting as `owner`. */
  const taints = async (author: Author, owner: string | undefined): Promise<boolean> => {
    if (author.kind === "identity") return !owner || (await identityRegistry.userOf(author.id)) !== owner;
    return !isOwnText(author, owner);
  };
  /** Stores a message and shows the owner its card. */
  const holdMessage = async (
    sessionId: string,
    m: { text: string; author: Author; images: HeldAttachments["images"]; files: HeldAttachments["files"]; source?: string; provider?: string; level?: number },
    who: { label: string; automated: boolean },
  ): Promise<void> => {
    const id = `held-${randomUUID()}`;
    const at = Date.now();
    await heldMessages.add({
      id,
      conversationId: sessionId,
      createdAt: at,
      text: m.text,
      attachments: { images: m.images, files: m.files },
      source: m.source,
      provider: m.provider,
      author: m.author,
      senderLevel: m.level,
    });
    const card = heldCardEvent(sessionId, id, heldCardMessage({ sender: who.label, source: m.source, text: m.text, automated: who.automated }), at);
    // Not broadcast: a terminal event ends every run-scoped stream.
    await store.appendEvent(sessionId as SessionId, card);
    hostLog.info("held a message for the owner", { conversation_id: sessionId, held_id: id, author_kind: m.author.kind });
  };
  const privateDeps: MakePrivateAnswerDeps = {
    access: rootAccess,
    makePrivate: async (id) => {
      let root = sessions.get(id as SessionId);
      while (root?.parentId) root = sessions.get(root.parentId as SessionId);
      await sessions.setVisibility((root?.id ?? id) as SessionId, "private");
    },
    tell: untaintDeps.tell,
  };
  const answerPrivate = (id: string, optionId: string, approver: ApproverIdentity) =>
    answerMakePrivate(privateDeps, id, optionId, approver);
  const sealDeps: SealAnswerDeps = {
    access: rootAccess,
    seal: async (id, reason) => {
      let root = sessions.get(id as SessionId);
      while (root?.parentId) root = sessions.get(root.parentId as SessionId);
      const rootId = (root?.id ?? id) as SessionId;
      if (!store.seal) throw new Error("sealing needs the Postgres store");
      // Durable first: the store is what every check reads. Then memory follows.
      await store.seal(rootId, reason, Date.now());
      await sessions.setVisibility(rootId, "private");
    },
    tell: untaintDeps.tell,
  };
  const answerSealCard = (id: string, optionId: string, approver: ApproverIdentity, reason: string) =>
    answerSeal(sealDeps, id, optionId, approver, reason);
  /** A seal card answered after a restart: its reason comes back from the log. */
  const answerSealFromLog = async (id: string, requestId: string, optionId: string, approver: ApproverIdentity) => {
    const reason = sealReasonOf(await untaintDeps.events(id), requestId);
    if (reason === undefined) throw new Error(`seal request ${requestId} is not in the conversation's log`);
    return answerSealCard(id, optionId, approver, reason);
  };
  const answerWorkspace = (id: string, requestId: string, optionId: string, approver: ApproverIdentity) => {
    if (!workspaceLimits || !workspaceVolume) return Promise.reject(new Error("growing /workspace is not enabled here"));
    return answerWorkspaceExpand(
      {
        owner: async (cid) => (await rootAccess(cid))?.owner,
        events: untaintDeps.events,
        limits: workspaceLimits,
        volume: workspaceVolume,
        tell: untaintDeps.tell,
      },
      id, requestId, optionId, approver,
    );
  };

  /** Summarize a summary-less request from the conversation and store it broker-side. */
  const describeApprovalForBroker = (conversationId: string, contrib: string, requestId: string) =>
    describeApproval(
      {
        readEvents: (id) => store.readEvents(id as SessionId),
        summarize: process.env.CLAUDE_CODE_OAUTH_TOKEN
          ? (turns) =>
              summarizeConversation(turns, {
                model: sessions.get(conversationId as SessionId)?.model ?? config.model ?? "claude-sonnet-4-5",
                oauthToken: process.env.CLAUDE_CODE_OAUTH_TOKEN!,
                claudeCodePath: process.env.CLAUDE_CODE_COMMAND,
                brief: APPROVAL_SUMMARY_BRIEF,
              })
          : undefined,
        title: async (id) => {
          const t = sessions.get(id as SessionId)?.title;
          return isPlaceholderTitle(t) ? undefined : t;
        },
        post: async (c, id, summary) => {
          const brokerUrl = (process.env.BROKER_URL ?? "").replace(/\/$/, "");
          const cfg = approvalContribs[c];
          if (!brokerUrl || !cfg) throw new Error(`no broker route for contrib '${c}'`);
          const res = await fetch(
            `${brokerUrl}${cfg.brokerPrefix.replace(/\/$/, "")}/${encodeURIComponent(id)}/summary`,
            {
              method: "POST",
              headers: { ...(await brokerAuthHeaders()), "content-type": "application/json" },
              body: JSON.stringify({ summary }),
            },
          );
          if (!res.ok) throw new Error(`broker answered ${res.status}`);
        },
        warn: (msg, fields) => hostLog.warn(msg, fields),
      },
      conversationId,
      contrib,
      requestId,
    );

  /** Untaint, make-private, seal, workspace and held-message cards are answered here. */
  const resolveApproval = (
    sessionId: string,
    contrib: string,
    requestId: string,
    optionId: string,
    approver: ApproverIdentity,
    result?: Record<string, unknown>,
  ) =>
    contrib === UNTAINT_CONTRIB
      ? answerUntaint(sessionId, requestId, optionId, approver)
      : contrib === MAKE_PRIVATE_CONTRIB
        ? answerPrivate(sessionId, optionId, approver)
        : contrib === SEAL_CONTRIB
          ? answerSealFromLog(sessionId, requestId, optionId, approver)
          : contrib === WORKSPACE_EXPAND_CONTRIB
            ? answerWorkspace(sessionId, requestId, optionId, approver)
            : contrib === HELD_CONTRIB
              ? answerHeld(sessionId, requestId, optionId, approver)
              : resolveApprovalForBroker(sessionId, contrib, requestId, optionId, approver, result);

  // One HTTP client to the scheduler service, shared by the agent MCP tools and the UI
  // settings proxy, with every call scoped to an owner.
  const schedulerClient = process.env.SCHEDULER_URL
    ? createHttpSchedulerClient({
        baseUrl: process.env.SCHEDULER_URL,
        relayKey: process.env.SCHEDULER_RELAY_KEY || undefined,
        tokenPath: process.env.SCHEDULER_TOKEN_PATH || undefined,
      })
    : undefined;
  // Target owner: memory, then registry, then hydrate from storage.
  const conversationOwner: ConversationOwnerLookup = async (id) => {
    const local = sessions.get(id as SessionId);
    if (local) return { owner: local.owner ?? null };
    const rec = await conversationRegistry?.get(id);
    if (rec) return { owner: rec.spec.owner ?? null };
    if (!(await sessions.ensureReadable(id as SessionId))) return undefined;
    const hydrated = sessions.get(id as SessionId);
    return hydrated ? { owner: hydrated.owner ?? null } : undefined;
  };
  const schedulerToolsWiring: SchedulerToolsWiring | undefined = schedulerClient
    ? {
        client: schedulerClient,
        owner: async (id: string) => sessions.get(id as SessionId)?.owner ?? null,
        conversationOwner,
        // Fails closed: an unreadable taint makes the prompt the agent's.
        promptAuthor: async (id: string) => {
          try {
            const root = await rootAccess(id);
            if (!root?.owner || root.visibility !== "private") return "agent";
            return taintingAuthors(await authorStore.listTree(id), root.owner).length === 0 ? "owner" : "agent";
          } catch (e) {
            hostLog.warn("could not read a conversation's taint; its task prompt is the agent's", { conversation_id: id, error: formatError(e) });
            return "agent";
          }
        },
      }
    : undefined;

  // Subagent tools delegate work to a child conversation that shares this conversation's
  // workspace, with the router creating the child conversation.
  const subagentCreator = process.env.CONVERSATION_ROUTER_URL
    ? createRouterSubagentCreator({
        url: process.env.CONVERSATION_ROUTER_URL,
        tokenPath: process.env.CONVERSATION_ROUTER_TOKEN_PATH,
      })
    : undefined;
  // No router plus an update-only saveMeta silently loses subagents.
  if (!subagentCreator && process.env.AGENT_HOST_DB_DSN) {
    hostLog.warn("CONVERSATION_ROUTER_URL unset with a Postgres store: a spawned subagent will have no conversations row and will not list");
  }
  const envLimit = (name: string, fallback: number): number => {
    const v = Number(process.env[name]);
    return Number.isInteger(v) && v > 0 ? v : fallback;
  };
  const subagentManager: SubagentManager = createSubagentManager(sessions, store, subagentCreator, {
    maxDepth: envLimit("SUBAGENT_MAX_DEPTH", DEFAULT_SUBAGENT_LIMITS.maxDepth),
    maxRunningPerParent: envLimit("SUBAGENT_MAX_RUNNING_PER_PARENT", DEFAULT_SUBAGENT_LIMITS.maxRunningPerParent),
    maxRunningPerHost: envLimit("SUBAGENT_MAX_RUNNING_PER_HOST", DEFAULT_SUBAGENT_LIMITS.maxRunningPerHost),
  });

  // The notification bus that jobs, subagents and contribs publish to.
  const notifyStore = agentHostDb ? createPgNotificationStore({ db: agentHostDb }) : createMemoryNotificationStore();
  // Notification turns awaiting their persisted SYSTEM_MESSAGE, by conversation.
  const awaitingPersist = new Map<string, Set<(carried: number[]) => void>>();
  const answeredCardsDeps: AnsweredCardsDeps = {
    withdraw: (id, requestId, optionId) => sessions.get(id as SessionId)?.bridge?.withdrawInterrupt(requestId, optionId) ?? false,
    events: (id) => collectEventsSafe(store.readEvents(id as SessionId)),
    append: async (id, event) => {
      await store.appendEvent(id as SessionId, event);
      server.broadcast(id as SessionId, event);
    },
  };
  const bus = createNotificationBus({
    store: notifyStore,
    deliverTurn: (id, text, source, ids) =>
      new Promise<boolean>((resolve) => {
        const waiting = awaitingPersist.get(id) ?? new Set();
        awaitingPersist.set(id, waiting);
        const settle = (ok: boolean) => {
          waiting.delete(onCarried);
          if (!waiting.size && awaitingPersist.get(id) === waiting) awaitingPersist.delete(id);
          resolve(ok);
        };
        const onCarried = (carried: number[]) => {
          if (ids.every((n) => carried.includes(n))) settle(true);
        };
        waiting.add(onCarried);
        // By run end the turn has persisted or never will.
        void sessions
          .prompt(id as SessionId, text, undefined, PRIORITY_INTERRUPT, "thinking", undefined, undefined, source, ids)
          .catch((e) => hostLog.errorWith("notification delivery failed", e, { conversation_id: id }))
          .then(() => store.flush?.(id as SessionId))
          .catch(() => {})
          .then(() => settle(false));
      }),
    ownedConversations: () =>
      sessions
        .list()
        .filter((c) => c.status !== "ended" && (!ownership || ownership.guard.owns(c.id)))
        .map((c) => c.id),
    // Quoted text taints like a message from its author would.
    recordAuthors: async (id, authors) => {
      for (const a of authors) {
        const author: Author = "kind" in a ? { kind: "unknown" } : { kind: "identity", id: await identityRegistry.upsert(a) };
        await authorStore.record(id, author);
      }
    },
    // Best effort: a miss only leaves a stale card.
    settleCards: (id, notes) =>
      settleAnsweredCards(answeredCardsDeps, id, notes).catch((e) =>
        hostLog.errorWith("failed to close approval cards answered elsewhere", e, { conversation_id: id }),
      ),
  });
  sessions.onMessage((id) => bus.messageArrived(id));
  store.onAppend?.((id, { event }) => {
    if (event.type === "SYSTEM_MESSAGE" && Array.isArray(event.notificationIds)) {
      for (const cb of [...(awaitingPersist.get(id) ?? [])]) cb(event.notificationIds as number[]);
    }
    // An interrupt outcome pauses for approval; the turn hasn't ended.
    if (event.type === "RUN_FINISHED" && event.outcome?.type === "interrupt") return;
    if (event.type === "RUN_FINISHED" || event.type === "RUN_ERROR") {
      void bus.turnEnded(id, event.type === "RUN_FINISHED" && !event.cancelled).catch((e) =>
        hostLog.warn("could not settle notifications a turn showed", { conversation_id: id, error: formatError(e) }),
      );
    }
  });
  // A conversation the router just gave this pod may have notifications waiting.
  onConversationGained = () => void bus.pump();
  /** An approval answer or grant change, as a notification. */
  function brokerNotice(id: string, topic: string, text: string): void {
    const [title, ...rest] = text.trim().split("\n");
    void bus
      .publish({ topic, source: "broker", resource: `broker:${id}`, conversationId: id, linked: [id], title, body: rest.join("\n").trim() })
      .catch((e) => hostLog.errorWith("failed to publish a broker notice", e, { conversation_id: id, topic }));
  }
  const notifyToolsWiring: NotifyToolsWiring = {
    bus,
    topics: createTopicRegistry(parseTopics(process.env.TOPICS_JSON, (m) => hostLog.warn(m))),
  };
  /** Subscribes the agent to its job or subagent finishing. */
  const implicitSubscription = (conversationId: string, topic: string, resource: string, once: boolean) =>
    notifyStore
      .upsertSubscription(
        {
          conversationId,
          topic,
          resource,
          kind: "linked",
          filter: {},
          delivery: "wake",
          once,
          createdBy: "implicit",
          expiresAt: Date.now() + SUBSCRIPTION_TTL_MS,
        },
        Date.now(),
      )
      .catch((e) => hostLog.errorWith("implicit subscription failed", e, { conversation_id: conversationId, topic }));
  const notifyingJobs: JobManager | undefined = jobManager && {
    ...jobManager,
    async start(id, command) {
      const started = await jobManager.start(id, command);
      await implicitSubscription(id, "job.exited", `job:${started.jobId}`, true);
      return started;
    },
  };
  const notifyingSubagents: SubagentManager = {
    ...subagentManager,
    async spawn(parentId, args) {
      const child = await subagentManager.spawn(parentId, args);
      if (args.kind !== "session") await implicitSubscription(parentId, "subagent.finished", `subagent:${child.id}`, false);
      return child;
    },
  };
  const stopBus = bus.start(Number(process.env.NOTIFY_PUMP_MS ?? 2_000));

  const imageToolsWiring: ImageToolsWiring | undefined = config.fakeWorkspace ? undefined : { client: workspaceClientFor };
  const videoToolsWiring: VideoToolsWiring | undefined = config.fakeWorkspace
    ? undefined
    : { client: workspaceClientFor, assets, maxBytes: capFor("video/mp4", assetCaps) };
  const mcpEndpoint =
    agentToolsWiring !== undefined ||
    jobManager !== undefined ||
    modelToolsWiring !== undefined ||
    resourceToolsWiring !== undefined ||
    schedulerToolsWiring !== undefined ||
    subagentManager !== undefined ||
    imageToolsWiring !== undefined
      ? createMcpEndpoint({
          // The URL goose connects to; goose runs in this pod, so localhost reaches it.
          baseUrl: process.env.AGENT_SELF_MODIFY_MCP_URL ?? `http://127.0.0.1:${config.port}`,
          // The conversation scope travels as a signed bearer token; unset keeps the
          // unauthenticated `?conv=` behaviour with a loud startup warning.
          convTokenSecret,
          convTokenTtlSeconds: process.env.CONV_TOKEN_TTL_SECONDS
            ? Number(process.env.CONV_TOKEN_TTL_SECONDS)
            : undefined,
          agentTools: agentToolsWiring,
          jobs: notifyingJobs,
          models: modelToolsWiring,
          resources: resourceToolsWiring,
          scheduler: schedulerToolsWiring,
          subagents: notifyingSubagents,
          titles: titleToolsWiring,
          images: imageToolsWiring,
          conversation: conversationToolsWiring,
          videos: videoToolsWiring,
          notify: notifyToolsWiring,
        })
      : undefined;

  // The broker-MCP proxy, through which the agent reaches the contrib-contributed tools: the
  // SA token is attached fresh per request (a projected token rotates hourly, while an MCP
  // server's headers are fixed at session creation) and never reaches the agent.
  const brokerMcpUrl = (process.env.BROKER_MCP_URL ?? (brokerUrl ? `${brokerUrl.replace(/\/$/, "")}/mcp` : "")).trim();
  const brokerMcpProxy =
    brokerMcpUrl && convTokenSecret
      ? createBrokerMcpProxy({
          baseUrl: process.env.AGENT_SELF_MODIFY_MCP_URL ?? `http://127.0.0.1:${config.port}`,
          brokerMcpUrl,
          resolveConversation: (req) => resolveConversation(req, convTokenSecret),
          mintConvToken: (conversationId) => mintConvToken(conversationId, convTokenSecret),
          saToken: brokerSaToken,
        })
      : undefined;
  if (!brokerMcpProxy) {
    hostLog.info("broker MCP tools are NOT offered", {
      reason: !brokerMcpUrl ? "no BROKER_URL/BROKER_MCP_URL" : "no CONV_TOKEN_SECRET",
    });
  }

  // goose's shell and file tools, run through each live bridge's exec.
  const execByBridge = new WeakMap<object, ExecBackend>();
  const workspaceTools = convTokenSecret
    ? createWorkspaceToolsEndpoint({
        baseUrl: process.env.AGENT_SELF_MODIFY_MCP_URL ?? `http://127.0.0.1:${config.port}`,
        convTokenSecret,
        execFor: (id) => {
          const bridge = sessions.get(id as SessionId)?.bridge;
          return bridge ? execByBridge.get(bridge) : undefined;
        },
      })
    : undefined;

  // MCP servers declared in each conversation's pod, proxied here.
  const workspaceMcpServers = config.fakeWorkspace
    ? undefined
    : createMcpServerRegistry({
        workspaceFor: (id) => sessions.get(id)?.sandbox,
        connect: (ref) => connectWorkspace(ref, { readyDeadlineMs: podWaitMs }),
      });
  const workspaceMcpProxy =
    workspaceMcpServers && mcpEndpoint && convTokenSecret
      ? createWorkspaceMcpProxy({
          baseUrl: process.env.AGENT_SELF_MODIFY_MCP_URL ?? `http://127.0.0.1:${config.port}`,
          resolveConversation: (req) => resolveConversation(req, convTokenSecret),
          serverFor: (id, name) => workspaceMcpServers.get(id, name),
          podIPFor: async (id) => {
            const ref = sessions.get(id)?.sandbox;
            if (!ref) throw new Error(`no workspace for conversation ${id}`);
            return (await resolvePodTarget(ref)).podIP;
          },
          invalidate: (id) => workspaceMcpServers.invalidate(id),
        })
      : undefined;

  // Restore conversations at startup, from the conversations rows when multi-replica; a pod
  // that cannot read the source of truth retries with backoff and then exits rather than
  // serving a stale view.
  // With a Postgres source of truth, first confirm its migrations reached this build's: a
  // database that is behind fails fast with a pointer at the migrate Job, while an
  // unreachable one is retried like any cold dependency.
  const schemaPool = agentHostDsn
    ? createPgPool("schemaGate", { connectionString: agentHostDsn, max: 1 })
    : undefined;
  let schemaChecked = false;
  try {
    await hydrateWithRetry(async () => {
      if (schemaPool && !schemaChecked) {
        const check = await checkSchemaVersion(schemaPool);
        schemaChecked = true;
        if (check.status === "unmanaged") {
          hostLog.warn("agent_host database has no Atlas revision table; skipping schema version check");
        }
      }
      await sessions.hydrate();
    }, hostLog);
  } finally {
    await schemaPool?.end().catch(() => {});
  }

  server.onPrompt(async (sessionId, input) => {
    // sessionId is the AG-UI threadId; a requested model is honored only if it is the
    // default or an offered model.
    const requested = input.model;
    const model =
      requested && (requested === config.model || config.availableModels.includes(requested))
        ? requested
        : undefined;
    // Store attached images in the AssetStore and pass refs to the bridge, dropping an
    // oversize or unsupported image rather than failing the turn.
    const promptImages: Array<{ assetId: string; mimeType: string }> = [];
    for (const img of input.images ?? []) {
      // The store also holds videos, which a model prompt cannot carry.
      if (!ALLOWED_IMAGE_MIME.has(img.mimeType)) {
        hostLog.warn("dropped a non-image attachment", { conversation_id: sessionId, mime_type: img.mimeType });
        continue;
      }
      try {
        const stored = await assets.put(sessionId, { data: Buffer.from(img.data, "base64"), mimeType: img.mimeType });
        promptImages.push({ assetId: stored.assetId, mimeType: stored.mimeType });
      } catch (e) {
        hostLog.warn("dropped an attached image", { conversation_id: sessionId, error: formatError(e) });
      }
    }
    // Binary file attachments ride through to the bridge, which materializes them into the
    // workspace; oversize files are dropped here.
    const promptFiles: Array<{ name: string; data: string; mimeType: string }> = [];
    for (const f of input.files ?? []) {
      if (base64ByteLength(f.data) > fileMaxBytes) {
        hostLog.warn("dropped an oversize file attachment", {
          conversation_id: sessionId,
          name: f.name,
          max_bytes: fileMaxBytes,
        });
        continue;
      }
      promptFiles.push({ name: f.name, data: f.data, mimeType: f.mimeType });
    }
    // An unrecordable sender is logged and dropped, not guessed.
    let sender: MessageSender | undefined;
    if (input.sender) {
      try {
        sender = { id: await identityRegistry.upsert(input.sender), level: input.sender.level };
      } catch (e) {
        hostLog.warn("could not record a message sender", { conversation_id: sessionId, provider: input.sender.provider, error: formatError(e) });
      }
    }
    const author: Author =
      input.author?.kind === "user"
        ? input.author
        : input.author?.kind === "sender" && sender
          ? { kind: "identity", id: sender.id }
          : { kind: "unknown" };
    try {
      // Refuse the whole message rather than silently dropping files past the count.
      assertFileCount(input.files, uploadLimits);
      // A new conversation is stamped with this request's owner.
      const stored = (await sessions.ensureReadable(sessionId as SessionId)) ? sessions.get(sessionId as SessionId) : undefined;
      const owner = stored ? stored.owner : input.owner;
      if (!isOwnText(author, owner)) {
        // Text that would taint a private conversation waits for its owner.
        const tainting = await taints(author, owner);
        const access = tainting ? await rootAccess(sessionId) : undefined;
        const automated = input.sender?.automated === true;
        const action = inboundAction({
          // An ownerless tree has nobody to ask.
          visibility: access?.owner ? access.visibility : undefined,
          tainting,
          automated,
          policy: (access?.owner && automated ? await privacySettings?.get(access.owner) : undefined) ?? automatedDefault,
        });
        if (action === "hold") {
          const label = input.sender ? `@${input.sender.handle} (${input.sender.provider})` : "Someone unidentified";
          await holdMessage(
            sessionId,
            { text: input.text, author, images: promptImages, files: promptFiles, source: input.source, provider: input.provider, level: sender?.level },
            { label, automated },
          );
          return "no-run";
        }
        if (action === "drop") {
          hostLog.info("dropped an automated sender's message to a private conversation", { conversation_id: sessionId });
          return "no-run";
        }
        // Recorded first: unrecorded text would leave the tree untainted.
        if (action === "vouch") await authorStore.vouch(sessionId, author, { user: access!.owner!, via: "automated" });
        else await authorStore.record(sessionId, author);
      }
      await sessions.promptByThread(sessionId, input.text, model, input.priority, input.owner, promptImages, promptFiles, input.source, input.provider, sender);
    } catch (err) {
      // The run could not start, so persist a RUN_ERROR to the durable log so a reattaching
      // UI sees the failure.
      const message = err instanceof Error ? err.message : String(err);
      const runId = `err-${Date.now()}`;
      try {
        await store.appendEvent(sessionId as SessionId, { type: "RUN_STARTED", threadId: sessionId, runId });
        await store.appendEvent(sessionId as SessionId, {
          type: "RUN_ERROR",
          message: `The agent could not start this run: ${message}`,
        });
      } catch (persistErr) {
        hostLog.errorWith("failed to persist RUN_ERROR", persistErr, { conversation_id: sessionId });
      }
      throw err; // rethrow so the /agui handler also emits a live RUN_ERROR
    }
  });

  // assistant-ui resumes a paused run by POSTing /agui with resume[]. With no live run to
  // take the answer, an approval goes straight to its broker, and anything else revives
  // and re-raises first; the outcome says whether it was answered, so the caller can
  // close with RUN_ERROR instead of hanging.
  const resumeInterrupt: Parameters<typeof server.onResume>[0] = async (sessionId, entry, approver) => {
    // cancelled -> empty optionId (which the bridge treats as a cancel); resolved -> the
    // chosen optionId.
    const optionId =
      entry.status === "cancelled"
        ? ""
        : ((entry.payload as { optionId?: string } | undefined)?.optionId ?? "");
    const result = entry.status === "cancelled" ? undefined : interruptResult(entry.payload);
    // Answer text steers the agent; an option choice doesn't.
    if (result) {
      const author = steeringAuthor(approver && { anonymous: false, id: approver.id }, sessions.get(sessionId)?.owner);
      if (author) await authorStore.record(sessionId, author);
    }

    // `approver` is the human who answered, which an approval interrupt's onAnswer relays to
    // the broker for authorization.
    const answer = () =>
      sessions.get(sessionId)?.bridge?.answerPermission(entry.interruptId, optionId, approver, result) ?? false;

    // 1) Fast path — the run is still live and holding this interrupt.
    if (answer()) return { ok: true };

    // Misrouted: leave it pending for the owner pod.
    if (await sessions.hostedElsewhere(sessionId as SessionId)) {
      hostLog.warn("resume: another pod hosts this conversation; leaving the answer pending", {
        conversation_id: sessionId,
        interrupt_id: entry.interruptId,
      });
      return { ok: false, reason: "the conversation just moved to another server; answer it again" };
    }

    // 2) Approvals block no run: answer from the log, to the broker.
    const approval = loggedApproval(
      await collectEventsSafe(store.readEvents(sessionId as SessionId)),
      entry.interruptId,
    );
    if (approval) {
      hostLog.info("resume: answering an approval with no live run", {
        conversation_id: sessionId,
        contrib: approval.contrib,
        request_id: approval.requestId,
      });
      // Anonymous deployments name the conversation, as a live bridge does.
      return answerApprovalFromLog(approval, entry.interruptId, optionId, approver ?? { id: sessionId }, {
        relay: (contrib, requestId, verb, who) => resolveApproval(sessionId, contrib, requestId, verb, who),
        settle: async (toolCallId, chosen) => {
          const resolved: AguiEvent = { type: "PERMISSION_RESOLVED", toolCallId, optionId: chosen };
          await store.appendEvent(sessionId as SessionId, resolved);
          // Mirror onto this resume's stream, like a live bridge.
          server.broadcast(sessionId as SessionId, resolved);
        },
      });
    }

    // 3) Dormant / lost-interrupt path: revive and re-raise (both idempotent and
    //    best-effort), then retry.
    await sessions.revive(sessionId as SessionId).catch((err) => {
      hostLog.warn("resume: revive failed; answering best-effort", {
        conversation_id: sessionId,
        error: formatError(err),
      });
    });
    await reRaisePendingApprovals(sessionId).catch((err) => {
      hostLog.warn("resume: re-raise pending interrupts failed", {
        conversation_id: sessionId,
        error: formatError(err),
      });
    });
    if (answer()) return { ok: true };

    // 4) No live run holds it: settle a dismissal, or prompt with the answer or picked option.
    const events = await collectEventsSafe(store.readEvents(sessionId as SessionId));
    const orphan = unansweredInterrupt(events, entry.interruptId);
    if (orphan) {
      const orphanedPrompt =
        entry.status === "cancelled"
          ? undefined
          : (orphanedAnswerPrompt(result) ?? (optionId ? orphanedChoicePrompt(orphan, optionId) : undefined));
      if (entry.status === "cancelled" || orphanedPrompt) {
        hostLog.info(
          orphanedPrompt
            ? "resume: answering an orphaned interrupt with a new prompt"
            : "resume: settling a dismissed interrupt with no live run",
          { conversation_id: sessionId, interrupt_id: entry.interruptId },
        );
        await store.appendEvent(sessionId as SessionId, {
          type: "PERMISSION_RESOLVED",
          toolCallId: entry.interruptId,
          optionId: optionId || null,
        });
        if (!orphanedPrompt) return { ok: true, settled: true };
        // Not awaited: the new run streams back over this resume's SSE.
        void sessions.prompt(sessionId as SessionId, orphanedPrompt).catch((err) =>
          hostLog.errorWith("resume: prompting with an orphaned answer failed", err, { conversation_id: sessionId }),
        );
        return { ok: true };
      }
    }

    // 5) Genuinely unanswerable; the caller turns this into a RUN_ERROR on the stream.
    return { ok: false, reason: "this approval is no longer awaiting an answer (it may have expired or already been answered)" };
  };
  server.onResume(resumeInterrupt);

  server.onAttach(async (sessionId, conn) => {
    for await (const event of store.readEvents(sessionId)) conn.send(event);
  });

  /** A broker key's conversation from the store alone; a subagent is as private as its root. */
  const inboxConversation = async (key: string): Promise<InboxConversation | undefined> => {
    const meta =
      (await store.readMeta?.(key as SessionId)) ??
      (await store.listByWorkspaceRef?.(`conv-${key}`))?.find((m) => !m.parentId);
    if (!meta) return undefined;
    let root = meta;
    while (root.parentId) {
      const parent = await store.readMeta?.(root.parentId);
      if (!parent) break;
      root = parent;
    }
    const access = await store.readAccess?.(root.id);
    return {
      id: meta.id,
      title: meta.title,
      visibility: access?.visibility ?? root.visibility ?? "shared",
      ...(meta.origin ? { origin: meta.origin } : {}),
    };
  };

  // Shared broker call setup (base URL + the agent-host SA token), null when BROKER_URL is
  // unset; ENOENT means no token, any other read error throws.
  const brokerAuth = async (): Promise<{ url: string; headers: Record<string, string> } | null> => {
    const url = (process.env.BROKER_URL ?? "").replace(/\/$/, "");
    if (!url) return null;
    return { url, headers: await brokerAuthHeaders() };
  };

  const grantsRelay = createGrantsRelay({
    contribs: approvalContribs,
    brokerAuth,
    notify: (sessionId, message) => brokerNotice(sessionId, "broker.grant.changed", message),
    warn: (msg, fields) => hostLog.warn(msg, fields),
  });
  /** The broker keys a conversation's grants are filed under; `own` leaves out a subagent's shared root key. */
  const grantKeys = async (id: string, own = false): Promise<{ id: string; keys: string[] } | null> => {
    const conv = sessions.get(id as SessionId) ?? (await sessions.getByWorkspaceKey(id));
    if (!conv) return null;
    return { id: conv.id, keys: own && conv.parentId ? [conv.id] : [...new Set([keyOf(conv.id), conv.id])] };
  };
  const grants: NonNullable<ManagementDeps["grants"]> = {
    list: async (id, approver) => {
      const conv = await grantKeys(id);
      return conv ? grantsRelay.list(conv.keys, approver) : [];
    },
    act: async (id, contrib, grantId, verb, approver, minutes) => {
      const conv = await grantKeys(id);
      if (!conv) return { status: 404, json: { error: "not found" } };
      return grantsRelay.act(conv.id, conv.keys, contrib, grantId, verb, approver, minutes);
    },
    revokeConversation: async (id) => {
      const conv = await grantKeys(id, true);
      if (conv) await grantsRelay.revokeConversation(conv.keys);
    },
  };

  // In-pod web-service registry shared by the management API and the reverse proxy;
  // undefined for a fake workspace, which has no pod.
  const webServices = config.fakeWorkspace
    ? undefined
    : createWebServiceRegistry({
        workspaceFor: (id) => sessions.get(id)?.sandbox,
        connect: (ref) => connectWorkspace(ref, { readyDeadlineMs: podWaitMs }),
      });

  // Management REST API (conversation CRUD, lifecycle, history), mounted on the same server
  // as /agui.
  server.use(
    createManagementApi({
    uploadLimits,
    // Rounded up, so a sub-hour default never reads as "forever".
    defaultLifetimeHours: Math.ceil(config.retentionMaxAgeMs / 3_600_000),
    subagents: subagentManager,
    notify: bus,
    accessCheck,
    authEnforced: process.env.AUTH_ENFORCE === "true",
    // Live appends only reach the owner's local store, so the integrity stream reports
    // whether this pod owns the conversation.
    streamOwnership: conversationRegistry && podName
      ? async (id: string) => {
          const rec = await conversationRegistry.get(id).catch(() => undefined);
          if (!rec?.hostPod) return "unknown" as const; // not assigned yet — serve on
          return rec.hostPod === podName ? ("mine" as const) : ("elsewhere" as const);
        }
      : undefined,
      sessions,
      store,
      server,
      ownerVerifier,
      serviceCaller: conversationServiceVerifier,
      brokerCaller: brokerVerifier,
      identityRegistry,
      webServices,
      // The noop provisioner has no pod, so a running workspace is ready.
      workspaceReady: config.fakeWorkspace ? async () => true : undefined,
      workspaceOrigins,
      identityStore,
      roles,
      roleMembers,
      onRolesChanged: nudgeBrokerRoles,
      authorStore,
      assets,
      scheduler: schedulerClient,
      conversationOwner,
      userSkills: userSkillStore,
      hooks: config.hooks,
      userHookSettings,
      userHookStore,
      privacySettings,
      automatedDefault,
      themesDir: config.themesDir,
      userThemes,
      // Settings tabs reach their contrib's broker half as the signed-in user.
      contribApi: {
        contribs: parseContribUserApi(process.env.CONTRIB_USER_API_JSON),
        brokerUrl: process.env.BROKER_URL ?? "",
        authHeaders: brokerAuthHeaders,
      },
      // Store reads only: any replica answers, hosting the conversation or not.
      stateless: {
        approvalInbox: {
          contribs: approvalContribs,
          fetch: async (path, approver) => {
            const auth = await brokerAuth();
            if (!auth) return null;
            const relay = approverForBroker(approver);
            const res = await fetch(`${auth.url}${path}`, {
              method: "POST",
              headers: { ...auth.headers, ...relay.headers },
              body: relay.body,
            });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            return res.json();
          },
          conversation: (key) => inboxConversation(key),
          person: identityStore ? (id) => identityStore.get(id) : undefined,
          warn: (msg, fields) => hostLog.warn(msg, fields),
          relay: async (contrib, requestId, optionId, approver, result) => {
            const res = await relayApproval(contrib, requestId, optionId, approver, result);
            return { status: res.status, body: await res.text().catch(() => "") };
          },
          publish: (event) => bus.publish(event),
        },
      },
      // Read fresh rather than cached: the ConfigMap is editable without a restart, so a
      // cached list would warn about a shadow that no longer exists.
      builtinSkillNames: () => loadSkills(config.skillsDir).map((s) => s.name),
      // The current workspace size for the Sandbox tab, read off the CR.
      workspaceResources: k8sProvisioner
        ? (id: string) => k8sProvisioner.getSize(keyOf(id))
        : undefined,
      workspaceVolume: workspaceVolume?.getWorkspace,
      // The named workspace size presets and the default, for the UI dropdown and the agent's
      // size discovery.
      workspaceSizes: k8sProvisioner ? () => Promise.resolve(k8sProvisioner.getSizes()) : undefined,
      // The Sandbox tab's size dropdown.
      setWorkspaceSize: k8sProvisioner
        ? (id: string, size: string) => k8sProvisioner.setSize(keyOf(id), { size }, id)
        : undefined,
      // Sandbox file I/O for contribs; needs real pod exec, so off in fake mode.
      writeWorkspaceFile: config.fakeWorkspace
        ? undefined
        : (id: string, file: { dir: string; name: string; data: string }) =>
            writeWorkspaceFile(createWorkspaceExecBackend(workspaceClientFor(id)), file.dir, file),
      readWorkspaceFile: config.fakeWorkspace
        ? undefined
        : async (id: string, path: string) => readWorkspaceFileBase64(workspaceClientFor(id), path, IMAGE_MAX_BYTES),
      // BYO-Claude Settings section (mint one-liner + connected badge), undefined when BYO is off.
      remoteAgent: remoteAgentUi,
      // Manual compaction via a one-off SDK query with the same token/model the conversation
      // runs on; off without a token.
      compact: process.env.CLAUDE_CODE_OAUTH_TOKEN
        ? (id: string) =>
            compactConversation(store, id, {
              model: sessions.get(id as SessionId)?.model ?? config.model ?? "claude-sonnet-4-5",
              oauthToken: process.env.CLAUDE_CODE_OAUTH_TOKEN!,
              claudeCodePath: process.env.CLAUDE_CODE_COMMAND,
            })
        : undefined,
      models: {
        default: config.model,
        available: config.availableModels,
        hints: Object.fromEntries(
          config.modelCatalog.models.filter((m) => m.hint).map((m) => [m.id, m.hint]),
        ),
        providers: Object.fromEntries(
          config.modelCatalog.models.map((m) => [m.id, m.providers]),
        ),
        defaultFor: Object.fromEntries(
          config.modelCatalog.models.map((m) => [m.id, m.defaultFor]),
        ),
        resolveDefault: (owner, conversationId) =>
          resolveUnsetDefault(
            config,
            remoteAgentUi && (async (o: string) => (await remoteAgentUi.status(o)).connected),
            owner,
            conversationId,
          ),
      },
      resolveUser,
      mcpHandler: mcpEndpoint ? (req, res, body) => mcpEndpoint.handle(req, res, body) : undefined,
      resourceLookup,
      brokerMcpHandler: brokerMcpProxy ? (req, res, body) => brokerMcpProxy.handle(req, res, body) : undefined,
      workspaceMcpHandler: workspaceMcpProxy ? (req, res, body, name) => workspaceMcpProxy.handle(req, res, body, name) : undefined,
      workspaceToolsHandler: workspaceTools ? (req, res, body) => workspaceTools.handle(req, res, body) : undefined,
      answerInterrupt: resumeInterrupt,
      // Relay the user's answer to the contrib that asked, shared with the revive re-raise.
      resolveApproval,
      describeApproval: describeApprovalForBroker,
      grants,
      canApproveRequest: async (sessionId, contrib, requestId, approver) => {
        if (contrib === UNTAINT_CONTRIB || contrib === MAKE_PRIVATE_CONTRIB || contrib === SEAL_CONTRIB || contrib === WORKSPACE_EXPAND_CONTRIB || contrib === HELD_CONTRIB) {
          const owner = (await rootAccess(sessionId))?.owner;
          return { canApprove: !!owner && approver.id === owner };
        }
        // Per-viewer read-only check of whether this viewer may act on this request, failing
        // closed on any hiccup and defaulting to true when BROKER_URL is unset.
        const cfg = approvalContribs[contrib];
        if (!cfg) return { canApprove: false }; // unknown contrib: nothing can authorize it
        const auth = await brokerAuth().catch(() => null);
        if (!auth) return { canApprove: true };
        try {
          const prefix = cfg.brokerPrefix.replace(/\/$/, "");
          const relay = approverForBroker(approver);
          const res = await fetch(
            `${auth.url}${prefix}/${encodeURIComponent(requestId)}/can-approve`,
            { method: "POST", headers: { ...auth.headers, ...relay.headers }, body: relay.body },
          );
          if (!res.ok) return { canApprove: false, reason: "error" };
          return canApproveFromBroker(await res.json().catch(() => ({})));
        } catch {
          return { canApprove: false, reason: "error" };
        }
      },
    }),
  );

  // A conversation as an ACP agent, for editors' agent panels.
  // Both stores (file, Postgres) have these; the check narrows the types.
  if (store.readEventsWithChecksum && store.onAppend) {
    server.useAcpSocket(
      createAcpSocket({
        sessions,
        events: {
          readEventsWithChecksum: store.readEventsWithChecksum.bind(store),
          onAppend: store.onAppend.bind(store),
          flush: store.flush?.bind(store),
        },
        resolveUser,
        accessCheck,
        recordSteering: async (id, user) => {
          const author = steeringAuthor(user, sessions.get(id as SessionId)?.owner);
          if (author) await authorStore.record(id, author);
        },
        answerInterrupt: resumeInterrupt,
        workspaceDomain: workspaceOrigins?.domain,
        publicUrl: process.env.PUBLIC_URL || undefined,
      }),
    );
  }

  // Web-service reverse proxy (/c/<id>/<service>/... -> the conversation's pod), unmounted
  // for a fake workspace.
  if (webServices) {
    server.useProxy(
      createWebServiceProxy({
        sessions,
        accessCheck,
        resolvePodTarget: (ref) => resolvePodTarget(ref),
        registry: webServices,
        wake: createWake({ sessions, provisioner, registry: webServices }),
        resolveUser,
        // Viewers of a shared conversation reach its workspace here.
        recordVisitor: async (id, user) => {
          const author = steeringAuthor(user, sessions.get(id as SessionId)?.owner);
          if (author) await authorStore.record(id, author);
        },
        workspaceDomain: workspaceOrigins?.domain,
        workspaceScheme: workspaceOrigins?.scheme,
        serviceTheme: (user) => loadServiceTheme({ themesDir: config.themesDir, userThemes, warn: (m) => hostLog.warn(m) }, user),
        publicHost: (() => {
          try {
            return process.env.PUBLIC_URL ? new URL(process.env.PUBLIC_URL).host : "";
          } catch {
            return "";
          }
        })(),
      }),
    );
  }

  await server.listen(config.port);
  // eslint-disable-next-line no-console
  hostLog.info("listening", { port: config.port });

  // Resume conversations interrupted by this restart, fire-and-forget after listen() so the
  // server is up to serve their events.
  if (!config.fakeWorkspace) {
    void sessions
      .resumeInterrupted()
      .then((ids) => {
        if (ids.length) hostLog.info("resumed interrupted conversations", { count: ids.length });
      })
      .catch((err) => hostLog.errorWith("resumeInterrupted failed", err));
  }

  // Report workspace population to metrics, also on each sweep tick.
  const reportWorkspaceCounts = () => {
    let running = 0;
    let suspended = 0;
    for (const c of sessions.list()) {
      if (c.status === "running") running++;
      else if (c.status === "suspended") suspended++;
    }
    metrics.setWorkspaceCounts({ running, suspended });
  };
  reportWorkspaceCounts();

  // One-shot conversations: delete everything once the last run ends.
  const cleaningUp = new Set<SessionId>();
  const cleanupOneshot = async (id: SessionId): Promise<void> => {
    const conv = sessions.get(id);
    if (!conv || conv.starred || conv.parentId || cleaningUp.has(id)) return;
    cleaningUp.add(id);
    try {
      // Before end(), which forgets the grants' workspace key.
      await grants.revokeConversation(id);
      await sessions.end(id, { volumes: true });
      hostLog.info("one-shot conversation cleaned up", { conversation_id: id });
    } catch (e) {
      hostLog.errorWith("one-shot cleanup failed", e, { conversation_id: id });
    } finally {
      cleaningUp.delete(id);
    }
  };
  sessions.onCleanupDue((id) => void cleanupOneshot(id));

  // Idle-suspend sweep: the agent-host owns the activity signal, so it suspends idle
  // conversations itself (drops the pod, keeps the PVCs).
  let sweepTimer: ReturnType<typeof setInterval> | undefined;
  if (config.idleSuspendMs > 0) {
    sweepTimer = setInterval(() => {
      void sessions.sweepIdle(config.idleSuspendMs).then((ids) => {
        if (ids.length) hostLog.info("idle-suspended conversations", { count: ids.length, conversation_ids: ids });
        // Backstop for a one-shot whose run-end trigger was missed (a restart mid-run).
        for (const id of ids) {
          if (sessions.get(id)?.oneshot) void cleanupOneshot(id);
        }
        reportWorkspaceCounts();
      });
    }, config.idleSweepIntervalMs);
    sweepTimer.unref?.();
  }

  // Always on: any folder can set a lifetime.
  let retentionTimer: ReturnType<typeof setInterval> | undefined;
  {
    const reap = () =>
      void sessions.sweepRetention(config.retentionMaxAgeMs).then((ids) => {
        if (ids.length)
          hostLog.info("retention-reaped conversations", {
            count: ids.length,
            default_max_age_ms: config.retentionMaxAgeMs,
            conversation_ids: ids,
          });
        reportWorkspaceCounts();
      }).catch((err) => hostLog.errorWith("retention sweep failed", err));
    retentionTimer = setInterval(reap, config.retentionSweepIntervalMs);
    retentionTimer.unref?.();
  }

  // Background-job cleanup: periodically remove exited jobs' on-disk files past the TTL for
  // each running conversation this pod owns.
  let jobCleanupTimer: ReturnType<typeof setInterval> | undefined;
  if (jobManager) {
    jobCleanupTimer = setInterval(() => {
      for (const c of sessions.list()) {
        if (c.status !== "running") continue;
        // Positive owner only, like sweepIdle: the exec probe would resume (recreate) the workspace of
        // a conversation that moved away or was deleted through another pod. The cached check
        // filters cheaply; the row confirms just before the probe.
        if (ownership && !ownership.guard.owns(c.id)) continue;
        void (async () => {
          if (ownership && !(await ownership.guard.confirmOwns(c.id as SessionId))) return;
          await jobManager.cleanup(c.id);
        })().catch(() => {});
      }
    }, config.idleSweepIntervalMs);
    jobCleanupTimer.unref?.();
  }

  // Background-job completion watcher: poll running conversations for jobs that finished
  // since the last tick and inject a "job finished" turn with the "thinking" interrupt,
  // which never kills an in-flight tool call.
  const jobWatchEnabled = jobManager && process.env.BACKGROUND_JOB_WATCH !== "0";
  let jobWatchTimer: ReturnType<typeof setInterval> | undefined;
  if (jobWatchEnabled) {
    jobWatchTimer = setInterval(() => {
      for (const c of sessions.list()) {
        // A suspended conversation's completions are announced on its next revive.
        if (c.status !== "running") continue;
        // Positive owner only, confirmed against the row, like the cleanup sweep above.
        if (ownership && !ownership.guard.owns(c.id)) continue;
        void (async () => {
          if (ownership && !(await ownership.guard.confirmOwns(c.id as SessionId))) return;
          const done = await jobManager!.pollCompletions(c.id).catch(() => [] as JobStatus[]);
          for (const st of done) {
            const { text: tail, cut } = noticeTail(st.output);
            const more = st.truncated || cut ? `\n(last lines only; check_background("${st.jobId}") for more)` : "";
            // The bridge adds the system-message decoration; a died job never wrote an exit
            // code, so say it was killed rather than reporting the synthesized 137 as a
            // failure.
            const headline = st.died
              ? `Background job \`${st.jobId}\` (${st.command}) was KILLED before it finished ` +
                `(the workspace restarted or the process was terminated). Its output stops wherever it died, ` +
                `and it did NOT complete — re-run it if you still need the result.`
              : `Background job \`${st.jobId}\` (${st.command}) finished with exit code ${st.exitCode}.`;
            const body =
              (st.oomKilled ? `${oomKillNote(st.memoryLimit)}\n` : "") +
              (tail ? `Recent output:\n${tail}${more}\n\n` : "") +
              `React to this result if it's relevant to your task; otherwise acknowledge briefly.`;
            await bus
              .publish({
                topic: "job.exited",
                source: "background job",
                resource: `job:${st.jobId}`,
                conversationId: c.id,
                title: headline,
                body,
                data: { job_id: st.jobId, command: st.command, exit_code: st.exitCode, died: !!st.died },
                dedupeKey: `job.exited:${c.id}:${st.jobId}`,
              })
              .catch((e) => hostLog.errorWith("job-completion publish failed", e, { conversation_id: c.id }));
          }
        })();
      }
    }, config.idleSweepIntervalMs);
    jobWatchTimer.unref?.();
  }

  // Subagent completion: inject the child's last assistant message into the parent as a
  // priority interrupt, then end the subagent, notifying once across the event-driven
  // trigger and the poll backstop (SUBAGENT_WATCH=0 disables both).
  let subagentWatchTimer: ReturnType<typeof setInterval> | undefined;
  if (process.env.SUBAGENT_WATCH !== "0") {
    const reporter = createSubagentReporter({ sessions, store, bus });
    // Primary: fire the moment a subagent's run terminates.
    sessions.onSubagentComplete((subagentId, parentId) => void reporter.report(subagentId, parentId));

    // Backstop: sweep for an idle, completed subagent whose event was missed.
    subagentWatchTimer = setInterval(() => {
      for (const c of sessions.list()) {
        if (c.kind !== "subagent" || c.parentId === undefined) continue; // sessions are never ended here
        if (reporter.reported(c.id as SessionId)) continue;
        if (c.bridge?.queueState().running) continue; // still working
        void reporter.report(c.id as SessionId, c.parentId as SessionId);
      }
    }, config.idleSweepIntervalMs);
    subagentWatchTimer.unref?.();
  }

  return async () => {
    stopBus();
    if (sweepTimer) clearInterval(sweepTimer);
    if (retentionTimer) clearInterval(retentionTimer);
    if (jobCleanupTimer) clearInterval(jobCleanupTimer);
    if (jobWatchTimer) clearInterval(jobWatchTimer);
    if (subagentWatchTimer) clearInterval(subagentWatchTimer);
    await metrics.shutdown();
    await server.close();
    ownership?.stop(); // end the assignment LISTEN (multi-replica only)
  };

  // --- helpers ---

  function makeBridge(
    conversationId: string,
    sandbox: SandboxRef,
    cfg: AgentHostConfig,
    model: string | undefined,
    metrics: MetricsSink,
    owner?: string,
    pickedProvider?: string,
    workspaceReady?: () => Promise<void>,
    runGate?: () => Promise<void>,
  ) {
    // Tool calls run as local subprocesses in fake mode and exec into the workspace pod via
    // the K8s exec API otherwise.
    const exec = createWorkspaceExecBackend(
      config.fakeWorkspace
        ? createLocalSandboxApiClient()
        : deferredSandboxApi(sandbox, podWaitMs, healingResume(conversationId as SessionId, sandbox)),
      { commandTimeoutMs: config.commandTimeoutMs },
    );
    const hookRunner = hookRunnerFor(conversationId, exec, sandbox, owner);
    // Any of the owner's hooks could be PreToolUse.
    const hasPreToolHooks = (config.hooks ?? []).some((h) => h.event === "PreToolUse") || (!!userHookStore && !!owner);
    const floorTag = floorTagOf(config);
    const usingClaude = floorTag === "claude-code";
    // Per-conversation model override: GOOSE_MODEL (and its GOOSE_CONTEXT_LIMIT) in the
    // agent's launch env, limited to models the floor provider serves.
    const resolved = resolveFloorModel(model, cfg, floorTag, conversationId);
    if (model && resolved !== model) {
      // Debug: the floor may never serve this conversation's runs.
      hostLog.debug("floor provider would launch with its own model", {
        conversation_id: conversationId,
        requested: model,
        model: resolved ?? null,
        provider_tag: floorTag,
      });
    }
    // GOOSE_MODE=approve enables the per-tool permission gate the ACP client auto-answers
    // for back-pressure, off when SUBAGENT_BACKPRESSURE=0.
    const backpressureOn = process.env.SUBAGENT_BACKPRESSURE !== "0";
    const agentEnv = {
      ...gooseLaunchEnv(cfg.agent.env, cfg.modelCatalog, resolved),
      // Approve mode stops goose at every tool call, for PreToolUse.
      ...(backpressureOn || hasPreToolHooks ? { GOOSE_MODE: "approve" } : {}),
    };
    // Tags the agent's traces with the owner, by email when known, else by id.
    const ownerIdentityEnv = async (): Promise<Record<string, string>> => {
      if (cfg.agent.fake || !owner) return {};
      const user = (await resolveOwnerEmail(owner)) ?? owner;
      return agentIdentityEnv(user, conversationId, process.env.OTEL_RESOURCE_ATTRIBUTES);
    };
    // goose runs in this pod, so its cwd must be a real writable dir here: ephemeral
    // per-conversation scratch under scratchPath, while its tool calls exec into the
    // workspace.
    const cwd = join(config.scratchPath, conversationId, "agent-cwd");
    mkdirSync(cwd, { recursive: true });
    // Rewritten per client build so a rebuilt session sees current skills.
    const prepareSkills = async (): Promise<void> => {
      const personal = await userSkillsFor(conversationId, owner);
      // Provider-specific: goose reads .goosehints with every body inlined; the
      // SDK discovers .claude/skills itself and gets no bodies in its prompt.
      const skillCount = usingClaude
        ? writeSkillDir(cwd, config.skillsDir, personal)
        : writeHints(cwd, config.skillsDir, { name: config.agentName }, personal);
      if (skillCount)
        hostLog.info("wrote skills", {
          conversation_id: conversationId,
          skills: skillCount,
          personal: personal.length,
          // Named when non-empty so a surprising prompt is traceable to the user's own copy.
          ...(personal.length
            ? { shadowed: shadowedNames(loadSkills(config.skillsDir), personal) }
            : {}),
          via: usingClaude ? ".claude/skills" : ".goosehints",
        });
    };
    const metricModel = resolved ?? cfg.model ?? "unknown";
    // The agent is offered two MCP servers split by who owns the tools: scooter-env for the
    // control-plane tools and scooter-broker for the contrib provider tools, both carrying
    // the same conversation token.
    const platformServers = (): OfferedMcpServer[] => [
      ...(mcpEndpoint
        ? [{
            type: "http" as const,
            name: "scooter-env",
            url: mcpEndpoint.urlFor(conversationId),
            headers: mcpEndpoint.headersFor(conversationId, owner),
          }]
        : []),
      ...(brokerMcpProxy && mcpEndpoint
        ? [{
            type: "http" as const,
            name: "scooter-broker",
            url: brokerMcpProxy.url(),
            // The same conversation token; the proxy verifies it and attaches the rotating SA
            // token itself.
            headers: mcpEndpoint.headersFor(conversationId, owner),
          }]
        : []),
    ];
    const offeredServers = platformServers();
    const mcpServers = offeredServers.length ? offeredServers : undefined;
    // Re-read per run; only running servers are offered.
    const resolveMcpServers = workspaceMcpServers && workspaceMcpProxy && mcpEndpoint
      ? async (conv: string): Promise<OfferedMcpServer[]> => [
          ...platformServers(),
          ...offeredMcpServers(
            await workspaceMcpServers.running(conv),
            (d) => workspaceMcpProxy.urlFor(d.name),
            mcpEndpoint.headersFor(conv, owner),
          ),
        ]
      : undefined;
    // The workspace's shell and file tools over MCP.
    const workspaceToolsServer = () =>
      workspaceTools && mcpEndpoint
        ? {
            server: {
              type: "http" as const,
              name: WORKSPACE_TOOLS_SERVER,
              url: workspaceTools.url(),
              headers: mcpEndpoint.headersFor(conversationId, owner),
            },
            // Outlasts the longest bash timeout the tool accepts.
            timeoutS: BASH_TIMEOUT_MAX_S + 60,
          }
        : undefined;
    // The floor ACP client factory is the cloud brain (SDK-claude on Bedrock, or goose) a run
    // uses when no personalized remote agent applies.
    const floorAcpClientFactory = async () => {
      // The agent reads .goosehints / .claude/skills from `cwd` as it starts, so the write
      // has to land before the client is built.
      await prepareSkills();
      return (
        // claude-code drives the agent via the Claude Agent SDK so its tools run in the
        // workspace via ExecBackend; other providers take the goose ACP path.
        usingClaude
          ? createSdkAcpClient({
              oauthToken: process.env.CLAUDE_CODE_OAUTH_TOKEN ?? "",
              model: resolved ?? cfg.model ?? "claude-sonnet-4-5",
              exec,
              // No skill bodies: the SDK loads them from .claude/skills on demand.
              systemPrompt: sdkPrompt({ name: config.agentName }),
              // settingSources makes the SDK read .claude/skills from cwd, and without it no
              // skill list is ever sent.
              cwd,
              settingSources: ["project"],
              // Without `skills` the SDK leaves the Skill tool out of the explicit allowedTools,
              // so the model cannot invoke any.
              skills: "all",
              nativeWebSearch: process.env.SCOOTER_NATIVE_WEB_SEARCH === "1",
              extraEnv: await ownerIdentityEnv(),
              // One line naming the skills the session discovered.
              onInit: (info) =>
                hostLog.info("sdk session init", {
                  conversation_id: conversationId,
                  skills: info.skills.length,
                  skill_names: info.skills
                    .map((s) => (s as { name?: string })?.name)
                    .filter(Boolean),
                  commands: info.commands,
                }),
              // Record the raw SDK messages under this run for the transcript (no-op when off).
              recordRaw: (m) => bridge.recordRawInput(m),
              // Give the SDK agent the same platform MCP tools the goose path gets, scoped by
              // the conversation token.
              mcpEndpointUrl: mcpEndpoint?.urlFor(conversationId),
              // scooter-broker carries the contrib provider tools (github, gitlab, jira, slack).
              mcpServers:
                brokerMcpProxy && mcpEndpoint
                  ? [
                      {
                        name: "scooter-broker",
                        url: brokerMcpProxy.url(),
                        headers: Object.fromEntries(
                          mcpEndpoint
                            .headersFor(conversationId, owner)
                            .map((h) => [h.name, h.value]),
                        ),
                      },
                    ]
                  : undefined,
              // The conversation token, as the SDK's per-server `headers`.
              mcpEndpointHeaders: mcpEndpoint
                ? Object.fromEntries(
                    mcpEndpoint.headersFor(conversationId, owner).map((h) => [h.name, h.value]),
                  )
                : undefined,
              // Back-pressure: yield the next tool call when a priority item is waiting;
              // late-bound since `bridge` is assigned below.
              shouldYield:
                process.env.SUBAGENT_BACKPRESSURE === "0"
                  ? undefined
                  : () => bridge.shouldYieldToQueue(),
              // Run inline by the SDK's own PreToolUse/PostToolUse.
              toolHooks: hookRunner
                ? {
                    pre: async (name, input, id) => {
                      const out = await bridge.runToolHook("PreToolUse", name, input, { tool_use_id: id ?? null });
                      return { deny: out.block, updatedInput: out.updatedInput, context: out.context.join("\n\n") || undefined };
                    },
                    post: async (name, input, response, id) => {
                      const out = await bridge.runToolHook("PostToolUse", name, input, { tool_response: response, tool_use_id: id ?? null });
                      return { block: out.block, context: out.context.join("\n\n") || undefined };
                    },
                  }
                : undefined,
            })
          : createAcpClient({
              command: cfg.agent.command,
              args: cfg.agent.args,
              env: { ...agentEnv, ...(await ownerIdentityEnv()) },
              exec,
              workspaceTools: workspaceToolsServer(),
              // Back-pressure: auto-answer goose's approve-mode permission gate, rejecting the
              // next tool when a priority item waits; late-bound since `bridge` is assigned
              // below.
              shouldYield: backpressureOn ? () => bridge.shouldYieldToQueue() : undefined,
              // A refusal's reason reaches goose when its turn ends.
              gateTool: hasPreToolHooks
                ? async (call) =>
                    (await bridge.runToolHook("PreToolUse", call.title, call.rawInput ?? {}, { tool_use_id: call.toolCallId }, true)).block
                : undefined,
              // Record the raw ACP updates under this run (no-op when off).
              recordRaw: (u) => bridge.recordRawInput(u),
              // Langfuse groups goose's traces by this session id.
              sessionAs: cfg.agent.fake
                ? undefined
                : { id: conversationId, dbPath: gooseSessionDbPath({ ...process.env, ...agentEnv }) },
            })
      );
    };

    // Extra ACP agents, each serving its own models.
    const acpAgentClient = async (spec: AcpAgentSpec): Promise<AcpClient> => {
      const home = spec.home;
      const homeDir = join(config.scratchPath, conversationId, `${spec.name}-home`);
      // Only private conversations may change the owner's memory.
      const shared = (await rootAccess(conversationId))?.visibility !== "private";
      const memory = owner && agentMemoryStore ? { store: agentMemoryStore, owner, agent: spec.name } : undefined;
      const loaded = home
        ? await prepareAgentHome(home, homeDir, {
            shared,
            prompt: sdkPrompt({ name: config.agentName }),
            skillsDir: config.skillsDir,
            personal: await userSkillsFor(conversationId, owner),
            memory,
          })
        : undefined;
      const env = { ...spec.env, ...(await ownerIdentityEnv()), ...(home ? { [home.env]: homeDir } : {}) };
      await runPreflight(spec, { ...process.env, ...env });
      const client = await createAcpClient({
        command: spec.command,
        args: spec.args,
        env,
        exec,
        workspaceTools: workspaceToolsServer(),
        flavor: "plain",
        shouldYield: backpressureOn ? () => bridge.shouldYieldToQueue() : undefined,
        gateTool: hasPreToolHooks
          ? async (call) =>
              (await bridge.runToolHook("PreToolUse", call.title, call.rawInput ?? {}, { tool_use_id: call.toolCallId }, true)).block
          : undefined,
        recordRaw: (u) => bridge.recordRawInput(u),
      });
      if (!home || !loaded || !memory || shared) return client;
      // Saved each turn; a pod loss costs one turn.
      return {
        ...client,
        async prompt(params) {
          try {
            return await client.prompt(params);
          } finally {
            await syncUserFiles(home, homeDir, loaded, memory).catch((err) =>
              hostLog.error("saving agent memory failed", { conversation_id: conversationId, agent: spec.name, error: formatError(err) }),
            );
          }
        },
      };
    };
    const agentProviders = acpAgents.map((spec) =>
      acpAgentProvider(spec, { catalog: config.modelCatalog, createClient: () => acpAgentClient(spec) }),
    );

    // Per-run ACP provider registry: with BYO, the resolver prefers the owner's remote agent
    // for human triggers and falls to the floor otherwise, with the remote provider's tools
    // still exec'ing into this conversation's cloud workspace.
    const floorProvider: AcpProvider = {
      id: usingClaude ? "sdk-claude" : "bedrock-goose",
      kind: usingClaude ? "claude" : "goose",
      priority: 0,
      // The model namespace this provider serves: goose = Bedrock ids, the in-cluster SDK =
      // API ids under "claude-code", goose's Copilot provider = Copilot ids under "copilot".
      modelTag: floorTag,
      eligible: () => true,
      createClient: floorAcpClientFactory,
    };
    // BYO is a candidate only when a controller is configured, since the controller holds
    // every container socket and resolves ownership.
    const acpProviders: AcpProvider[] = byocControllerUrl
      ? [
          createRemotePersonalizedProvider({
            controllerUrl: byocControllerUrl,
            exec,
            // The BYO container reaches scooter-env over the tunnel, not this loopback URL
            // directly.
            mcpUrlFor: mcpEndpoint ? (conv: string) => mcpEndpoint.urlFor(conv) : undefined,
            // Injected by the agent-host when it proxies a tunnel frame, so the user's machine
            // never holds a conversation token.
            mcpHeadersFor: mcpEndpoint ? (conv: string) => mcpEndpoint.headersFor(conv) : undefined,
            // Offer a BYO agent the contrib provider tools too, not just scooter-env.
            brokerMcpUrlFor: brokerMcpProxy ? () => brokerMcpProxy.url() : undefined,
            // The pod's own servers, offered from the bridge's resolveMcpServers.
            workspaceMcpUrlFor: workspaceMcpProxy ? (name: string) => workspaceMcpProxy.urlFor(name) : undefined,
            workspaceServerDeclared: workspaceMcpServers
              ? async (conv: string, name: string) => (await workspaceMcpServers.get(conv, name)) !== null
              : undefined,
            // So an explicit pick of a cloud-only model declines here rather than
            // being silently overridden by BYOC's priority.
            catalog: config.modelCatalog,
          }),
          ...agentProviders,
          floorProvider,
        ]
      : [...agentProviders, floorProvider];
    // Log the candidates once per bridge, with the owner, so "why did my container not serve
    // this?" is answerable from the log.
        logger("acp-providers").info("resolved provider candidates", {
          conversation_id: conversationId,
          owner: owner ?? null,
          candidates: acpProviders.map((pr) => `${pr.id}@${pr.priority}`),
          byoc_controller: byocControllerUrl || null,
        });

    const bridge = createSessionBridge({
      conversationId,
      workspaceReady,
      runGate,
      workspaceNotReady: () => failedPodWait(sandbox),
      workspaceWaiting: () => {
        const w = podWaitStatus(sandbox);
        return w && formatPodWait(w);
      },
      config: {
        cwd,
        skillsDir: config.skillsDir,
        agentName: config.agentName,
        blockingTools: config.blockingTools,
        sensitiveTools: config.sensitiveTools,
        gatedCardKinds: config.gatedCardKinds,
        agent: cfg.agent,
        sandbox,
        mcpServers,
      },
      exec,
        // Stamped onto RUN_STARTED so a later reader can tell a run this pod is still
        // executing from one stranded by a dead host.
        selfPod: podName,
        // The epoch half of that stamp, without which a StatefulSet pod reusing its name
        // would read a run stranded by its previous process as its own.
        generation: () => ownership?.guard.observedGeneration?.(conversationId as SessionId),
      firstActivityTimeoutMs: config.firstActivityTimeoutMs,
      setupTimeoutMs: config.workspaceWaitMs,
      livenessProbeMs: config.livenessProbeMs,
      // Transcript recorder for the test harness, off unless TRANSCRIPT_RECORD_DIR is set.
      recorder: transcriptRecorder,
      provider: usingClaude ? "claude" : "goose",
      owner,
      // Same source as the in-pod write, so BYO matches cloud.
      personalSkills: () => userSkillsFor(conversationId, owner),
      acpProviders,
      resolveMcpServers,
      // Per-provider model resolution: the conversation's choice when the run's provider
      // offers it, else that provider's default.
      model,
      pickedProvider,
      modelCatalog: cfg.modelCatalog,
      // An in-memory read, so the stop-time title check costs microseconds.
      untitled: () => {
        const c = sessions.get(conversationId as SessionId);
        return c !== undefined && !c.userTitled && isPlaceholderTitle(c.title);
      },
      folder: hookFolders ? () => hookFolders.folderOf(owner ?? "", conversationId) : undefined,
      gettingStarted: gettingStartedOf ? () => gettingStartedOf(conversationId) : undefined,
      onRunComplete: ({ acpSessionId, durationMs, outcome }) => {
        // Attribute cost to the conversation owner, resolving the email async without
        // blocking the run.
        const ownerId = sessions.get(conversationId as SessionId)?.owner;
        void resolveOwnerEmail(ownerId).then((ownerEmail) => {
          metrics.runFinished({
            conversationId,
            model: metricModel,
            acpSessionId: acpSessionId ?? conversationId,
            durationMs,
            outcome,
            ownerId,
            ownerEmail,
          });
        });
      },
      // Revive history reinjection: the full persisted log is folded into a transcript and
      // prepended on this bridge's first prompt.
      loadHistory: async () => {
        const events: AguiEvent[] = [];
        for await (const e of store.readEvents(conversationId as SessionId)) events.push(e);
        // A compacted conversation resumes from the summary plus the events after the
        // latest marker.
        return historyAfterCompaction(events);
      },
      // Resolve an attached image's bytes so the run builds the ACP image block.
      readAsset: (assetId) => assets.read(conversationId as SessionId, assetId),
      // Store an image the agent or a tool produced, so the log carries a ref, not base64.
      stageAsset: (bytes) => assets.stage(conversationId as SessionId, bytes),
      hooks: hookRunner,
      maxStopBlocks: config.maxStopBlocks,
      parentId: () => sessions.get(conversationId as SessionId)?.parentId,
    });

    // Mirror bridge events to UI subscribers.
    bridge.onEvent((event) => server.broadcast(conversationId, event));
    execByBridge.set(bridge, exec);
    return bridge;
  }
}

/** A SandboxApiClient that resolves the real pod-exec client on first use, since
 *  connectWorkspace is async and the ExecBackend is sync-constructed. */
function deferredSandboxApi(sandbox: SandboxRef, readyDeadlineMs: number, ensureRunning?: () => Promise<void>) {
  // Concurrent first tool calls share one connect, and ensureRunning resumes a workspace
  // idle-suspended out from under a live bridge when connect finds no pod.
  const ensure = createEpochConnector(() => connectWorkspace(sandbox, { ensureRunning, readyDeadlineMs }), () => workspaceEpoch(sandbox));
  return {
    mode: "k8s-exec" as const,
    // Set only while a readiness poll is waiting on this workspace's pod.
    waitingFor() {
      const w = podWaitStatus(sandbox);
      return w && formatPodWait(w);
    },
    // Forward the AbortSignal so kill()'s abort reaches the k8s exec layer.
    async execute(req: Parameters<Awaited<ReturnType<typeof connectWorkspace>>["execute"]>[0], signal?: AbortSignal) {
      return (await ensure()).execute(req, signal);
    },
    async download(path: string) {
      return (await ensure()).download(path);
    },
    async upload(path: string, content: string) {
      return (await ensure()).upload(path, content);
    },
    async uploadBinary(path: string, base64: string) {
      return (await ensure()).uploadBinary(path, base64);
    },
  };
}


/** Wire SIGTERM and SIGINT to a graceful drain of `shutdown` (main()'s return), bounded by
 *  SHUTDOWN_TIMEOUT_MS so a stuck close cannot hold the pod past its terminationGracePeriod. */
export function installShutdownHandlers(
  shutdown: () => Promise<void>,
  opts: {
    proc?: Pick<NodeJS.Process, "on" | "exit">;
    timeoutMs?: number;
    setTimeoutFn?: typeof setTimeout;
    log?: (msg: string) => void;
  } = {},
): void {
  const proc = opts.proc ?? process;
  const timeoutMs = opts.timeoutMs ?? Number(process.env.SHUTDOWN_TIMEOUT_MS ?? 8000);
  const setTimeoutFn = opts.setTimeoutFn ?? setTimeout;
  // opts.log stays a plain-string seam for tests, while the default routes through the
  // structured logger with the signal and timeout as fields.
  const injected = opts.log;
  const drainLog = (msg: string, fields?: Record<string, unknown>) => {
    if (injected) injected(msg);
    else hostLog.info(msg, fields);
  };
  let shuttingDown = false;
  const onSignal = (sig: NodeJS.Signals) => {
    if (shuttingDown) return; // ignore repeat signals mid-drain
    shuttingDown = true;
    drainLog("draining", { signal: sig });
    const timer = setTimeoutFn(() => {
      drainLog("drain exceeded the timeout — exiting", { timeout_ms: timeoutMs });
      proc.exit(0);
    }, timeoutMs);
    (timer as { unref?: () => void }).unref?.();
    shutdown()
      .then(() => { drainLog("drained cleanly"); proc.exit(0); })
      .catch((e) => { hostLog.errorWith("drain error", e); proc.exit(0); });
  };
  proc.on("SIGTERM", onSignal);
  proc.on("SIGINT", onSignal);
}

// Entry point: when run directly (node dist/index.js), start the service.
if (import.meta.url === `file://${process.argv[1]}`) {
  main()
    .then((shutdown) => installShutdownHandlers(shutdown))
    .catch((err) => {
      hostLog.errorWith("fatal", err);
      process.exit(1);
    });
}

const CALLER_WARN_INTERVAL_MS = 60_000;

/** Counts each caller-auth verdict and warns about failures at most once a minute. */
function callerVerdictReporter(metrics: MetricsSink): (verdict: CallerVerdict, req: import("node:http").IncomingMessage) => void {
  const warnedAt = new Map<CallerVerdict, number>();
  return (verdict, req) => {
    metrics.callerAuth?.({ result: verdict });
    if (verdict === "ok") return;
    const now = Date.now();
    if (now - (warnedAt.get(verdict) ?? 0) < CALLER_WARN_INTERVAL_MS) return;
    warnedAt.set(verdict, now);
    hostLog.warn("request without an authenticated caller", {
      verdict,
      http_method: req.method,
      path: new URL(req.url ?? "/", "http://x").pathname,
      remote_address: req.socket.remoteAddress,
    });
  };
}
