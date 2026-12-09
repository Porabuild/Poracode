import {
  assertProviderRuntimeSelection,
  normalizeProviderRuntimeSelection,
} from "@/shared/providerRuntimeSelection";
import { CROSSAGENT_MCP_TIMEOUT_MS } from "@/supervisor/crossagentMcp/waitTiming";
import { randomUUID } from "node:crypto";
import { spawn } from "node-pty";
import {
  managedPtyCustody,
  type ControlledPtyExecution,
  type ManagedPtyCustody,
  type TerminalPtyFactory,
} from "../../pty/managedPty";
import {
  MockAgentLaunchBlockedError,
  assertAgentLaunchAllowed,
} from "@/supervisor/agentLaunchGuard";
import { capabilitiesForPresentation } from "@/shared/agentSelection";
import { canLeadCrew, threadCrewBinding } from "@/shared/crew";
import {
  applyHomeScopePermissions,
  type UnrestrictedPermissionCapabilities,
} from "@/shared/agents/unrestrictedPermissions";
import {
  type AgentKind,
  type CloseThreadPayload,
  type ProjectLocation,
  type PromptSegment,
  type SessionRef,
  type StartThreadResult,
  type TerminalSize,
  type ThreadAttention,
  type ThreadConfig,
  type ThreadPresentationMode,
  type ThreadStatus,
  type AgentCapability,
  type BuiltInMcpServerId,
  type McpLaunchSnapshot,
  type ResolvedMcpServer,
  BUILT_IN_MCP_SERVER_NAMES,
  DEFAULT_MCP_SERVER_TIMEOUT_MS,
  resolveEnabledMcpServers,
  resolveLaunchPluginOverrides,
} from "@/shared/contracts";
import { decodeThreadIdentity, type McpThreadIdentity } from "@/shared/browserMcpThread";
import { parseCrossHostThreadReference } from "@/shared/contracts/appCrossHostThreadRead";
import { targetGuaranteesReadThreadTool } from "@/shared/providerHandoff";
import { ThreadReadUnavailableRefusalError } from "@/shared/threadLaunchRefusal";
import { msg } from "@/shared/messages";
import type { AgentNativePlugin } from "@/supervisor/agents/base";
import { agentSettingsEnvironment } from "../../agents/base/settingEnvironment";
import {
  resolveBrowserMcpHttpConfigForLaunch,
  type BrowserMcpHttpConfig,
} from "@/supervisor/agents/browserMcp";
import {
  resolveCrossagentMcpHttpConfigForLaunch,
  type CrossagentMcpHttpConfig,
} from "@/supervisor/agents/crossagentMcp";
import {
  resolveComputerUseMcpHttpConfigForLaunch,
  type ComputerUseMcpHttpConfig,
} from "@/supervisor/agents/computerUseMcp";
import {
  resolveChromeMcpHttpConfigForLaunch,
  type ChromeMcpHttpConfig,
} from "@/supervisor/agents/chromeMcp";
import {
  resolveAppControlsMcpHttpConfigForLaunch,
  type AppControlsMcpHttpConfig,
} from "@/supervisor/agents/appControlsMcp";
import {
  type AgentAdapter,
  type AgentLaunchOptions,
  type CommandSpec,
  type StructuredSessionHandle,
  type StructuredTurnResult,
  type StartTurnOptions,
  adapterForLaunch,
  isCompletedWithoutTurn,
  createKnownSessionRef,
  defaultFormatPromptSegments,
  injectWslEnv,
  primeProjectShellEnv,
  resolveAgentProjectLocation,
  resolveLaunchSpec,
  mergeSpawnEnv,
  StructuredSessionUnavailableError,
} from "../../agents/base";
import { captureSupervisorException } from "../../diagnostics/sentry";
import { ensureNodePtySpawnHelperExecutable } from "../../nodePty";
import {
  acquireOrHandoff,
  type HostResourceAdmission,
  type HostResourceLease,
} from "../hostResourceAdmission";
import type {
  ApprovedThreadWorkspaceScope,
  StartThreadRuntimeInput,
  QueuedStructuredTurn,
  SessionRuntime,
} from "../sessionTypes";
import { effectiveProjectLocation, withLogicalProjectLocation } from "../sessionTypes";
import {
  assertWorkspaceLaunchSupported,
  assertWorkspaceScopeUnchanged,
  resolveWorkspaceScope,
  snapshotWorkspaceScope,
  snapshotWorkspaceConfig,
  snapshotWorkspaceStart,
} from "../workspaceScope";
import type { ThreadOutputPipeline } from "../threadOutputPipeline";
import { rewriteSegmentsForWsl } from "../threadAttachments";
import { launchMayReceiveContextSteers } from "../crewLeadEditNudge";
import { formatTurnClientContext, structuredTurnTextOptions } from "../turnClientContext";
import {
  buildProviderHandoffInstruction,
  isResolvedThreadMentionSegment,
  resolveThreadMentionSegments,
} from "../threadMentionResolver";
import { applyLaunchArgsConfigRewrite, mergeCliHookExtraArgs } from "./cliHookArgs";
import type { CliHookSessionCoordinator } from "./cliHookPlugin";
import { settleStructuredStartupWithoutTurn, shouldPrimeNativeProjectShellEnv } from "./helpers";
import type { ThreadSessionManagerOptions } from "./managerOptions";
import { bindHostDiagnosticsReader } from "../../lsp/hostDiagnosticsReader";
import type { PtyLifecycle } from "./ptyLifecycle";
import type { RuntimeEventRouter } from "./runtimeEventRouter";
import type { SessionRetirement } from "./sessionRetirement";
import {
  StructuredRuntimeDiagnosticError,
  structuredRuntimeFeatureArea,
} from "./structuredRuntimeDiagnosticError";
import {
  publishUnpublishedStartInterruption,
  retainUnpublishedStartSessionRef,
  type StartThreadAttemptOutcome,
} from "./unpublishedStartFailure";
import { describeSpawnFailure, sanitizeEnv, sanitizedProcessEnv } from "./spawnDiagnostics";
import type { SessionRuntimeLifecycle } from "./sessionRuntimeLifecycle";
import type { StructuredTurnQueue } from "./structuredTurnQueue";
import { grantCrossHostPrompt, trackPromptAdmission } from "./crossHostPromptGrant";
import {
  getIterm2StatusL2TerminalEnv,
  resolveTerminalColorEnv,
  resolveTerminalColorEnvAsync,
} from "./terminalEnv";

export interface SpawnThreadInput {
  threadId: string;
  agentKind: AgentKind;
  adapter: AgentAdapter;
  /** User-visible project location before any provider execution fallback. */
  logicalProjectLocation?: ProjectLocation;
  projectLocation: ProjectLocation;
  workspaceScope?: ApprovedThreadWorkspaceScope;
  executionWorkspaceScope?: ApprovedThreadWorkspaceScope;
  config: ThreadConfig;
  initialSize: TerminalSize;
  launchPrompt: string;
  initialInstructions?: string;
  initialInstructionsApplied?: boolean;
  command?: CommandSpec;
  /**
   * Extra env injected into the agent PTY (merged on top of agentEnv +
   * provider spawnEnv). Currently used by the CLI hook ingress to ferry
   * `PORACODE_HOOK_URL` / `PORACODE_HOOK_SECRET` / `PORACODE_THREAD_ID` etc.
   */
  extraEnv?: Record<string, string>;
  structuredSession?: StructuredSessionHandle;
  /**
   * Pre-admitted host execution slot for this runtime generation. Activated
   * when the runtime is attached; released by observed retirement.
   */
  resourceLease?: HostResourceLease;
  sessionRef?: SessionRef;
  pendingLaunchPrompt?: string;
  pendingTerminalPreInputs?: string[][];
  pendingTerminalPrompt?: string;
  pendingTerminalSegments?: PromptSegment[];
  pendingCrossHostTurn?: QueuedStructuredTurn;
  presentationMode?: ThreadPresentationMode;
  initialStatus?: ThreadStatus;
  initialAttention?: ThreadAttention;
  suppressInitialStructuredIdle?: boolean;
  mcpLaunchSnapshot: McpLaunchSnapshot;
  mcpTitle?: string;
  threadMentionToolsAvailable?: boolean;
  crossHostThreadReadsAvailable?: boolean;
  launchConfig?: ThreadConfig;
  crewBriefDelivered?: string;
  /** A replacement keeps the next prompt's crew edit reminder (`SessionRuntime.crewLeadEditedFiles`). */
  crewLeadEditedFiles?: boolean;
  crossagentsMcpAttached?: boolean;
  crossagentsMcpAvailable?: boolean;
  nativePlugins?: readonly AgentNativePlugin[];
}

function hasCrossagentsMcp(servers: readonly ResolvedMcpServer[]): boolean {
  return servers.some((server) => server.id === "crossagents");
}

/**
 * Per-launch config with plugin-bundled built-in MCPs enabled and globally
 * hard-disabled servers cleared. Together with the `resolve*ForLaunch` gates,
 * this keeps both policies at one provider boundary. The original per-thread
 * config stays on `SessionRuntime`; plugin contributions stay in its launch
 * snapshot for restart and recovery.
 */
export function effectiveLaunchConfig(
  config: ThreadConfig,
  disabledBuiltInMcpServerIds: readonly BuiltInMcpServerId[],
  pluginBuiltInMcpServerIds: readonly BuiltInMcpServerId[] = [],
): ThreadConfig {
  if (disabledBuiltInMcpServerIds.length === 0 && pluginBuiltInMcpServerIds.length === 0) {
    return config;
  }
  const next = { ...config };
  if (config.browserMcp !== false && pluginBuiltInMcpServerIds.includes("browser"))
    next.browserMcp = true;
  if (config.crossagentMcp !== false && pluginBuiltInMcpServerIds.includes("crossagents"))
    next.crossagentMcp = true;
  if (config.computerUse !== false && pluginBuiltInMcpServerIds.includes("computer-use"))
    next.computerUse = true;
  if (config.chromeMcp !== false && pluginBuiltInMcpServerIds.includes("chrome"))
    next.chromeMcp = true;
  if (disabledBuiltInMcpServerIds.includes("browser")) next.browserMcp = false;
  if (disabledBuiltInMcpServerIds.includes("crossagents")) next.crossagentMcp = false;
  if (disabledBuiltInMcpServerIds.includes("computer-use")) next.computerUse = false;
  if (disabledBuiltInMcpServerIds.includes("chrome")) next.chromeMcp = false;
  return next;
}

export function applyCrewCrossagentMcpFlag(
  config: ThreadConfig,
  capabilities: Pick<AgentCapability, "mcpConfigSource" | "crossagentMcpRouting" | "mcpScope">,
  presentationMode: ThreadPresentationMode,
  disabledBuiltInMcpServerIds: readonly BuiltInMcpServerId[],
  crossagentRoutingAvailable: boolean,
): ThreadConfig {
  if (!threadCrewBinding(config)) return config;
  if (disabledBuiltInMcpServerIds.includes("crossagents")) {
    return config.crossagentMcp === false ? config : { ...config, crossagentMcp: false };
  }
  if (!canLeadCrew(capabilities, presentationMode)) return config;
  if (capabilities.mcpConfigSource === "agentSettings" && !crossagentRoutingAvailable) {
    return config;
  }
  return config.crossagentMcp === true ? config : { ...config, crossagentMcp: true };
}

/**
 * Launch config for a workspace: MCP flag gating plus Home-scope unrestricted
 * approval/sandbox so every agent (not just ACP) can read and write anywhere
 * when the session is the projectless Home folder.
 */
export function workspaceLaunchConfig(
  location: ProjectLocation,
  config: ThreadConfig,
  adapter: { capabilities: UnrestrictedPermissionCapabilities },
  disabledBuiltInMcpServerIds: readonly BuiltInMcpServerId[],
  pluginBuiltInMcpServerIds: readonly BuiltInMcpServerId[] = [],
  homeScopeLocation: ProjectLocation = location,
): ThreadConfig {
  return applyHomeScopePermissions(
    homeScopeLocation,
    effectiveLaunchConfig(config, disabledBuiltInMcpServerIds, pluginBuiltInMcpServerIds),
    adapter.capabilities,
  );
}

/**
 * Launch config for providers that declare `mcpConfigSource: "agentSettings"`:
 * the built-in MCP flags come from the provider's saved settings
 * (`sharedSettings.agentSettings[kind]`) instead of the per-thread composer
 * flags. Crossagents remains off unless the provider explicitly supports
 * trusted routing. Pooled GUI runtimes use one provider-session credential;
 * terminal runtimes use their existing per-thread credential.
 */
export function applyAgentSettingsMcpFlags(
  config: ThreadConfig,
  agentSettings: Record<string, boolean | string>,
  disabledBuiltInMcpServerIds: readonly BuiltInMcpServerId[],
  crossagentRoutingAvailable: boolean,
): ThreadConfig {
  return effectiveLaunchConfig(
    {
      ...config,
      browserMcp: agentSettings.browserMcp === true,
      chromeMcp: agentSettings.chromeMcp === true,
      computerUse: agentSettings.computerUse === true,
      crossagentMcp: crossagentRoutingAvailable && agentSettings.crossagentMcp === true,
    },
    disabledBuiltInMcpServerIds,
  );
}

export function usesProviderSessionCrossagentRouting(
  adapter:
    | {
        poolsDirectoryMcp?: boolean | undefined;
        capabilities: {
          presentationMode: ThreadPresentationMode;
          crossagentMcpRouting?: AgentAdapter["capabilities"]["crossagentMcpRouting"];
        };
      }
    | undefined,
  presentationMode: ThreadPresentationMode | undefined,
  crossagentThreadId: string | undefined,
): boolean {
  return (
    adapter?.capabilities.crossagentMcpRouting === "provider-session" &&
    (adapter.poolsDirectoryMcp === true ||
      (presentationMode ?? adapter.capabilities.presentationMode) !== "terminal") &&
    crossagentThreadId !== undefined
  );
}

export function composeResolvedMcpServers(
  snapshot: McpLaunchSnapshot,
  browserMcp: BrowserMcpHttpConfig | undefined,
  crossagentMcp: CrossagentMcpHttpConfig | undefined,
  computerUseMcp: ComputerUseMcpHttpConfig | undefined,
  chromeMcp: ChromeMcpHttpConfig | undefined,
  appControlsMcp: AppControlsMcpHttpConfig | undefined,
): ResolvedMcpServer[] {
  const http = (
    id: BuiltInMcpServerId,
    config:
      | {
          url: string;
          headers: Record<string, string>;
          disabledTools?: readonly string[];
        }
      | undefined,
    timeoutMs = DEFAULT_MCP_SERVER_TIMEOUT_MS,
    approvalMode?: "approve",
  ): ResolvedMcpServer | undefined => {
    const disabledTools = config?.disabledTools ?? snapshot.disabledBuiltInMcpTools?.[id];
    const transport = config
      ? { type: "http" as const, url: config.url, headers: config.headers }
      : undefined;
    return transport
      ? {
          id,
          name: BUILT_IN_MCP_SERVER_NAMES[id],
          timeoutMs,
          transport,
          // Built-in ingresses enforce the launch's tool restrictions themselves.
          directTransport: transport,
          ...(disabledTools && disabledTools.length > 0
            ? { disabledTools: [...disabledTools] }
            : {}),
          ...(approvalMode ? { approvalMode } : {}),
        }
      : undefined;
  };
  return [
    ...snapshot.mcpServers,
    http("browser", browserMcp),
    http("crossagents", crossagentMcp, CROSSAGENT_MCP_TIMEOUT_MS, "approve"),
    http("computer-use", computerUseMcp),
    http("chrome", chromeMcp),
    http("app-controls", appControlsMcp),
  ].filter((server): server is ResolvedMcpServer => server !== undefined);
}

function hasThreadMentionTools(
  appControls: AppControlsMcpHttpConfig | undefined,
  snapshot: McpLaunchSnapshot,
  adapter: AgentAdapter,
  presentation: ThreadPresentationMode,
  foreign = false,
): boolean {
  if (
    !appControls ||
    snapshot.disabledBuiltInMcpTools?.["app-controls"]?.includes("read_thread") ||
    !targetGuaranteesReadThreadTool(adapter.capabilities, presentation)
  )
    return false;
  if (!foreign) return true;
  const identity = decodeThreadIdentity(appControls.url);
  return identity.pooled === true
    ? adapter.poolsDirectoryMcp === true
    : !!identity.threadId && !!identity.deviceProof;
}

/**
 * Everything the spawn pipeline borrows from the manager. The pipeline owns
 * process creation (structured-session bring-up, argv assembly, PTY spawn,
 * runtime construction); the injected lifecycle owns registration and event
 * bindings, while the manager keeps terminal I/O, teardown, and ref recovery.
 */
export interface SpawnPipelineContext {
  options: ThreadSessionManagerOptions;
  sessions: Map<string, SessionRuntime>;
  pendingStartInterrupts: Set<string>;
  pendingStartAborts: Set<string>;
  /** Launch-time config visible to host MCP `initialize` before the session attaches. */
  pendingLaunchConfigs?: Map<string, ThreadConfig>;
  ptyLifecycle: PtyLifecycle;
  /** One host execution-slot owner shared with every counted launch funnel. */
  admission: HostResourceAdmission;
  /** Shared join/retry retirement for process-effect teardown. */
  retirement: SessionRetirement;
  outputPipeline: ThreadOutputPipeline;
  runtimeEventRouter: RuntimeEventRouter;
  sessionRuntimeLifecycle: Pick<SessionRuntimeLifecycle, "attach">;
  cliHookPlugin: CliHookSessionCoordinator;
  closeThread(payload: CloseThreadPayload): Promise<void>;
  failStructuredSession(session: SessionRuntime, error: unknown): void;
  onStructuredTurnCompletedWithoutTurn(session: SessionRuntime): void;
  isCurrentSession(session: SessionRuntime): boolean;
  isExecutionControlled(threadId: string): boolean;
  getControlledPtyExecution(threadId: string): ControlledPtyExecution | undefined;
  attachControlledPty(threadId: string, custody: ManagedPtyCustody): void;
  markExecutorStartNotAttempted(threadId: string): void;
  markExecutorStartAttempted(threadId: string): void;
  resolveAgentSettings(
    adapter: AgentAdapter,
    location?: ProjectLocation,
  ): Record<string, boolean | string>;
  emitOptimisticUserMessage: StructuredTurnQueue["emitOptimisticUserMessage"];
  noteTurnModel: StructuredTurnQueue["noteTurnModel"];
  emitProviderHandoff(
    threadId: string,
    fromAgentKind: string,
    toAgentKind: string,
    requestedItemId?: string,
  ): string;
}

export async function resolveThreadExecution(
  projectLocation: ProjectLocation,
  config: ThreadConfig,
): Promise<{ location: ProjectLocation; config: ThreadConfig }> {
  const location = await resolveAgentProjectLocation(projectLocation, config.executionEnvironment);
  return { location, config };
}

class PendingStartCancelledError extends Error {}

/**
 * Spawn orchestration for agent threads: initial launches, restarts of
 * inactive-but-resumable threads, and the shared `spawnThread` runtime-session
 * assembly they (and invalid-session-ref recovery) all funnel through.
 * Extracted from `ThreadSessionManager`.
 */
export class SpawnPipeline {
  private readonly pendingStartCancellations = new Map<string, () => void>();
  private readonly pendingPromptAdmissions = new Map<
    string,
    { promise: Promise<boolean>; cancel(): void }
  >();

  constructor(private readonly ctx: SpawnPipelineContext) {}

  cancelPendingStart(threadId: string): void {
    this.pendingStartCancellations.get(threadId)?.();
    this.pendingPromptAdmissions.get(threadId)?.cancel();
  }

  cancelPendingPromptAdmission(threadId: string): void {
    this.pendingPromptAdmissions.get(threadId)?.cancel();
  }

  private async awaitPendingStart<T>(threadId: string, open: () => Promise<T>): Promise<T> {
    let cancel!: () => void;
    const cancelled = new Promise<never>((_resolve, reject) => {
      cancel = () => reject(new PendingStartCancelledError("Thread startup was cancelled."));
    });
    this.pendingStartCancellations.set(threadId, cancel);
    try {
      return await Promise.race([open(), cancelled]);
    } finally {
      if (this.pendingStartCancellations.get(threadId) === cancel) {
        this.pendingStartCancellations.delete(threadId);
      }
    }
  }

  async startThreadInner(
    payload: StartThreadRuntimeInput & {
      threadId: string;
      /** Pre-admitted execution slot for this start (see ThreadSessionManager). */
      resourceLease?: HostResourceLease;
      /** Live generation being replaced; successor starts only after its release. */
      predecessorLease?: HostResourceLease;
      attemptOutcome?: StartThreadAttemptOutcome;
    },
  ): Promise<StartThreadResult> {
    const ctx = this.ctx;
    let prepublishedAdmission: ReturnType<typeof trackPromptAdmission> | undefined;
    let publishedSession: SessionRuntime | undefined;
    let pendingCrewBriefDelivered: string | undefined;
    let pendingInitialInstructions = payload.initialInstructions;
    payload = { ...payload, ...snapshotWorkspaceStart(payload), threadId: payload.threadId };
    const registeredAdapter = this.requireAdapter(payload.agentKind);
    assertWorkspaceLaunchSupported(
      payload.workspaceScope,
      registeredAdapter,
      payload.presentationMode,
    );
    const current = ctx.sessions.get(payload.threadId);
    if (current) assertWorkspaceScopeUnchanged(current.workspaceScope, payload.workspaceScope);
    // The replacement inherits the predecessor's owed crew text: the lead's
    // edit reminder moves to the first prompt that admits it, and the delivered
    // brief fingerprint keeps a duplicate brief out of that prompt. A provider
    // switch has to introduce the crew again, so only its fingerprint is dropped.
    const predecessorCrewLeadEditedFiles = current?.crewLeadEditedFiles;
    const predecessorCrewBriefDelivered = payload.providerSwitch
      ? undefined
      : current?.crewBriefDelivered;
    const executionWorkspaceScope = payload.workspaceScope
      ? await resolveWorkspaceScope(payload.workspaceScope, payload.config)
      : undefined;
    const { location: executionLocation, config: runtimeConfig } = executionWorkspaceScope
      ? { location: executionWorkspaceScope.primaryLocation, config: payload.config }
      : await resolveThreadExecution(payload.projectLocation, payload.config);
    const adapter = adapterForLaunch(registeredAdapter, {
      location: executionLocation,
      config: runtimeConfig,
      ...(payload.presentationMode ? { presentationMode: payload.presentationMode } : {}),
      ...(payload.sessionRef ? { sessionRef: payload.sessionRef } : {}),
    });
    const isServerControlled = adapter.capabilities.liveInputMode === "server";
    const requestedPresentation = payload.presentationMode ?? adapter.capabilities.presentationMode;
    const usesTerminalPresentation = requestedPresentation === "terminal";
    const useStructuredFlow = isServerControlled || !usesTerminalPresentation;
    const hasMention = payload.segments?.some((segment) => segment.kind === "thread") === true;
    const hasForeignMention =
      payload.segments?.some(
        (segment) => segment.kind === "thread" && parseCrossHostThreadReference(segment.threadId),
      ) === true;
    const earlySnapshot: McpLaunchSnapshot = {
      mcpServers: [],
      disabledBuiltInMcpServerIds: payload.disabledBuiltInMcpServerIds ?? [],
      disabledBuiltInMcpTools: payload.disabledBuiltInMcpTools ?? {},
    };
    const earlyIdentity = adapter.poolsDirectoryMcp
      ? { pooled: true }
      : adapter.capabilities.mcpConfigSource === "agentSettings"
        ? undefined
        : { threadId: payload.threadId, title: payload.prompt.split("\n", 1)[0]?.trim() ?? "" };
    // Resolve the exact built-in once, before closing a predecessor or publishing
    // the prompt. The returned config is reused by this launch.
    const earlyAppControls =
      hasMention && payload.mentionHandoff !== true
        ? {
            value: await this.resolveAppControlsMcpForLaunch(
              executionLocation,
              earlySnapshot,
              earlyIdentity,
            ),
          }
        : undefined;
    if (
      earlyAppControls &&
      !hasThreadMentionTools(
        earlyAppControls.value,
        earlySnapshot,
        adapter,
        requestedPresentation,
        hasForeignMention,
      )
    ) {
      const refusal = new ThreadReadUnavailableRefusalError();
      if (current || payload.providerSwitch) throw new Error(refusal.message);
      throw refusal;
    }
    // A provider switch abandons whatever turn the old session still has open.
    // Complete it locally — the same close-out the Stop watchdog applies when a
    // provider never acknowledges — BEFORE teardown: teardown itself never
    // completes items, so without this the half-streamed rows strand as
    // forever-running output above the handoff divider, live and in SQLite.
    if (payload.providerSwitch) {
      ctx.sessions.get(payload.threadId)?.structuredSession?.forceCompleteTurn?.();
      ctx.runtimeEventRouter.flush();
    }
    await ctx.closeThread({ threadId: payload.threadId });
    if (payload.predecessorLease && payload.predecessorLease.state !== "released") {
      // Retirement was not confirmed (unconfirmed PTY exit / failed structured
      // dispose): the predecessor keeps the slot and no successor may start.
      payload.resourceLease?.cancel();
      throw new Error(
        `Thread ${payload.threadId} predecessor retirement was not confirmed; replacement not started.`,
      );
    }
    if (ctx.pendingStartAborts.delete(payload.threadId)) {
      ctx.pendingStartInterrupts.delete(payload.threadId);
      payload.resourceLease?.cancel();
      ctx.markExecutorStartNotAttempted(payload.threadId);
      return { threadId: payload.threadId };
    }

    // Project switches sit beneath the thread's own choices; both are re-read per launch.
    const launchPluginOverrides = resolveLaunchPluginOverrides(
      payload.projectPluginOverrides,
      runtimeConfig.pluginOverrides,
    );
    // Preparation has not reached the PTY factory; its attempt clears this marker.
    ctx.markExecutorStartNotAttempted(payload.threadId);
    const pluginContributions = (await ctx.options.resolvePluginLaunchContributions?.(
      executionLocation,
      payload.agentKind,
      {
        includeExternalServers: true,
        ...(launchPluginOverrides ? { pluginOverrides: launchPluginOverrides } : {}),
        ...(payload.segments?.some((segment) => segment.kind === "skill" && segment.pluginId)
          ? { nativePluginAdapter: adapter }
          : {}),
      },
    )) ?? { mcpServers: [], builtInMcpServerIds: [], nativePlugins: [] };
    const nativePlugins = pluginContributions.nativePlugins;
    const mentionSegments = payload.segments
      ? resolveThreadMentionSegments(payload.segments)
      : undefined;
    const wslSegments = mentionSegments
      ? await rewriteSegmentsForWsl(mentionSegments, executionLocation, {
          preserveImageAttachments:
            useStructuredFlow && adapter.capabilities.readsImageAttachmentsFromHost !== false,
          preservePdfAttachments:
            useStructuredFlow && adapter.capabilities.readsPdfAttachmentsFromHost === true,
        })
      : undefined;
    // Terminal skills fallback: skill segments the CLI can't resolve natively
    // become short path-hint text before the prompt is typed into the PTY.
    // Structured turns keep the raw segments (they use inline injection).
    const policySegments = wslSegments?.some((segment) => segment.kind === "skill")
      ? ((await ctx.options.filterPluginSkillSegments?.({
          agentKind: payload.agentKind,
          projectLocation: executionLocation,
          presentationMode: requestedPresentation,
          nativePlugins,
          segments: wslSegments,
          ...(launchPluginOverrides ? { pluginOverrides: launchPluginOverrides } : {}),
        })) ?? wslSegments)
      : wslSegments;
    let effectiveSegments =
      !useStructuredFlow && policySegments?.some((segment) => segment.kind === "skill")
        ? ((await ctx.options.rewriteTerminalSkillSegments?.({
            agentKind: payload.agentKind,
            projectLocation: executionLocation,
            nativePlugins,
            segments: policySegments,
          })) ?? policySegments)
        : policySegments;
    const formatPrompt = (segments: PromptSegment[]): string =>
      adapter.formatPromptSegments?.(segments) ?? defaultFormatPromptSegments(segments);
    let initialPrompt =
      effectiveSegments && effectiveSegments.length > 0
        ? formatPrompt(effectiveSegments)
        : payload.prompt.trim();
    // Portable-skills fallback for the initial structured turn: inline SKILL.md
    // instructions for invoked skills this provider can't load natively.
    const inlineSkillInstructions =
      useStructuredFlow && effectiveSegments?.some((segment) => segment.kind === "skill")
        ? await ctx.options.buildSkillTurnInjection?.({
            agentKind: payload.agentKind,
            projectLocation: executionLocation,
            nativePlugins,
            segments: effectiveSegments,
          })
        : undefined;
    const shouldQueueInitialPrompt =
      !payload.sessionRef &&
      isServerControlled &&
      usesTerminalPresentation &&
      initialPrompt.length > 0 &&
      adapter.isReadyForInitialPrompt !== undefined;

    // Preparation can yield to Stop before a provider handle exists. Preserve
    // its settled state instead of admitting new input after the abort.
    if (ctx.pendingStartAborts.delete(payload.threadId)) {
      ctx.pendingStartInterrupts.delete(payload.threadId);
      payload.resourceLease?.cancel();
      ctx.markExecutorStartNotAttempted(payload.threadId);
      return { threadId: payload.threadId };
    }

    // Optimistic user_message: an explicit GUI prompt is new input on a fresh
    // or resumed open. An empty prompt stays load-only. Surface the user's
    // typed text in the chat pane immediately — before the slow
    // structured-session work (process spawn + ACP handshake +
    // newSession/loadSession) runs. This emission is paired with the GUI
    // startTurn guard below: `openThread` cannot carry a prompt, so on a
    // resumed open this is the only path that admits the user's text as a
    // canonical user row and binds the turn to it. An empty prompt stays
    // load-only. When the renderer has already painted an optimistic message
    // and shipped its id with the payload, we reuse that id end-to-end so the
    // chat pane never sees a duplicate.
    // A changed answering model records its divider ahead of the prompt; the
    // launch's `previousTurnModel` seeds threads this host has not run yet.
    if (!payload.providerSwitch && !usesTerminalPresentation && initialPrompt.length > 0) {
      ctx.noteTurnModel(payload.threadId, runtimeConfig.model, {
        seedModel: payload.previousTurnModel,
        requestedItemId: payload.modelSwitchItemId,
      });
    }
    let optimisticUserMessageItemId =
      !payload.providerSwitch && !usesTerminalPresentation && initialPrompt.length > 0
        ? ctx.emitOptimisticUserMessage(
            payload.threadId,
            initialPrompt,
            payload.segments,
            payload.userMessageItemId,
            {
              ...(payload.questionAnswer ? { questionAnswer: payload.questionAnswer } : {}),
              ...(runtimeConfig.model.trim() ? { model: runtimeConfig.model } : {}),
              ...(payload.automaticPrompt ? { automatic: true } : {}),
            },
          )
        : undefined;
    const mcpLaunchSnapshotBase = {
      disabledBuiltInMcpServerIds: payload.disabledBuiltInMcpServerIds ?? [],
      disabledBuiltInMcpTools: payload.disabledBuiltInMcpTools ?? {},
      pluginBuiltInMcpServerIds: pluginContributions.builtInMcpServerIds,
      ...(payload.projectPluginOverrides
        ? { projectPluginOverrides: payload.projectPluginOverrides }
        : {}),
    };
    const optimisticMcpLaunchSnapshot: McpLaunchSnapshot = {
      mcpServers: [],
      ...mcpLaunchSnapshotBase,
    };
    const optimisticLaunchConfig = this.resolveMcpLaunchConfig(
      workspaceLaunchConfig(
        executionLocation,
        runtimeConfig,
        adapter,
        optimisticMcpLaunchSnapshot.disabledBuiltInMcpServerIds,
        optimisticMcpLaunchSnapshot.pluginBuiltInMcpServerIds,
        payload.projectLocation,
      ),
      optimisticMcpLaunchSnapshot,
      adapter,
      payload.threadId,
      executionLocation,
      requestedPresentation,
    );
    if (optimisticUserMessageItemId) {
      this.emitOptimisticWorkingState(payload.threadId, runtimeConfig, optimisticLaunchConfig);
    }

    // Prime the user's interactive-shell env (fnm / nvm / asdf / mise cd-hooks
    // applied at the project root) before any agent process — structured or
    // PTY — is spawned. Electron-from-Finder inherits launchd's skeleton PATH,
    // so without this the spawned CLI picks up homebrew node instead of the
    // project-pinned version. Memoized per cwd; the later prime before the PTY
    // launch is a no-op after this.
    await Promise.all([
      shouldPrimeNativeProjectShellEnv(executionLocation)
        ? primeProjectShellEnv(executionLocation.path)
        : undefined,
      this.ctx.options.prepareSkillsForLaunch?.(executionLocation, payload.agentKind),
    ]);

    const mcpIdentity = {
      threadId: payload.threadId,
      title: initialPrompt.split("\n", 1)[0]?.trim() ?? "",
    };
    // Every provider translator keys its output record by `server.name`, so a
    // plugin server sharing a name with a user-configured one would silently
    // replace it — dropping the user's headers and tokens. The user's own
    // servers win; the colliding plugin server is skipped.
    const userMcpServers = payload.mcpServers ?? [];
    const userMcpServerNames = new Set(userMcpServers.map((server) => server.name));
    const pluginMcpServers = pluginContributions.mcpServers.filter(
      (server) => !userMcpServerNames.has(server.name),
    );
    let mcpServers = resolveEnabledMcpServers([...userMcpServers, ...pluginMcpServers]);
    if (this.ctx.options.applyMcpServerAuthorization) {
      mcpServers = await this.ctx.options.applyMcpServerAuthorization(
        mcpServers,
        executionLocation,
        { defer: adapter.supportsDeferredMcpAuthorization === true },
      );
    }
    if (
      (requestedPresentation === "gui" || adapter.poolsDirectoryMcp === true) &&
      this.ctx.options.mcpApps
    ) {
      mcpServers = await this.ctx.options.mcpApps.prepare(
        payload.threadId,
        mcpServers,
        executionLocation,
        adapter.poolsDirectoryMcp ? { pooled: true } : undefined,
      );
    }
    if (this.ctx.options.prepareMcpToolFilters) {
      mcpServers = await this.ctx.options.prepareMcpToolFilters(mcpServers, executionLocation, {
        ...(requestedPresentation === "gui" &&
        !adapter.poolsDirectoryMcp &&
        this.ctx.options.mcpApps
          ? { remoteViaStdio: true }
          : {}),
        ...(adapter.mcpRequiresStdioCwdProxy ? { proxyStdioCwd: true } : {}),
        ...(adapter.mcpRequiresPortableSchemaPatterns ? { omitInvalidSchemaPatterns: true } : {}),
        ...(adapter.mcpMaxSchemaDepth !== undefined
          ? { maxSchemaDepth: adapter.mcpMaxSchemaDepth }
          : {}),
        ...(requestedPresentation === "gui" && adapter.mcpRequiresConnectionFailureIsolation
          ? { isolateConnectionFailures: true }
          : {}),
      });
    }
    const mcpLaunchSnapshot: McpLaunchSnapshot = {
      mcpServers,
      ...mcpLaunchSnapshotBase,
    };
    const launchConfig = this.resolveMcpLaunchConfig(
      workspaceLaunchConfig(
        executionLocation,
        runtimeConfig,
        adapter,
        mcpLaunchSnapshot.disabledBuiltInMcpServerIds,
        mcpLaunchSnapshot.pluginBuiltInMcpServerIds,
        payload.projectLocation,
      ),
      mcpLaunchSnapshot,
      adapter,
      payload.threadId,
      executionLocation,
      requestedPresentation,
    );
    ctx.pendingLaunchConfigs?.set(payload.threadId, launchConfig);
    try {
      let threadMentionToolsAvailable = false;
      let crossHostThreadReadsAvailable = false;
      const resolvedMcpServers = await this.resolveMcpServersForLaunch({
        location: executionLocation,
        config: launchConfig,
        mcpLaunchSnapshot,
        identity: mcpIdentity,
        crossagentThreadId: payload.threadId,
        adapter,
        presentationMode: requestedPresentation,
        ...(earlyAppControls ? { appControlsResolution: earlyAppControls } : {}),
        onAppControlsResolved: (appControls) => {
          threadMentionToolsAvailable = hasThreadMentionTools(
            appControls,
            mcpLaunchSnapshot,
            adapter,
            requestedPresentation,
          );
          crossHostThreadReadsAvailable = hasThreadMentionTools(
            appControls,
            mcpLaunchSnapshot,
            adapter,
            requestedPresentation,
            true,
          );
        },
      });
      // A fork handoff reads its source thread through the mention in its own
      // prompt (see `buildForkMentionLaunchInput`), so its whole context rides on
      // `read_thread` resolving. When it does not, no mention is readable, so
      // degrade the way a "thread-transcript" switch does — drop them all, start
      // anyway, and say so — rather than failing a launch the user did not
      // hand-write. Launches without the marker (a mention the user typed
      // themselves) still fail loudly below.
      const handoffMentionUnresolved =
        payload.mentionHandoff === true &&
        !(hasForeignMention ? crossHostThreadReadsAvailable : threadMentionToolsAvailable) &&
        payload.segments?.some((segment) => segment.kind === "thread") === true;
      if (handoffMentionUnresolved) {
        effectiveSegments = effectiveSegments?.filter(
          (segment) => !isResolvedThreadMentionSegment(segment),
        );
        initialPrompt =
          effectiveSegments && effectiveSegments.length > 0
            ? formatPrompt(effectiveSegments)
            : payload.prompt.trim();
      }
      // A "thread-transcript" switch (chat → chat) keeps the thread id and the
      // whole transcript, so the incoming provider reads the prior conversation
      // straight from the app database instead of being handed a summary. Every
      // other handoff already carries its context in the prompt and must not get
      // the instruction on top of it.
      const handsOverTranscript = payload.providerSwitch?.contextStrategy === "thread-transcript";
      const handoffInstruction =
        handsOverTranscript && payload.providerSwitch && threadMentionToolsAvailable
          ? buildProviderHandoffInstruction(payload.threadId, payload.providerSwitch.fromAgentKind)
          : undefined;
      // The client skipped extraction because it expected this session to resolve
      // `read_thread`, and it did not. Nothing here can rebuild the context (the
      // previous provider's session is already closed), so the thread says so
      // instead of leaving the user with a provider that silently lost the
      // conversation. Emitted below, after the handoff divider and the user's
      // message, so it reads as a note on the new provider's first turn.
      const transcriptHandoffLost = handsOverTranscript && !threadMentionToolsAvailable;
      const inlineInstructions =
        inlineSkillInstructions && handoffInstruction
          ? `${handoffInstruction}\n\n${inlineSkillInstructions}`
          : (handoffInstruction ?? inlineSkillInstructions);
      // Context for the initial prompt only; never stored on the session.
      const initialTurnContext = useStructuredFlow
        ? formatTurnClientContext(payload.clientContext)
        : undefined;
      const initialTurnText = {
        prompt: initialPrompt,
        ...(inlineInstructions ? { inlineInstructions } : {}),
        ...(initialTurnContext ? { turnContext: initialTurnContext } : {}),
      };
      if (
        payload.segments?.some((segment) => segment.kind === "thread") &&
        !(hasForeignMention ? crossHostThreadReadsAvailable : threadMentionToolsAvailable) &&
        payload.mentionHandoff !== true
      ) {
        throw new Error(
          "Thread mentions require the Poracode read_thread tool, but it is unavailable for this session.",
        );
      }
      const structuredSession = await this.createStructuredSession(
        adapter,
        payload.threadId,
        payload.agentKind,
        executionLocation,
        launchConfig,
        resolvedMcpServers,
        mcpIdentity,
        mcpLaunchSnapshot,
        payload.sessionRef,
        requestedPresentation,
        executionWorkspaceScope,
      );
      // Tracks a created-but-unpublished provider handle so every escape path
      // retires it before the admission slot is settled: a rejected dispose
      // retains the slot instead of freeing capacity for a possibly-live process.
      const unpublishedAttempt = this.trackUnpublishedHandle(
        payload.resourceLease,
        structuredSession,
      );
      if (executionWorkspaceScope?.additionalDirectories.length && !structuredSession?.openThread) {
        await unpublishedAttempt.abandon();
        throw new Error("Approved workspace factory must provide a structured GUI open.");
      }
      const abortPendingStart = async (): Promise<boolean> => {
        if (!ctx.pendingStartAborts.delete(payload.threadId)) {
          return false;
        }
        ctx.pendingStartInterrupts.delete(payload.threadId);
        await unpublishedAttempt.abandon();
        ctx.markExecutorStartNotAttempted(payload.threadId);
        return true;
      };
      if (await abortPendingStart()) {
        return { threadId: payload.threadId };
      }

      if (structuredSession?.activate) {
        try {
          await structuredSession.activate();
        } catch (error) {
          await unpublishedAttempt.abandon();
          if (ctx.pendingStartInterrupts.delete(payload.threadId)) {
            return { threadId: payload.threadId };
          }
          throw error;
        }
      }
      if (await abortPendingStart()) {
        return { threadId: payload.threadId };
      }

      let openedStructuredThreadId: string | undefined;
      if (structuredSession?.openThread) {
        try {
          openedStructuredThreadId = structuredSession.supportsOpenCancellation
            ? await this.awaitPendingStart(payload.threadId, () =>
                structuredSession.openThread!(launchConfig, payload.sessionRef),
              )
            : await structuredSession.openThread(launchConfig, payload.sessionRef);
          if (payload.attemptOutcome) payload.attemptOutcome.providerSessionTouched = true;
        } catch (error) {
          // Capture before dispose: some handles retire their getter with their
          // transport. Failed configuration must not lose an allocated identity.
          let allocatedRef: SessionRef | undefined;
          try {
            allocatedRef = structuredSession.getSessionRef?.();
          } catch {
            // A broken optional getter must not bypass owned-handle retirement.
          }
          if (allocatedRef && payload.attemptOutcome) {
            payload.attemptOutcome.providerSessionTouched = true;
          }
          // Custody follows the presentation this pipeline actually opened, not
          // the base terminal capability: a GUI runtime's declared resume support
          // decides whether its retained native ref stays usable.
          const canResumeWithConfig = capabilitiesForPresentation(
            adapter.capabilities,
            requestedPresentation,
          ).supportsResume;
          const failure = retainUnpublishedStartSessionRef(
            error,
            payload.threadId,
            payload.agentKind,
            allocatedRef,
            canResumeWithConfig,
          );
          try {
            await unpublishedAttempt.abandon();
          } catch (retirementError) {
            retainUnpublishedStartSessionRef(
              failure,
              payload.threadId,
              payload.agentKind,
              undefined,
            );
            throw retainUnpublishedStartSessionRef(
              retirementError,
              payload.threadId,
              payload.agentKind,
              allocatedRef,
              canResumeWithConfig,
            );
          }
          if (error instanceof PendingStartCancelledError) return { threadId: payload.threadId };
          if (ctx.pendingStartInterrupts.delete(payload.threadId)) {
            publishUnpublishedStartInterruption(payload.threadId, failure, ctx.runtimeEventRouter);
            return { threadId: payload.threadId };
          }
          throw failure;
        }
      }
      if (await abortPendingStart()) {
        return { threadId: payload.threadId };
      }

      if (!usesTerminalPresentation) {
        if (!structuredSession) {
          throw new Error(
            `Agent ${payload.agentKind} does not support ${requestedPresentation} presentation.`,
          );
        }
        if (payload.providerSwitch) {
          ctx.emitProviderHandoff(
            payload.threadId,
            payload.providerSwitch.fromAgentKind,
            payload.agentKind,
            payload.providerSwitch.handoffItemId,
          );
        }
        // Provider-switch input follows the handoff divider, once the provider
        // session has opened. Fresh and resumed GUI prompts admitted above keep
        // their existing canonical row; reuse the client's id on this delayed
        // path too, so every explicit prompt is shown and sent exactly once.
        // A prompt-less reopen paints nothing and starts no turn.
        if (optimisticUserMessageItemId === undefined && initialPrompt.length > 0) {
          // The early paint above already noted the model for ordinary
          // launches; this delayed path covers provider switches, whose
          // baseline restarts with the new provider's model.
          ctx.noteTurnModel(
            payload.threadId,
            runtimeConfig.model,
            payload.providerSwitch
              ? { resetBaseline: true }
              : {
                  seedModel: payload.previousTurnModel,
                  requestedItemId: payload.modelSwitchItemId,
                },
          );
          optimisticUserMessageItemId = ctx.emitOptimisticUserMessage(
            payload.threadId,
            initialPrompt,
            payload.segments,
            payload.userMessageItemId,
            {
              ...(payload.questionAnswer ? { questionAnswer: payload.questionAnswer } : {}),
              ...(runtimeConfig.model.trim() ? { model: runtimeConfig.model } : {}),
              ...(payload.automaticPrompt ? { automatic: true } : {}),
            },
          );
          this.emitOptimisticWorkingState(payload.threadId, runtimeConfig, optimisticLaunchConfig);
        }
        if (transcriptHandoffLost || handoffMentionUnresolved) {
          ctx.runtimeEventRouter.append(payload.threadId, {
            type: "warning",
            threadId: payload.threadId,
            message: handoffMentionUnresolved
              ? msg("supervisor.forkTranscriptUnavailable", { agent: adapter.label })
              : msg("supervisor.handoffTranscriptUnavailable", { agent: adapter.label }),
          });
        }
        const resolvedSessionRef =
          payload.sessionRef ??
          structuredSession?.getSessionRef?.() ??
          (openedStructuredThreadId ? createKnownSessionRef(openedStructuredThreadId) : undefined);
        const startInterrupted = ctx.pendingStartInterrupts.delete(payload.threadId);
        await resolveTerminalColorEnvAsync(payload.projectLocation);
        if (await abortPendingStart()) {
          return { threadId: payload.threadId };
        }
        let session: SessionRuntime;
        try {
          session = this.spawnThread({
            threadId: payload.threadId,
            adapter,
            agentKind: payload.agentKind,
            ...(executionLocation !== payload.projectLocation
              ? { logicalProjectLocation: payload.projectLocation }
              : {}),
            projectLocation: executionLocation,
            ...(payload.workspaceScope ? { workspaceScope: payload.workspaceScope } : {}),
            ...(executionWorkspaceScope ? { executionWorkspaceScope } : {}),
            config: runtimeConfig,
            initialSize: payload.initialSize,
            launchPrompt: "",
            ...(payload.initialInstructions
              ? { initialInstructions: payload.initialInstructions }
              : {}),
            structuredSession,
            ...(payload.resourceLease ? { resourceLease: payload.resourceLease } : {}),
            ...(resolvedSessionRef ? { sessionRef: resolvedSessionRef } : {}),
            presentationMode: requestedPresentation,
            initialStatus: optimisticUserMessageItemId && !startInterrupted ? "working" : "idle",
            initialAttention: optimisticUserMessageItemId && !startInterrupted ? "working" : "none",
            suppressInitialStructuredIdle:
              optimisticUserMessageItemId !== undefined && !startInterrupted,
            mcpLaunchSnapshot,
            ...(mcpIdentity.title ? { mcpTitle: mcpIdentity.title } : {}),
            threadMentionToolsAvailable,
            crossHostThreadReadsAvailable,
            launchConfig,
            ...(predecessorCrewBriefDelivered !== undefined
              ? { crewBriefDelivered: predecessorCrewBriefDelivered }
              : {}),
            ...(predecessorCrewLeadEditedFiles ? { crewLeadEditedFiles: true } : {}),
            crossagentsMcpAttached: hasCrossagentsMcp(resolvedMcpServers),
            crossagentsMcpAvailable: ctx.options.crossagentMcp !== undefined,
            nativePlugins,
          });
        } catch (error) {
          await unpublishedAttempt.abandon();
          throw error;
        }
        unpublishedAttempt.detach();
        // Initial admission after a successful open — a first turn or a resume
        // whose payload carries an explicit new prompt. Paired with the
        // optimistic emission above so the canonical user row and this turn
        // share one id (the renderer's when it supplied one). An empty-prompt
        // resume stays load-only.
        if (!startInterrupted && initialPrompt.length > 0 && structuredSession.startTurn) {
          const stopGeneration = session.stopGeneration ?? 0;
          const grant = grantCrossHostPrompt(ctx.options, payload.threadId, {
            prompt: initialPrompt,
            config: launchConfig,
            ...(payload.segments ? { displaySegments: payload.segments } : {}),
            ...(optimisticUserMessageItemId
              ? { userMessageItemId: optimisticUserMessageItemId }
              : {}),
            ...(payload.trustedUserPrompt ? { trustedUserPrompt: true } : {}),
          });
          const staged = grant ? await grant : undefined;
          if (
            staged &&
            (!ctx.isCurrentSession(session) || (session.stopGeneration ?? 0) !== stopGeneration)
          ) {
            await ctx.options.revokeCrossHostThreadReads!(payload.threadId, staged.grantId);
            return { threadId: payload.threadId };
          }
          const textOptions = structuredTurnTextOptions(session, {
            ...initialTurnText,
            config: launchConfig,
          });
          const admission = trackPromptAdmission(
            session,
            ctx.options,
            () =>
              ctx.isCurrentSession(session) &&
              (session.stopGeneration ?? 0) === stopGeneration &&
              !session.ignoreExit,
            staged?.grantId,
          );
          const startOptions = {
            ...(optimisticUserMessageItemId
              ? { userMessageItemId: optimisticUserMessageItemId }
              : {}),
            ...(payload.questionAnswer ? { questionAnswer: payload.questionAnswer } : {}),
            ...textOptions,
            onPromptSubmitted: () => {
              if (admission.accept()) textOptions.onPromptSubmitted?.();
            },
            ...(staged ? { onPromptRejected: () => admission.cancel() } : {}),
          };
          let startTurn: Promise<void | StructuredTurnResult>;
          try {
            startTurn = structuredSession.startTurn(
              initialPrompt,
              launchConfig,
              effectiveSegments,
              startOptions,
            );
          } catch (error) {
            admission.cancel();
            throw error;
          }
          void startTurn.then(
            (result) => {
              admission.completeWithoutCallback();
              if (
                ctx.isCurrentSession(session) &&
                (session.stopGeneration ?? 0) === stopGeneration
              ) {
                settleStructuredStartupWithoutTurn(session, result, ctx.outputPipeline);
                if (!session.ignoreExit && isCompletedWithoutTurn(result))
                  ctx.onStructuredTurnCompletedWithoutTurn(session);
              }
            },
            (error) => {
              admission.cancel();
              if (
                !session.ignoreExit &&
                ctx.isCurrentSession(session) &&
                (session.stopGeneration ?? 0) === stopGeneration
              )
                ctx.failStructuredSession(session, error);
            },
          );
        }
        return { threadId: payload.threadId };
      }

      let initialInstructionsApplied = false;
      // The initial dispatch runs before `spawnThread` publishes the runtime, so
      // its flag and admission state live here until the session exists, then
      // follow the session. Admission is tracked explicitly: a rejection before
      // or after publication must leave the reminder owed unless the provider
      // admitted the prompt that carried it.
      let pendingCrewLeadEditedFiles = predecessorCrewLeadEditedFiles === true;
      let initialTurnAdmitted = false;
      // Whether this launch dispatches its own first turn below instead of
      // queuing it. That turn owns the predecessor's owed crew reminder; only
      // a launch that does not dispatch it keeps the reminder on the spawned
      // runtime for the prompt that follows. Capturing the bound method keeps
      // the guard and the call narrowed to the same callable.
      const startInitialTurn = structuredSession?.startTurn?.bind(structuredSession);
      const dispatchesInitialTurn =
        !payload.sessionRef &&
        useStructuredFlow &&
        initialPrompt.length > 0 &&
        !shouldQueueInitialPrompt &&
        startInitialTurn !== undefined;
      if (dispatchesInitialTurn) {
        const grant = grantCrossHostPrompt(ctx.options, payload.threadId, {
          prompt: initialPrompt,
          config: launchConfig,
          ...(payload.segments ? { displaySegments: payload.segments } : {}),
          ...(payload.trustedUserPrompt ? { trustedUserPrompt: true } : {}),
        });
        const staged = grant ? await grant : undefined;
        if (staged && ctx.pendingStartAborts.has(payload.threadId)) {
          await ctx.options.revokeCrossHostThreadReads!(payload.threadId, staged.grantId);
          await abortPendingStart();
          return { threadId: payload.threadId };
        }
        const initialTarget = {
          structuredSession,
          slashCommands: ctx.sessions.get(payload.threadId)?.slashCommands,
          config: runtimeConfig,
          launchConfig,
          mcpLaunchSnapshot,
          adapter,
          presentationMode: requestedPresentation,
          ...(pendingInitialInstructions ? { pendingInitialInstructions } : {}),
          onInitialInstructionsApplied: () => {
            pendingInitialInstructions = undefined;
            initialInstructionsApplied = true;
            const active = ctx.sessions.get(payload.threadId);
            if (active && active.pendingInitialInstructions === payload.initialInstructions) {
              active.pendingInitialInstructions = undefined;
              active.onInitialInstructionsApplied?.();
            }
          },
          crossagentsMcpAttached: hasCrossagentsMcp(resolvedMcpServers),
          crossagentsMcpAvailable: ctx.options.crossagentMcp !== undefined,
          ...(predecessorCrewBriefDelivered !== undefined
            ? { crewBriefDelivered: predecessorCrewBriefDelivered }
            : {}),
          // Until the runtime is published, the local flag is the only copy;
          // afterwards the session is authoritative so in-turn edits count.
          get crewLeadEditedFiles(): boolean | undefined {
            return (
              ctx.sessions.get(payload.threadId)?.crewLeadEditedFiles ??
              (pendingCrewLeadEditedFiles ? true : undefined)
            );
          },
          set crewLeadEditedFiles(value: boolean | undefined) {
            pendingCrewLeadEditedFiles = value === true;
            const active = ctx.sessions.get(payload.threadId);
            if (active) active.crewLeadEditedFiles = value;
          },
          get crewLeadEditGeneration(): number | undefined {
            return ctx.sessions.get(payload.threadId)?.crewLeadEditGeneration;
          },
          onCrewBriefDelivered: (fingerprint: string) => {
            pendingCrewBriefDelivered = fingerprint;
            const active = ctx.sessions.get(payload.threadId);
            if (active) active.crewBriefDelivered = fingerprint;
          },
        };
        const initialTextOptions = structuredTurnTextOptions(initialTarget, {
          ...initialTurnText,
          config: launchConfig,
        });
        const admission = trackPromptAdmission(
          { threadId: payload.threadId } as SessionRuntime,
          ctx.options,
          () =>
            !ctx.pendingStartAborts.has(payload.threadId) &&
            (!publishedSession ||
              (ctx.isCurrentSession(publishedSession) &&
                (publishedSession.stopGeneration ?? 0) === 0 &&
                !publishedSession.ignoreExit)),
          staged?.grantId,
        );
        prepublishedAdmission = admission;
        this.pendingPromptAdmissions.set(payload.threadId, admission);
        void admission.promise.then(() => {
          if (this.pendingPromptAdmissions.get(payload.threadId) === admission)
            this.pendingPromptAdmissions.delete(payload.threadId);
        });
        const startOptions = {
          ...initialTextOptions,
          onPromptSubmitted: () => {
            if (!admission.accept()) return;
            initialTurnAdmitted = true;
            initialTextOptions.onPromptSubmitted?.();
          },
          ...(staged ? { onPromptRejected: () => admission.cancel() } : {}),
        };
        if (payload.attemptOutcome) payload.attemptOutcome.launchTurnDispatched = true;
        void startInitialTurn(initialPrompt, launchConfig, effectiveSegments, startOptions).then(
          () => admission.completeWithoutCallback(),
          (error) => {
            admission.cancel();
            console.error("[supervisor] initial turn failed:", error);
            // A failed dispatch never admitted the reminder it carried: the
            // spawned session still owes the predecessor's flag for its next
            // prompt. This can happen before the runtime is published, so the
            // local flag survives to the spawn below; a published session keeps
            // it directly.
            if (predecessorCrewLeadEditedFiles && !initialTurnAdmitted) {
              pendingCrewLeadEditedFiles = true;
            }
            const activeSession = ctx.sessions.get(payload.threadId);
            if (!activeSession) {
              return;
            }
            if (predecessorCrewLeadEditedFiles && !initialTurnAdmitted) {
              activeSession.crewLeadEditedFiles = true;
            }
            ctx.failStructuredSession(activeSession, error);
          },
        );
      }

      if (shouldQueueInitialPrompt) {
        await structuredSession?.ensureResumeArtifacts?.();
      }

      const deferToTerminal = adapter.shouldDeferPromptToTerminal?.(runtimeConfig) ?? false;
      // Use `initialPrompt` (the adapter-formatted version with `~/` shortening
      // and WSL path rewriting) so attachments hand off cleanly as the launch
      // arg instead of being staged for a deferred PTY-write.
      const launchPrompt = useStructuredFlow || deferToTerminal ? "" : initialPrompt;
      const launchOptionsWithMcp = this.composeLaunchOptions(
        adapter,
        structuredSession?.launchOptions,
        resolvedMcpServers,
        executionLocation,
        payload.threadId,
      );
      const argv = payload.sessionRef
        ? await adapter.buildResumeArgv(
            executionLocation,
            launchConfig,
            launchPrompt,
            payload.sessionRef,
            launchOptionsWithMcp,
          )
        : await adapter.buildLaunchArgv(
            executionLocation,
            launchConfig,
            launchPrompt,
            payload.sessionRef,
            launchOptionsWithMcp,
          );

      // Append CLI hook plugin args (e.g. Claude `--settings <path>`); env vars
      // (`PORACODE_HOOK_URL`, `PORACODE_HOOK_SECRET`, `PORACODE_THREAD_ID`,
      // `PORACODE_AGENT_KIND`, `PORACODE_HOOK_PROTOCOL_VERSION`) flow through
      // `spawnThread` → `agentEnv` so they end up in the PTY env on every
      // platform (WSL, win32, posix). Failure to resolve plugin extras silently
      // degrades to L2 — the supervisor must never block thread creation on
      // the hook-plugin plumbing.
      const cliHookExtras = await ctx.cliHookPlugin.resolveCliHookPluginExtras(
        payload.threadId,
        payload.agentKind,
        executionLocation,
        resolvedMcpServers,
      );
      if (cliHookExtras.extraArgs.length > 0) {
        argv.args = mergeCliHookExtraArgs(
          adapter,
          argv.args,
          cliHookExtras.extraArgs,
          launchPrompt,
          payload.sessionRef,
        );
      }
      try {
        argv.args = await applyLaunchArgsConfigRewrite(
          adapter,
          argv.args,
          runtimeConfig,
          executionLocation,
        );
      } catch (error) {
        await argv.cleanup?.();
        await unpublishedAttempt.abandon();
        throw error;
      }
      if (shouldPrimeNativeProjectShellEnv(executionLocation)) {
        await primeProjectShellEnv(executionLocation.path);
      }
      const command = await resolveLaunchSpec(executionLocation, argv);

      const keepStructuredSession = structuredSession && useStructuredFlow;
      if (structuredSession && !keepStructuredSession) {
        unpublishedAttempt.detach();
        // Discarding a non-kept handle must not silently drop a failed
        // disposal: a rejection retains {lease, handle} custody so a later
        // start can retry the cleanup instead of leaking the reservation.
        await ctx.retirement.discardStructuredHandle(payload.resourceLease, structuredSession);
      }
      if (ctx.pendingStartAborts.delete(payload.threadId)) {
        ctx.pendingStartInterrupts.delete(payload.threadId);
        await unpublishedAttempt.abandon();
        await command.cleanup?.();
        ctx.markExecutorStartNotAttempted(payload.threadId);
        return { threadId: payload.threadId };
      }

      const resolvedSessionRef = payload.sessionRef ?? command.sessionRef;
      await resolveTerminalColorEnvAsync(payload.projectLocation);
      // This launch's own first turn records a fresher fingerprint than the
      // predecessor's delivery; otherwise the predecessor's still holds.
      const crewBriefDelivered = pendingCrewBriefDelivered ?? predecessorCrewBriefDelivered;
      let spawnAttempted = false;
      let grantId: string | undefined;
      try {
        if (
          !deferToTerminal &&
          !shouldQueueInitialPrompt &&
          launchPrompt &&
          payload.trustedUserPrompt
        ) {
          const grant = grantCrossHostPrompt(ctx.options, payload.threadId, {
            prompt: initialPrompt,
            config: launchConfig,
            ...(payload.segments ? { displaySegments: payload.segments } : {}),
            trustedUserPrompt: true,
          });
          if (grant) grantId = (await grant).grantId;
        }
        if (ctx.pendingStartAborts.delete(payload.threadId)) {
          ctx.pendingStartInterrupts.delete(payload.threadId);
          if (grantId) await ctx.options.revokeCrossHostThreadReads!(payload.threadId, grantId);
          await command.cleanup?.();
          await unpublishedAttempt.abandon();
          return { threadId: payload.threadId };
        }
        spawnAttempted = true;
        publishedSession = this.spawnThread({
          threadId: payload.threadId,
          adapter,
          agentKind: payload.agentKind,
          ...(executionLocation !== payload.projectLocation
            ? { logicalProjectLocation: payload.projectLocation }
            : {}),
          projectLocation: executionLocation,
          ...(payload.workspaceScope ? { workspaceScope: payload.workspaceScope } : {}),
          ...(executionWorkspaceScope ? { executionWorkspaceScope } : {}),
          config: runtimeConfig,
          initialSize: payload.initialSize,
          launchPrompt,
          command,
          ...(Object.keys(cliHookExtras.env).length > 0 ? { extraEnv: cliHookExtras.env } : {}),
          ...(keepStructuredSession ? { structuredSession } : {}),
          ...(keepStructuredSession && pendingInitialInstructions
            ? { initialInstructions: pendingInitialInstructions }
            : {}),
          ...(initialInstructionsApplied ? { initialInstructionsApplied: true } : {}),
          ...(payload.resourceLease ? { resourceLease: payload.resourceLease } : {}),
          ...(resolvedSessionRef ? { sessionRef: resolvedSessionRef } : {}),
          mcpLaunchSnapshot,
          ...(mcpIdentity.title ? { mcpTitle: mcpIdentity.title } : {}),
          threadMentionToolsAvailable,
          crossHostThreadReadsAvailable,
          launchConfig,
          crossagentsMcpAttached: hasCrossagentsMcp(resolvedMcpServers),
          crossagentsMcpAvailable: ctx.options.crossagentMcp !== undefined,
          ...(crewBriefDelivered !== undefined ? { crewBriefDelivered } : {}),
          ...((dispatchesInitialTurn ? pendingCrewLeadEditedFiles : predecessorCrewLeadEditedFiles)
            ? { crewLeadEditedFiles: true }
            : {}),
          nativePlugins,
          ...(shouldQueueInitialPrompt ? { pendingLaunchPrompt: initialPrompt } : {}),
          ...((shouldQueueInitialPrompt || deferToTerminal) && payload.trustedUserPrompt
            ? {
                pendingCrossHostTurn: {
                  prompt: initialPrompt,
                  config: launchConfig,
                  ...(payload.segments ? { displaySegments: payload.segments } : {}),
                  trustedUserPrompt: true,
                },
              }
            : {}),
          presentationMode: requestedPresentation,
          ...(deferToTerminal && !useStructuredFlow
            ? (() => {
                const preInputs = adapter.buildTerminalPreInputs?.(runtimeConfig);
                return {
                  ...(preInputs ? { pendingTerminalPreInputs: preInputs } : {}),
                  pendingTerminalPrompt: initialPrompt,
                  ...(effectiveSegments ? { pendingTerminalSegments: effectiveSegments } : {}),
                };
              })()
            : {}),
        });
        if (prepublishedAdmission) {
          const admissions = (publishedSession.pendingPromptAdmissions ??= new Set());
          admissions.add(prepublishedAdmission);
          void prepublishedAdmission.promise.then(() => admissions.delete(prepublishedAdmission!));
        }
        if (grantId) ctx.options.activateCrossHostThreadReads!(payload.threadId, grantId);
      } catch (error) {
        if (grantId)
          await ctx.options.revokeCrossHostThreadReads!(payload.threadId, grantId).catch(
            () => undefined,
          );
        try {
          if (!spawnAttempted) await command.cleanup?.();
        } finally {
          await unpublishedAttempt.abandon();
        }
        throw error;
      }
      unpublishedAttempt.detach();

      return { threadId: payload.threadId };
    } finally {
      if (!publishedSession) prepublishedAdmission?.cancel();
      if (ctx.pendingLaunchConfigs?.get(payload.threadId) === launchConfig) {
        ctx.pendingLaunchConfigs.delete(payload.threadId);
      }
    }
  }

  async restartThread(
    session: SessionRuntime,
    turn: QueuedStructuredTurn,
    options: Pick<StartTurnOptions, "onPromptSubmitted"> = {},
  ): Promise<void | StructuredTurnResult> {
    const ctx = this.ctx;
    const predecessorStopGeneration = session.stopGeneration ?? 0;
    const isCurrentRestart = () =>
      ctx.isCurrentSession(session) && (session.stopGeneration ?? 0) === predecessorStopGeneration;
    const { prompt } = turn;
    const turnConfig = session.workspaceScope ? snapshotWorkspaceConfig(turn.config) : turn.config;
    if (!session.sessionRef) {
      throw new Error("Session cannot be restarted without a known session reference.");
    }
    assertWorkspaceLaunchSupported(
      session.workspaceScope,
      session.adapter,
      session.presentationMode,
    );
    const executionWorkspaceScope = session.workspaceScope
      ? await resolveWorkspaceScope(
          snapshotWorkspaceScope(session.workspaceScope, effectiveProjectLocation(session)),
          turnConfig,
        )
      : undefined;
    const { location: executionLocation, config } = executionWorkspaceScope
      ? { location: executionWorkspaceScope.primaryLocation, config: turnConfig }
      : session.logicalProjectLocation
        ? await resolveThreadExecution(session.logicalProjectLocation, turnConfig)
        : { location: session.projectLocation, config: turnConfig };
    if (!isCurrentRestart()) return;
    const mcpLaunchSnapshot = session.mcpLaunchSnapshot;

    const adapter = adapterForLaunch(session.adapter, {
      location: executionLocation,
      config,
      ...(session.presentationMode ? { presentationMode: session.presentationMode } : {}),
      sessionRef: session.sessionRef,
    });
    const isServerControlled = adapter.capabilities.liveInputMode === "server";
    const usesTerminalPresentation =
      (session.presentationMode ?? adapter.capabilities.presentationMode) === "terminal";
    const useStructuredFlow = isServerControlled || !usesTerminalPresentation;
    // A retained failed cleanup for this thread is joined/retried before the
    // successor reservation, so a restart retry can free the slot instead of
    // hitting a duplicate-key refusal that looks like capacity exhaustion.
    if (ctx.retirement.hasAbandoned("agent-session", session.threadId)) {
      await ctx.retirement.retryAbandoned("agent-session", session.threadId);
    }
    if (!isCurrentRestart()) return;
    // Admit before teardown. A same-logical-thread replacement hands the single
    // slot over; a capacity refusal here leaves the live session untouched.
    const resourceLease = acquireOrHandoff(this.ctx.admission, session.resourceLease, {
      resourceClass: "agent-session",
      key: session.threadId,
    });
    const predecessorLease = session.resourceLease;
    session.ignoreExit = true;
    ctx.outputPipeline.clearSessionTimers(session);
    // Subagent maps from the prior session would otherwise leak across resume:
    // any unsubscribed buffers, lingering child→parent entries, and overlay
    // subscriptions from the dead session are stale once the structured
    // session is replaced. `closeThread` already does this on full teardown.
    ctx.runtimeEventRouter.clearAllForThread(session.threadId);
    const retirement = await ctx.retirement.retireAgentSession(session);
    if (!retirement.confirmed || (predecessorLease && predecessorLease.state !== "released")) {
      // Unconfirmed retirement: cancel the successor so no second generation
      // starts; the predecessor keeps the slot counted until it exits.
      resourceLease.cancel();
      throw new Error(
        `Thread ${session.threadId} predecessor retirement was not confirmed; restart not started.`,
        retirement.error !== undefined ? { cause: retirement.error } : undefined,
      );
    }
    if (retirement.error) {
      console.warn(
        `[supervisor] thread ${session.threadId} structured dispose failed after its process effect retired:`,
        retirement.error,
      );
    }
    if (!isCurrentRestart()) {
      resourceLease.cancel();
      return;
    }

    // Prime the user's interactive-shell env before respawning. See the same
    // call in `startThreadInner` — must run before the structured-session
    // spawn so the child inherits the project-pinned PATH, not launchd's.
    if (shouldPrimeNativeProjectShellEnv(executionLocation)) {
      await primeProjectShellEnv(executionLocation.path);
    }
    await this.ctx.options.prepareSkillsForLaunch?.(executionLocation, session.agentKind);
    if (!isCurrentRestart()) {
      resourceLease.cancel();
      return;
    }

    const mcpTitle = session.mcpTitle || prompt.split("\n", 1)[0]?.trim() || "";
    const mcpIdentity = {
      threadId: session.threadId,
      ...(mcpTitle ? { title: mcpTitle } : {}),
    };
    const launchConfig = this.resolveMcpLaunchConfig(
      workspaceLaunchConfig(
        executionLocation,
        config,
        adapter,
        mcpLaunchSnapshot.disabledBuiltInMcpServerIds,
        mcpLaunchSnapshot.pluginBuiltInMcpServerIds,
        effectiveProjectLocation(session),
      ),
      mcpLaunchSnapshot,
      adapter,
      session.threadId,
      executionLocation,
      session.presentationMode ?? adapter.capabilities.presentationMode,
    );
    ctx.pendingLaunchConfigs?.set(session.threadId, launchConfig);
    try {
      let threadMentionToolsAvailable = false;
      let crossHostThreadReadsAvailable = false;
      const resolvedMcpServers = await this.resolveMcpServersForLaunch({
        location: executionLocation,
        config: launchConfig,
        mcpLaunchSnapshot,
        identity: mcpIdentity,
        crossagentThreadId: session.threadId,
        adapter,
        ...(session.presentationMode ? { presentationMode: session.presentationMode } : {}),
        onAppControlsResolved: (appControls) => {
          threadMentionToolsAvailable = hasThreadMentionTools(
            appControls,
            mcpLaunchSnapshot,
            adapter,
            session.presentationMode ?? adapter.capabilities.presentationMode,
          );
          crossHostThreadReadsAvailable = hasThreadMentionTools(
            appControls,
            mcpLaunchSnapshot,
            adapter,
            session.presentationMode ?? adapter.capabilities.presentationMode,
            true,
          );
        },
      });
      if (!isCurrentRestart()) {
        resourceLease.cancel();
        return;
      }
      const structuredSession = await this.createStructuredSession(
        adapter,
        session.threadId,
        session.agentKind,
        executionLocation,
        launchConfig,
        resolvedMcpServers,
        mcpIdentity,
        mcpLaunchSnapshot,
        session.sessionRef,
        session.presentationMode,
        executionWorkspaceScope,
      ).catch((error: unknown) => {
        // A refused factory returned no handle to track. Retire the unused
        // successor reservation; the predecessor lease has its own custody.
        resourceLease.cancel();
        throw error;
      });
      const unpublishedAttempt = this.trackUnpublishedHandle(resourceLease, structuredSession);
      if (executionWorkspaceScope?.additionalDirectories.length && !structuredSession?.openThread) {
        await unpublishedAttempt.abandon();
        throw new Error("Approved workspace factory must provide a structured GUI open.");
      }
      if (!isCurrentRestart()) {
        await unpublishedAttempt.abandon();
        return;
      }

      if (structuredSession?.activate) {
        try {
          await structuredSession.activate();
        } catch (error) {
          await unpublishedAttempt.abandon();
          throw error;
        }
      }
      if (!isCurrentRestart()) {
        await unpublishedAttempt.abandon();
        return;
      }

      if (structuredSession?.openThread) {
        try {
          await structuredSession.openThread(launchConfig, session.sessionRef);
        } catch (error) {
          await unpublishedAttempt.abandon();
          throw error;
        }
      }
      if (!isCurrentRestart()) {
        await unpublishedAttempt.abandon();
        return;
      }

      if (!usesTerminalPresentation) {
        if (!structuredSession) {
          resourceLease.cancel();
          throw new Error(
            `Thread ${session.threadId} cannot restart without a structured session.`,
          );
        }
        let replacement: SessionRuntime;
        const hasPrompt = prompt.trim().length > 0 && structuredSession.startTurn !== undefined;
        await resolveTerminalColorEnvAsync(session.projectLocation);
        if (!isCurrentRestart()) {
          await unpublishedAttempt.abandon();
          return;
        }
        try {
          replacement = this.spawnThread({
            threadId: session.threadId,
            agentKind: session.agentKind,
            adapter,
            ...withLogicalProjectLocation(session),
            ...(session.workspaceScope
              ? {
                  workspaceScope: session.workspaceScope,
                  logicalProjectLocation: session.workspaceScope.primaryLocation,
                }
              : {}),
            ...(executionWorkspaceScope ? { executionWorkspaceScope } : {}),
            projectLocation: executionLocation,
            config,
            initialSize: session.terminalSize,
            launchPrompt: "",
            structuredSession,
            initialStatus: hasPrompt ? "working" : "idle",
            ...(session.pendingInitialInstructions
              ? { initialInstructions: session.pendingInitialInstructions }
              : {}),
            ...(session.crewLeadEditedFiles ? { crewLeadEditedFiles: true } : {}),
            ...(session.crewBriefDelivered !== undefined
              ? { crewBriefDelivered: session.crewBriefDelivered }
              : {}),
            initialAttention: hasPrompt ? "working" : "none",
            suppressInitialStructuredIdle: hasPrompt,
            resourceLease,
            sessionRef: session.sessionRef,
            mcpLaunchSnapshot,
            ...(mcpTitle ? { mcpTitle } : {}),
            threadMentionToolsAvailable,
            crossHostThreadReadsAvailable,
            launchConfig,
            crossagentsMcpAttached: hasCrossagentsMcp(resolvedMcpServers),
            crossagentsMcpAvailable: ctx.options.crossagentMcp !== undefined,
            ...(session.nativePlugins ? { nativePlugins: session.nativePlugins } : {}),
            presentationMode: session.presentationMode ?? adapter.capabilities.presentationMode,
          });
        } catch (error) {
          await unpublishedAttempt.abandon();
          throw error;
        }
        unpublishedAttempt.detach();
        if (ctx.pendingLaunchConfigs?.get(session.threadId) === launchConfig) {
          ctx.pendingLaunchConfigs.delete(session.threadId);
        }
        if (prompt.trim().length > 0 && structuredSession.startTurn) {
          const stopGeneration = replacement.stopGeneration ?? 0;
          const isCurrentDelivery = () =>
            ctx.isCurrentSession(replacement) &&
            (replacement.stopGeneration ?? 0) === stopGeneration &&
            !replacement.ignoreExit;
          const admission = trackPromptAdmission(replacement, ctx.options, isCurrentDelivery);
          let staged: Awaited<ReturnType<typeof grantCrossHostPrompt>>;
          try {
            const grant = grantCrossHostPrompt(ctx.options, session.threadId, turn);
            staged = grant ? await grant : undefined;
            if (staged) admission.attachGrant(staged.grantId);
          } catch (error) {
            admission.cancel();
            throw error;
          }
          if (!isCurrentDelivery()) {
            admission.cancel();
            throw new Error("Thread was stopped before the prompt was delivered.");
          }
          // A changed answering model records its divider ahead of the
          // prompt. Turn admission already noted it when the session was
          // live; noting again here is a no-op for the same model and covers
          // restarts admitted straight into this path.
          ctx.noteTurnModel(session.threadId, launchConfig.model, {
            requestedItemId: turn.modelSwitchItemId,
          });
          // Retry/recovery callers preserve the id of a user message that was
          // already broadcast before the old session stopped. Reuse it without
          // emitting another turn.started + item pair. A missing id means this
          // path owns the first canonical paint and must emit it now. A form
          // reply's id may be client-only; ensure its first durable paint carries
          // the answer metadata, without starting another turn for an existing id.
          // An automatic prompt's id is client-only too, and the provider's own
          // later emit carries no `automatic` flag, so the first durable paint
          // is made here (the flag survives because the first item.started wins).
          const needsFirstPaint = Boolean(turn.questionAnswer || turn.automatic);
          const optimisticItemId =
            (needsFirstPaint ? undefined : turn.userMessageItemId) ??
            ctx.emitOptimisticUserMessage(
              session.threadId,
              prompt,
              turn.displaySegments ?? turn.segments,
              turn.userMessageItemId,
              {
                ...(turn.questionAnswer ? { questionAnswer: turn.questionAnswer } : {}),
                ...(needsFirstPaint && turn.userMessageItemId ? { includeTurn: false } : {}),
                ...(launchConfig.model.trim() ? { model: launchConfig.model } : {}),
                ...(turn.automatic ? { automatic: true } : {}),
              },
            );
          const textOptions = structuredTurnTextOptions(replacement, turn);
          const onPromptSubmitted = () => {
            if (admission.accept()) {
              textOptions.onPromptSubmitted?.();
              options.onPromptSubmitted?.();
            }
          };
          const startOptions = {
            userMessageItemId: optimisticItemId,
            ...(turn.questionAnswer ? { questionAnswer: turn.questionAnswer } : {}),
            ...textOptions,
            onPromptSubmitted,
            ...(staged ? { onPromptRejected: () => admission.cancel() } : {}),
          };
          try {
            const cancelled = new Promise<never>((_resolve, reject) => {
              void admission.promise.then((accepted) => {
                if (!accepted)
                  reject(new Error("Thread was stopped before the prompt was delivered."));
              });
            });
            const providerTurn = structuredSession.startTurn(
              prompt,
              launchConfig,
              turn.segments,
              startOptions,
            );
            const result = await Promise.race([providerTurn, cancelled]);
            admission.completeWithoutCallback();
            if (staged && !(await admission.promise))
              throw new Error("Thread was stopped before the prompt was delivered.");
            if (
              ctx.isCurrentSession(replacement) &&
              (replacement.stopGeneration ?? 0) === stopGeneration
            ) {
              settleStructuredStartupWithoutTurn(replacement, result, ctx.outputPipeline);
              if (!replacement.ignoreExit && isCompletedWithoutTurn(result))
                ctx.onStructuredTurnCompletedWithoutTurn(replacement);
            }
            return result;
          } catch (error) {
            admission.cancel();
            if ((replacement.stopGeneration ?? 0) !== stopGeneration) throw error;
            // `spawnThread` has already replaced the old runtime in `sessions`.
            // Settle a failed replacement here, where its identity is still
            // available; the outer restart wrapper only knows the old session.
            // A newer replacement may have won the race, so never mutate a
            // runtime that is no longer current.
            if (replacement.ignoreExit) {
              if (staged) throw error;
              return;
            }
            if (ctx.isCurrentSession(replacement)) {
              ctx.failStructuredSession(replacement, error);
            }
            throw error;
          }
        }
        return;
      }

      const deferToTerminal = !useStructuredFlow && adapter.shouldDeferPromptToTerminal?.(config);
      const launchPrompt = useStructuredFlow || deferToTerminal ? "" : prompt;
      const cliHookExtras = await ctx.cliHookPlugin.resolveCliHookPluginExtras(
        session.threadId,
        session.agentKind,
        executionLocation,
        resolvedMcpServers,
      );
      if (!isCurrentRestart()) {
        await unpublishedAttempt.abandon();
        return;
      }
      const argv = await adapter.buildResumeArgv(
        executionLocation,
        launchConfig,
        launchPrompt,
        session.sessionRef,
        this.composeLaunchOptions(
          adapter,
          structuredSession?.launchOptions,
          resolvedMcpServers,
          executionLocation,
          session.threadId,
        ),
      );
      if (cliHookExtras.extraArgs.length > 0) {
        argv.args = mergeCliHookExtraArgs(
          adapter,
          argv.args,
          cliHookExtras.extraArgs,
          launchPrompt,
          session.sessionRef,
        );
      }
      try {
        argv.args = await applyLaunchArgsConfigRewrite(
          adapter,
          argv.args,
          config,
          executionLocation,
        );
      } catch (error) {
        await argv.cleanup?.();
        await unpublishedAttempt.abandon();
        throw error;
      }
      if (shouldPrimeNativeProjectShellEnv(executionLocation)) {
        await primeProjectShellEnv(executionLocation.path);
      }
      if (!isCurrentRestart()) {
        await unpublishedAttempt.abandon();
        await argv.cleanup?.();
        return;
      }
      const command = await resolveLaunchSpec(executionLocation, argv);

      const keepStructuredSession = structuredSession && useStructuredFlow;
      if (structuredSession && !keepStructuredSession) {
        unpublishedAttempt.detach();
        // See `startThreadInner`: a failed disposal is retained, not dropped.
        await ctx.retirement.discardStructuredHandle(resourceLease, structuredSession);
      }
      if (!isCurrentRestart()) {
        await unpublishedAttempt.abandon();
        await command.cleanup?.();
        return;
      }

      await resolveTerminalColorEnvAsync(session.projectLocation);
      if (!isCurrentRestart()) {
        await command.cleanup?.();
        await unpublishedAttempt.abandon();
        return;
      }
      let spawnAttempted = false;
      let grantId: string | undefined;
      let terminalAdmission: SessionRuntime["pendingTerminalAdmission"];
      try {
        if (!deferToTerminal && launchPrompt && turn.trustedUserPrompt) {
          const grant = grantCrossHostPrompt(ctx.options, session.threadId, turn);
          if (grant) grantId = (await grant).grantId;
        }
        if (!isCurrentRestart()) {
          if (grantId) await ctx.options.revokeCrossHostThreadReads!(session.threadId, grantId);
          await command.cleanup?.();
          await unpublishedAttempt.abandon();
          return;
        }
        spawnAttempted = true;
        const replacement = this.spawnThread({
          threadId: session.threadId,
          agentKind: session.agentKind,
          adapter,
          ...withLogicalProjectLocation(session),
          ...(session.workspaceScope
            ? {
                workspaceScope: session.workspaceScope,
                logicalProjectLocation: session.workspaceScope.primaryLocation,
              }
            : {}),
          ...(executionWorkspaceScope ? { executionWorkspaceScope } : {}),
          projectLocation: executionLocation,
          config,
          initialSize: session.terminalSize,
          launchPrompt,
          ...(deferToTerminal
            ? {
                pendingTerminalPrompt: prompt,
                ...(turn.segments ? { pendingTerminalSegments: turn.segments } : {}),
                ...(turn.trustedUserPrompt ? { pendingCrossHostTurn: turn } : {}),
              }
            : {}),
          command,
          ...(Object.keys(cliHookExtras.env).length > 0 ? { extraEnv: cliHookExtras.env } : {}),
          ...(keepStructuredSession ? { structuredSession } : {}),
          resourceLease,
          sessionRef: session.sessionRef,
          mcpLaunchSnapshot,
          ...(mcpTitle ? { mcpTitle } : {}),
          threadMentionToolsAvailable,
          crossHostThreadReadsAvailable,
          launchConfig,
          crossagentsMcpAttached: hasCrossagentsMcp(resolvedMcpServers),
          crossagentsMcpAvailable: this.ctx.options.crossagentMcp !== undefined,
          ...(session.nativePlugins ? { nativePlugins: session.nativePlugins } : {}),
          ...(session.presentationMode ? { presentationMode: session.presentationMode } : {}),
        });
        if (deferToTerminal && prompt) {
          const stopGeneration = replacement.stopGeneration ?? 0;
          terminalAdmission =
            replacement.pendingTerminalAdmission ??
            trackPromptAdmission(
              replacement,
              ctx.options,
              () =>
                ctx.isCurrentSession(replacement) &&
                (replacement.stopGeneration ?? 0) === stopGeneration,
            );
          replacement.pendingTerminalAdmission = terminalAdmission;
        }
        if (grantId) ctx.options.activateCrossHostThreadReads!(session.threadId, grantId);
      } catch (error) {
        if (grantId)
          await ctx.options.revokeCrossHostThreadReads!(session.threadId, grantId).catch(
            () => undefined,
          );
        try {
          if (!spawnAttempted) await command.cleanup?.();
        } finally {
          await unpublishedAttempt.abandon();
        }
        throw error;
      }
      if (terminalAdmission) {
        if (!(await terminalAdmission.promise))
          throw new Error("Thread was stopped before the prompt was delivered.");
        options.onPromptSubmitted?.();
      }
    } finally {
      if (ctx.pendingLaunchConfigs?.get(session.threadId) === launchConfig) {
        ctx.pendingLaunchConfigs.delete(session.threadId);
      }
    }
  }

  /**
   * Tracks a created-but-unpublished provider handle across a start/restart
   * attempt. `detach()` stops tracking when the handle is published or handed
   * to `discardStructuredHandle` (that path owns its own retention);
   * `abandon()` drops the handle first and then settles the admission slot
   * through the shared retirement owner, so a rejecting dispose retains
   * {lease, handle} custody instead of freeing capacity for a possibly-live
   * process.
   */
  private trackUnpublishedHandle(
    lease: HostResourceLease | undefined,
    handle: StructuredSessionHandle | undefined,
  ): { abandon: () => Promise<void>; detach: () => void } {
    let unpublished = handle;
    return {
      abandon: async () => {
        const pending = unpublished;
        unpublished = undefined;
        await this.ctx.retirement.abandonLease(
          lease,
          pending ? () => pending.dispose() : undefined,
        );
      },
      detach: () => {
        unpublished = undefined;
      },
    };
  }

  spawnThread(input: SpawnThreadInput): SessionRuntime {
    const workspaceScope =
      input.workspaceScope === undefined
        ? undefined
        : snapshotWorkspaceScope(input.workspaceScope, effectiveProjectLocation(input));
    const executionWorkspaceScope =
      input.executionWorkspaceScope === undefined
        ? undefined
        : snapshotWorkspaceScope(input.executionWorkspaceScope, input.projectLocation);
    assertWorkspaceLaunchSupported(workspaceScope, input.adapter, input.presentationMode);
    if (executionWorkspaceScope && !workspaceScope)
      throw new Error("Resolved workspace scope requires logical approval.");
    if (
      workspaceScope &&
      (!executionWorkspaceScope ||
        executionWorkspaceScope.revision !== workspaceScope.revision ||
        executionWorkspaceScope.additionalDirectories.length !==
          workspaceScope.additionalDirectories.length)
    )
      throw new Error("Workspace launch requires a complete resolved scope.");
    if (
      workspaceScope?.additionalDirectories.length &&
      (input.command || !input.structuredSession?.openThread)
    )
      throw new Error(
        "Approved workspace directories cannot launch through PTY or unstructured fallback.",
      );
    const ctx = this.ctx;
    const mcpLaunchSnapshot =
      input.mcpLaunchSnapshot ?? ({ mcpServers: [], disabledBuiltInMcpServerIds: [] } as const);
    // `thread-reset` is only consumed by the terminal panel (renderer scrollback
    // reset) and the renderer-side runtime-event/server-request slice clear.
    // GUI threads have no terminal scrollback, and clearing the slice would
    // wipe the optimistic user_message we may have already painted ahead of
    // structured-session setup. Skip the reset for any GUI-presentation
    // thread, and emit for terminal threads only once `createPty` succeeds so
    // a pre-spawn failure never wipes persisted scrollback.
    const isGuiPresentation =
      input.presentationMode !== undefined && input.presentationMode !== "terminal";

    const agentEnv = this.resolveAgentProcessEnv(input.adapter, input.projectLocation);
    const cliHookEnvInjected = Boolean(input.extraEnv?.PORACODE_HOOK_URL);
    // `baseSpawnEnv` underlies every lane; the location-specific `spawnEnv`
    // layers on top so a provider can still override per platform.
    const providerEnv = mergeSpawnEnv(
      input.adapter.baseSpawnEnv,
      input.projectLocation.kind === "wsl"
        ? input.adapter.spawnEnv?.wsl
        : input.adapter.spawnEnv?.native,
    );
    if (providerEnv) {
      Object.assign(agentEnv, providerEnv);
    }
    if (input.extraEnv) {
      Object.assign(agentEnv, input.extraEnv);
    }
    Object.assign(
      agentEnv,
      getIterm2StatusL2TerminalEnv({
        adapter: input.adapter,
        disableCliHookPlugin: ctx.options.readDisableCliHookPlugin(),
        cliHookEnvInjected,
      }),
    );
    const terminalEnv = resolveTerminalColorEnv(input.projectLocation);
    const terminalAgentEnv = { ...agentEnv, ...terminalEnv };
    const command = input.command
      ? injectWslEnv(input.command, input.projectLocation, terminalAgentEnv)
      : undefined;
    let pty;
    if (command) {
      // Mock-QA enforcement: mock sessions must never execute a real provider
      // CLI — their sandboxed HOME/mock keychain do not extend to spawned
      // processes. See `agentLaunchGuard`.
      assertAgentLaunchAllowed("thread-pty");
      ensureNodePtySpawnHelperExecutable();
      const ptyEnv = {
        ...sanitizedProcessEnv,
        ...(command.env ?? {}),
        ...agentEnv,
        ...terminalEnv,
      };
      try {
        const createPty: TerminalPtyFactory =
          ctx.options.createPty ?? ((file, args, options) => spawn(file, args, options));
        const controlled = ctx.isExecutionControlled(input.threadId);
        const execution = controlled ? ctx.getControlledPtyExecution(input.threadId) : undefined;
        if (controlled) ctx.markExecutorStartAttempted(input.threadId);
        pty = createPty(
          command.command,
          command.args,
          {
            name: process.platform === "win32" ? "xterm-color" : terminalEnv.TERM,
            cols: input.initialSize.cols,
            rows: input.initialSize.rows,
            cwd: command.cwd ?? process.cwd(),
            env: ptyEnv,
          },
          input.projectLocation,
          controlled,
          execution,
        );
        const custody = managedPtyCustody(pty);
        if (controlled && custody) ctx.attachControlledPty(input.threadId, custody);
      } catch (error) {
        try {
          void Promise.resolve(command.cleanup?.()).catch(() => {
            // Best-effort cleanup must not hide the spawn failure.
          });
        } catch {
          // Best-effort cleanup must not hide the spawn failure.
        }
        throw new Error(
          describeSpawnFailure(
            "agent",
            {
              command: command.command,
              args: command.args,
              ...(command.cwd ? { cwd: command.cwd } : {}),
            },
            sanitizeEnv(ptyEnv),
            error,
          ),
          { cause: error },
        );
      }
    }
    const session: SessionRuntime = {
      instanceId: randomUUID(),
      threadId: input.threadId,
      ...(input.initialInstructionsApplied ? { initialInstructionsApplied: true } : {}),
      ...(ctx.options.mcpApps
        ? { mcpAppContext: () => ctx.options.mcpApps!.modelContext(input.threadId) }
        : {}),
      agentKind: input.agentKind,
      adapter: input.adapter,
      ...(pty ? { pty } : {}),
      ...(input.resourceLease ? { resourceLease: input.resourceLease } : {}),
      ...(pty && command?.cleanup ? { launchCleanup: command.cleanup } : {}),
      ...withLogicalProjectLocation(input),
      projectLocation: executionWorkspaceScope?.primaryLocation ?? input.projectLocation,
      ...(workspaceScope
        ? { workspaceScope, logicalProjectLocation: workspaceScope.primaryLocation }
        : {}),
      ...(executionWorkspaceScope ? { executionWorkspaceScope } : {}),
      config: input.config,
      ...(input.crewBriefDelivered !== undefined
        ? { crewBriefDelivered: input.crewBriefDelivered }
        : {}),
      ...(input.crewLeadEditedFiles ? { crewLeadEditedFiles: true } : {}),
      ...(input.crossagentsMcpAttached !== undefined
        ? { crossagentsMcpAttached: input.crossagentsMcpAttached }
        : {}),
      ...(input.crossagentsMcpAvailable !== undefined
        ? { crossagentsMcpAvailable: input.crossagentsMcpAvailable }
        : {}),
      mcpLaunchSnapshot,
      ...(input.mcpTitle ? { mcpTitle: input.mcpTitle } : {}),
      ...(input.threadMentionToolsAvailable !== undefined
        ? { threadMentionToolsAvailable: input.threadMentionToolsAvailable }
        : {}),
      ...(input.crossHostThreadReadsAvailable !== undefined
        ? { crossHostThreadReadsAvailable: input.crossHostThreadReadsAvailable }
        : {}),
      ...(input.nativePlugins ? { nativePlugins: input.nativePlugins } : {}),
      launchConfig:
        input.launchConfig ??
        workspaceLaunchConfig(
          input.projectLocation,
          input.config,
          input.adapter,
          mcpLaunchSnapshot.disabledBuiltInMcpServerIds,
          mcpLaunchSnapshot.pluginBuiltInMcpServerIds,
          effectiveProjectLocation(input),
        ),
      terminalSize: input.initialSize,
      launchPrompt: input.launchPrompt,
      ...(input.initialInstructions
        ? { pendingInitialInstructions: input.initialInstructions }
        : {}),
      ...(input.sessionRef ? { sessionRef: input.sessionRef } : {}),
      status: input.initialStatus ?? "launching",
      ...(input.initialStatus === "working" ? { interruptedTurn: null } : {}),
      attention: input.initialAttention ?? "none",
      canResumeWithConfig: input.sessionRef !== undefined,
      outputLength: 0,
      pendingLaunchPrompt: input.pendingLaunchPrompt,
      pendingTerminalPreInputs: input.pendingTerminalPreInputs,
      pendingTerminalPrompt: input.pendingTerminalPrompt,
      pendingTerminalSegments: input.pendingTerminalSegments,
      pendingCrossHostTurn: input.pendingCrossHostTurn,
      ...(input.presentationMode ? { presentationMode: input.presentationMode } : {}),
      ...(input.suppressInitialStructuredIdle ? { suppressInitialStructuredIdle: true } : {}),
      prevChunk: "",
      lastStrippedPtyChunk: "",
      ptyOscCarry: "",
      ...(cliHookEnvInjected ? { cliHookEnvInjected: true } : {}),
      ...(input.structuredSession ? { structuredSession: input.structuredSession } : {}),
    };

    session.onInitialInstructionsApplied = () => {
      if (!ctx.isCurrentSession(session)) return;
      session.initialInstructionsApplied = true;
      ctx.outputPipeline.emitState(session);
    };
    if (!isGuiPresentation) {
      ctx.options.emit({ type: "thread-reset", threadId: input.threadId });
    }
    ctx.sessionRuntimeLifecycle.attach(session);
    // The process effect exists once the runtime is published: a PTY spawn
    // succeeded and/or a structured handle is attached. Idempotent.
    input.resourceLease?.activate();

    return session;
  }

  /** Fold provider-neutral MCP descriptors into every launch path. */
  composeLaunchOptions(
    adapter: AgentAdapter,
    launchOptions: AgentLaunchOptions | undefined,
    mcpServers: readonly ResolvedMcpServer[],
    location?: ProjectLocation,
    threadId?: string,
  ): AgentLaunchOptions {
    return {
      ...(launchOptions ?? {}),
      agentSettings: this.ctx.resolveAgentSettings(adapter, location),
      ...(mcpServers.length > 0 ? { mcpServers } : {}),
      ...(threadId
        ? {
            onTerminalStatusUpdate: (change: {
              status: ThreadStatus;
              attention: ThreadAttention;
            }) => {
              if (this.ctx.options.readDisableCliHookPlugin()) return;
              const target = this.ctx.sessions.get(threadId);
              if (!target || target.ignoreExit) return;
              target.hasCliHookPluginActivity = true;
              target.lastCliHookPluginActivityAt = Date.now();
              this.ctx.cliHookPlugin.noteCliHookPluginActivity(target);
              this.ctx.cliHookPlugin.applyCliHookPluginState(target, change);
            },
          }
        : {}),
    };
  }

  async resolveMcpServersForLaunch({
    location,
    config,
    mcpLaunchSnapshot,
    identity,
    crossagentThreadId,
    adapter,
    presentationMode,
    isCurrent,
    appControlsResolution,
    onAppControlsResolved,
  }: {
    location: ProjectLocation;
    config: ThreadConfig;
    mcpLaunchSnapshot: McpLaunchSnapshot;
    identity?: McpThreadIdentity;
    crossagentThreadId?: string;
    adapter?: AgentAdapter;
    presentationMode?: ThreadPresentationMode;
    /** A live resolver must not mutate a retired thread's MCP credentials. */
    isCurrent?: () => boolean;
    appControlsResolution?: { value: AppControlsMcpHttpConfig | undefined };
    onAppControlsResolved?: (config: AppControlsMcpHttpConfig | undefined) => void;
  }): Promise<ResolvedMcpServer[]> {
    const providerSessionCrossagents = usesProviderSessionCrossagentRouting(
      adapter,
      presentationMode,
      crossagentThreadId,
    );
    if (adapter?.capabilities.mcpConfigSource === "agentSettings") {
      // Provider-level MCP: flags come from the provider's settings page. Drop
      // the general MCP identity; GUI provider-session routing uses its own
      // shared credential, while terminal routing keeps the thread token.
      config = this.resolveMcpLaunchConfig(
        config,
        mcpLaunchSnapshot,
        adapter,
        crossagentThreadId,
        location,
        presentationMode ?? adapter.capabilities.presentationMode,
      );
      identity = undefined;
      if (adapter.capabilities.crossagentMcpRouting !== "provider-session") {
        crossagentThreadId = undefined;
      }
    }
    const effectiveIdentity = adapter?.poolsDirectoryMcp ? { pooled: true } : identity;
    const browserMcp = await this.resolveBrowserMcpForLaunch(
      location,
      config,
      mcpLaunchSnapshot,
      effectiveIdentity,
    );
    if (isCurrent && !isCurrent()) return [];
    const crossagentMcp = crossagentThreadId
      ? await this.resolveCrossagentMcpForLaunch(
          crossagentThreadId,
          location,
          config,
          mcpLaunchSnapshot,
          providerSessionCrossagents,
          adapter?.mcpMaxBlockingCallMs,
        )
      : undefined;
    const computerUseMcp = this.resolveComputerUseMcpForLaunch(
      location,
      config,
      mcpLaunchSnapshot,
      effectiveIdentity,
    );
    const chromeMcp = this.resolveChromeMcpForLaunch(
      location,
      config,
      mcpLaunchSnapshot,
      effectiveIdentity,
    );
    const appControlsMcp = appControlsResolution
      ? appControlsResolution.value
      : await this.resolveAppControlsMcpForLaunch(location, mcpLaunchSnapshot, effectiveIdentity);
    onAppControlsResolved?.(appControlsMcp);
    return composeResolvedMcpServers(
      mcpLaunchSnapshot,
      browserMcp,
      crossagentMcp,
      computerUseMcp,
      chromeMcp,
      appControlsMcp,
    );
  }

  resolveMcpLaunchConfig(
    config: ThreadConfig,
    mcpLaunchSnapshot: McpLaunchSnapshot,
    adapter: AgentAdapter,
    crossagentThreadId?: string,
    location?: ProjectLocation,
    presentationMode: ThreadPresentationMode = adapter.capabilities.presentationMode,
  ): ThreadConfig {
    const crossagentRoutingAvailable =
      adapter.capabilities.crossagentMcpRouting === "provider-session" &&
      (adapter.poolsDirectoryMcp === true || presentationMode === "gui") &&
      crossagentThreadId !== undefined;
    const withProviderSettings =
      adapter.capabilities.mcpConfigSource === "agentSettings"
        ? applyAgentSettingsMcpFlags(
            config,
            this.ctx.resolveAgentSettings(adapter, location),
            mcpLaunchSnapshot.disabledBuiltInMcpServerIds,
            crossagentRoutingAvailable,
          )
        : config;
    const effective = effectiveLaunchConfig(
      withProviderSettings,
      mcpLaunchSnapshot.disabledBuiltInMcpServerIds,
      mcpLaunchSnapshot.pluginBuiltInMcpServerIds,
    );
    return applyCrewCrossagentMcpFlag(
      effective,
      adapter.capabilities,
      presentationMode,
      mcpLaunchSnapshot.disabledBuiltInMcpServerIds,
      crossagentRoutingAvailable,
    );
  }

  async resolveBrowserMcpForLaunch(
    location: ProjectLocation,
    config: ThreadConfig,
    mcpLaunchSnapshot: McpLaunchSnapshot,
    identity?: McpThreadIdentity,
  ): Promise<BrowserMcpHttpConfig | undefined> {
    if (mcpLaunchSnapshot.disabledBuiltInMcpServerIds.includes("browser")) return undefined;
    const enabled = config.browserMcp === true;
    if (!enabled) return undefined;
    const cfg = await resolveBrowserMcpHttpConfigForLaunch(
      location,
      enabled,
      this.ctx.options.wslBridge,
      {
        ...identity,
        disabledTools: mcpLaunchSnapshot.disabledBuiltInMcpTools?.browser ?? [],
      },
    );
    return cfg;
  }

  /**
   * Resolve the computer-use MCP http config for a launch when the thread opted
   * in (`config.computerUse === true`). Unlike browser MCP there is no
   * force-disable ctx gate — computer-use scope gating happens in the renderer,
   * so the per-thread config flag is authoritative. The resolver declines for
   * WSL projects by design (computer-use is disabled for WSL). Parallel to
   * `resolveBrowserMcpForLaunch`.
   */
  resolveComputerUseMcpForLaunch(
    location: ProjectLocation,
    config: ThreadConfig,
    mcpLaunchSnapshot: McpLaunchSnapshot,
    identity?: McpThreadIdentity,
  ): ComputerUseMcpHttpConfig | undefined {
    const enabled = config.computerUse === true;
    return resolveComputerUseMcpHttpConfigForLaunch(location, enabled, {
      ...identity,
      disabledTools: mcpLaunchSnapshot.disabledBuiltInMcpTools?.["computer-use"] ?? [],
    });
  }

  /**
   * Resolve the external-Chrome MCP http config for a launch when the thread
   * opted in (`config.chromeMcp === true`). Mirrors
   * {@link resolveComputerUseMcpForLaunch}: the per-thread config flag is
   * authoritative (scope gating lives in the renderer) and the resolver declines
   * for WSL projects by design.
   */
  resolveChromeMcpForLaunch(
    location: ProjectLocation,
    config: ThreadConfig,
    mcpLaunchSnapshot: McpLaunchSnapshot,
    identity?: McpThreadIdentity,
  ): ChromeMcpHttpConfig | undefined {
    const enabled = config.chromeMcp === true;
    return resolveChromeMcpHttpConfigForLaunch(location, enabled, {
      ...identity,
      disabledTools: mcpLaunchSnapshot.disabledBuiltInMcpTools?.chrome ?? [],
    });
  }

  resolveAppControlsMcpForLaunch(
    location: ProjectLocation,
    mcpLaunchSnapshot: McpLaunchSnapshot,
    identity?: McpThreadIdentity,
  ): Promise<AppControlsMcpHttpConfig | undefined> {
    // Poracode is attached to every provider. Older clients can still send a
    // saved server disable; only individual tool restrictions apply here.
    return resolveAppControlsMcpHttpConfigForLaunch(location, this.ctx.options.wslHostAccess, {
      ...identity,
      disabledTools: mcpLaunchSnapshot.disabledBuiltInMcpTools?.["app-controls"] ?? [],
    });
  }

  /**
   * Resolve the Crossagents MCP http config for a launch when the thread opted
   * in (`config.crossagentMcp === true`). Registers the thread with the ingress
   * (idempotent — reuses an existing token), then rewrites the loopback URL to
   * the WSL → host gateway IP for NAT-mode WSL projects (mirrored-mode WSL and
   * native projects pass through unchanged). Parallel to
   * `resolveBrowserMcpForLaunch`.
   */
  async resolveCrossagentMcpForLaunch(
    threadId: string,
    location: ProjectLocation,
    config: ThreadConfig,
    mcpLaunchSnapshot: McpLaunchSnapshot,
    providerSessionRouting = false,
    maxWaitTimeoutMs?: number,
  ): Promise<CrossagentMcpHttpConfig | undefined> {
    if (config.crossagentMcp !== true) {
      this.ctx.options.crossagentMcp?.unregister(threadId);
      return undefined;
    }
    const disabledTools = mcpLaunchSnapshot.disabledBuiltInMcpTools?.crossagents ?? [];
    const options = maxWaitTimeoutMs !== undefined ? { maxWaitTimeoutMs } : undefined;
    const native = providerSessionRouting
      ? options
        ? this.ctx.options.crossagentMcp?.registerProviderSession(threadId, disabledTools, options)
        : this.ctx.options.crossagentMcp?.registerProviderSession(threadId, disabledTools)
      : options
        ? this.ctx.options.crossagentMcp?.register(threadId, disabledTools, options)
        : this.ctx.options.crossagentMcp?.register(threadId, disabledTools);
    return resolveCrossagentMcpHttpConfigForLaunch(
      native,
      location,
      this.ctx.options.wslHostAccess,
    );
  }

  private resolveAgentProcessEnv(
    adapter: AgentAdapter,
    location?: ProjectLocation,
  ): Record<string, string> {
    const settingDefs = adapter.capabilities.settingDefs ?? [];
    if (settingDefs.length === 0) {
      return {};
    }

    // PTY setting definitions use the host platform, including WSL-routed launches.
    return agentSettingsEnvironment(
      settingDefs,
      this.ctx.resolveAgentSettings(adapter, location),
      process.platform,
    );
  }

  private requireAdapter(kind: AgentKind): AgentAdapter {
    const adapter = this.ctx.options.adapters.get(kind);
    if (!adapter) {
      throw new Error(`Unsupported agent adapter: ${kind}`);
    }
    return adapter;
  }

  private async createStructuredSession(
    adapter: AgentAdapter,
    threadId: string,
    agentKind: AgentKind,
    projectLocation: ProjectLocation,
    config: ThreadConfig,
    mcpServers: readonly ResolvedMcpServer[],
    mcpIdentity: McpThreadIdentity | undefined,
    mcpLaunchSnapshot: McpLaunchSnapshot,
    sessionRef?: SessionRef,
    presentationMode?: ThreadPresentationMode,
    workspaceScope?: ApprovedThreadWorkspaceScope,
  ): Promise<StructuredSessionHandle | undefined> {
    const selection = normalizeProviderRuntimeSelection({
      agentKind,
      config,
      sessionRef,
      presentationMode,
    });
    assertProviderRuntimeSelection(selection);
    config = selection.config;
    assertWorkspaceLaunchSupported(workspaceScope, adapter, presentationMode);
    if (!adapter.createStructuredSession) {
      return undefined;
    }
    // Mock-QA enforcement: refuse every structured provider session (ACP,
    // vendor SDKs, app-servers alike) before the adapter can spawn its process.
    assertAgentLaunchAllowed("thread-structured");
    try {
      const handle = await adapter.createStructuredSession({
        threadId,
        projectLocation,
        ...(workspaceScope ? { additionalDirectories: workspaceScope.additionalDirectories } : {}),
        config,
        agentSettings: this.ctx.resolveAgentSettings(adapter, projectLocation),
        ...(adapter.baseSpawnEnv ? { baseSpawnEnv: adapter.baseSpawnEnv } : {}),
        ...(mcpIdentity ? { mcpIdentity } : {}),
        ...(mcpServers.length > 0 ||
        adapter.capabilities.mcpConfigSource === "agentSettings" ||
        adapter.poolsDirectoryMcp === true
          ? { mcpServers }
          : {}),
        resolveMcpServersForTurn: async (turnConfig, isCurrent) => {
          if (!isCurrent()) return [];
          const turnPluginOverrides = resolveLaunchPluginOverrides(
            mcpLaunchSnapshot.projectPluginOverrides,
            turnConfig.pluginOverrides,
          );
          const contributions = await this.ctx.options.resolvePluginLaunchContributions?.(
            projectLocation,
            agentKind,
            {
              includeExternalServers: false,
              ...(turnPluginOverrides ? { pluginOverrides: turnPluginOverrides } : {}),
            },
          );
          if (!isCurrent()) return [];
          const snapshot = {
            ...mcpLaunchSnapshot,
            pluginBuiltInMcpServerIds:
              contributions?.builtInMcpServerIds ??
              mcpLaunchSnapshot.pluginBuiltInMcpServerIds ??
              [],
          };
          const servers = await this.resolveMcpServersForLaunch({
            location: projectLocation,
            config: this.resolveMcpLaunchConfig(
              turnConfig,
              snapshot,
              adapter,
              threadId,
              projectLocation,
              presentationMode ?? adapter.capabilities.presentationMode,
            ),
            mcpLaunchSnapshot: snapshot,
            ...(mcpIdentity ? { identity: mcpIdentity } : {}),
            crossagentThreadId: threadId,
            adapter,
            isCurrent,
            ...(presentationMode ? { presentationMode } : {}),
          });
          const session = this.ctx.sessions.get(threadId);
          if (session && isCurrent()) {
            session.crossagentsMcpAttached = hasCrossagentsMcp(servers);
          }
          return servers;
        },
        ...(sessionRef ? { sessionRef } : {}),
        ...(presentationMode ? { presentationMode } : {}),
        ...(launchMayReceiveContextSteers(
          presentationMode ?? adapter.capabilities.presentationMode,
          hasCrossagentsMcp(mcpServers),
        )
          ? { mayReceiveContextSteers: true }
          : {}),
        ...(this.ctx.options.readHostDiagnostics
          ? {
              readHostDiagnostics: bindHostDiagnosticsReader(
                projectLocation,
                this.ctx.options.readHostDiagnostics,
              ),
            }
          : {}),
      });
      if (workspaceScope?.additionalDirectories.length && !handle)
        throw new Error("Qualified workspace factory returned no structured session.");
      return handle;
    } catch (error) {
      // These refusals carry an actionable message authored for the caller.
      if (
        error instanceof MockAgentLaunchBlockedError ||
        error instanceof StructuredSessionUnavailableError
      ) {
        throw error;
      }
      console.error("[supervisor] structured session creation failed:", error);
      const diagnosticError = new StructuredRuntimeDiagnosticError(
        "session-creation",
        agentKind,
        error,
      );
      if (workspaceScope?.additionalDirectories.length || presentationMode === "gui") {
        // The startThread IPC boundary owns GUI startup failures. Throw one
        // privacy-safe classified error instead of capturing here and then
        // manufacturing a second "does not support GUI" failure below.
        throw diagnosticError;
      }
      // Terminal presentation can safely fall back to its PTY path when the
      // optional structured helper cannot be created, so report once here.
      captureSupervisorException(diagnosticError, {
        "poracode.feature_area": structuredRuntimeFeatureArea("session-creation"),
        ...(presentationMode ? { "poracode.presentation": presentationMode } : {}),
        "poracode.provider": agentKind,
        "poracode.runtime_kind": "structured",
      });
      return undefined;
    }
  }

  private emitOptimisticWorkingState(
    threadId: string,
    config: ThreadConfig,
    launchConfig: ThreadConfig,
  ): void {
    this.ctx.options.emit({
      type: "thread-state",
      threadId,
      status: "working",
      attention: "working",
      config,
      launchConfig,
      canResumeWithConfig: false,
      threadStatusSource: "server",
      // A prompt is starting a turn: any earlier cut-off turn is now handled.
      interruptedTurn: null,
    });
  }
}
