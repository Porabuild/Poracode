import { randomUUID } from "node:crypto";
import { claudeContextWindowEnv, resolveClaudeContextWindowTokens } from "./contextWindow";
import { spawn as spawnChild, type ChildProcess } from "node:child_process";
import type {
  CanUseTool,
  EffortLevel,
  ElicitationResult,
  OnElicitation,
  Options as ClaudeQueryOptions,
  PermissionMode,
  PermissionResult,
  PermissionUpdate,
  Query,
  SDKMessage,
  SlashCommand,
  SpawnOptions,
  SpawnedProcess,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  AgentSlashCommand,
  BackgroundTask,
  PromptSegment,
  ProviderRevertAnchor,
  ResolvedMcpServer,
  RuntimeEvent,
  SessionRef,
  ThreadAttention,
  ThreadConfig,
  ThreadServerRequestId,
  ThreadStatus,
  TurnState,
} from "@/shared/contracts";
import { areAgentSlashCommandsEqual, isThreadConfigEqual } from "@/shared/contracts";
import { awaitProcessTermination } from "@/shared/awaitProcessTermination";
import { msg } from "@/shared/messages";
import { buildClaudeMcpServers } from "../userMcp";
import {
  createKnownSessionRef,
  getPrimedPosixEnv,
  getProjectShellEnv,
  primeWslProjectShellEnv,
  resolveExecutablePathAsync,
  type AgentLaunchOptions,
  type CreateStructuredSessionInput,
  type StartTurnOptions,
  type StructuredSessionHandle,
  type StructuredSessionListener,
  type StructuredSessionUpdate,
  type ThreadHistory,
} from "../base";
import type { StructuredInterruptReason } from "../base/types";
import { captureSupervisorException } from "../../diagnostics/sentry";
import { resolveAgentBinaryPath } from "../binaryResolver";
import { DeferredTurnCompletion } from "./deferredTurnCompletion";
import {
  clearBackgroundTasks,
  hasAwaitedBackgroundWork,
  hasLiveBackgroundWork,
} from "./canonicalMapping/backgroundTasks";
import { ClaudeBackgroundTaskControls } from "./backgroundTaskControls";
import { ClaudeBackgroundStopDrain } from "./backgroundStopDrain";
import {
  isExitPlanModeToolName,
  isSubAgentParentTool,
} from "./canonicalMapping/toolClassification";
import { applyClaudeContextSuffix, claudeEffortAndUltracode } from "./argv";
import {
  buildClaudeQuestionAnswerEvents,
  ClaudeUsageScopeTracker,
  closeClaudeOpenItems,
  closeClaudeGenerationItems,
  completeActiveGoalOnTaskDrainEvents,
  createClaudeMapperState,
  emitActiveGoalTick,
  extractResultErrorMessage,
  isApiErrorResult,
  mapClaudePermissionRequest,
  mapClaudeQuestionRequest,
  mapClaudeContextUsageResponse,
  mapClaudeSdkMessage,
  nonDiagnosticErrors,
  parseClaudeQuestions,
  readParentToolUseId,
  settleMissingSubAgentTaskReports,
  startClaudeTurn,
  steerClaudeTurn,
  type ClaudeMapperState,
} from "./sdkCanonicalMapping";
import { mapClaudeSlashCommands } from "./slashCommands";
import { ClaudeContextSteer } from "./contextSteer";
import { AsyncPromptQueue } from "./promptQueue";
import {
  ClaudeSteerDelivery,
  interruptClaudeQuery,
  isGoalMutationPrompt,
  type ClaudeForegroundSteerState,
} from "./steerDelivery";
import {
  claudeSdkPermissionArgs,
  projectCwd,
  spawnClaudeInWsl,
  spawnClaudeNative,
} from "./sdkSpawn";
import { canConnectClaudeMcpInBackground, ClaudeSdkMcpServers } from "./sdkMcp";
import { writeClaudeMcpConfigFile, type ClaudeMcpConfigFile } from "./sdkMcpConfigFile";
import { claudeSdkNativeChromeArgs } from "./nativeChrome";
import { mapClaudeElicitationRequest, normalizeClaudeElicitationResponse } from "./sdkElicitation";
import { claudeSdkCliParityDefaults } from "./sdkCliParity";
import { claudeSdkSettingsEnv, enableBashEditDiff } from "./sdkSettings";
import { buildSdkUserMessage } from "./sdkPrompt";
import { CLAUDE_GUI_SYSTEM_PROMPT } from "./sdkSystemPrompt";
import {
  basePermissionModeForConfig,
  buildDenyMessage,
  canBypassPlanPermission,
  exitPlanApprovalMode,
  isQuestionCancelResponse,
  normalizeQuestionAnswersForSdk,
  permissionDecision,
  permissionModeForConfig,
  rawQuestionAnswers,
  type PendingPermission,
  type PendingRequest,
} from "./sdkResponses";

type CompletedClaudeTurn = {
  resumeSessionAt: string | undefined;
};

interface ClaudeRevertAnchorData {
  resumeSessionAt: string;
}

/** Validates the opaque anchor payload for this provider. */
function parseClaudeRevertAnchor(anchor: ProviderRevertAnchor): ClaudeRevertAnchorData {
  const data = anchor.data as Partial<ClaudeRevertAnchorData> | null | undefined;
  if (anchor.version !== 1 || typeof data?.resumeSessionAt !== "string") {
    throw new Error("Claude SDK revert anchor payload is invalid or from an incompatible version.");
  }
  return { resumeSessionAt: data.resumeSessionAt };
}

/**
 * How long a drained deferred completion waits before settling the thread.
 * Sized to cover the SDK's task_notification → model-wake gap (a
 * session_state "running" restarts it, so it only needs to reach the wake
 * signal, not the first streamed token).
 */
const DEFERRED_FLUSH_RESUME_GRACE_MS = 5000;

/**
 * Grace for the owner CLI to exit through its own transport after `close()`.
 * The force-termination below starts when this expires, so a hung `return()`
 * can never strand disposal or skip joining the owned process.
 */
const CLI_SHUTDOWN_GRACE_MS = 2000;

export class ClaudeSdkSession implements StructuredSessionHandle {
  readonly waitsForInterruptedTurnCompletion = true;
  launchOptions: AgentLaunchOptions = { suppressResumeConfigOverrides: true };
  /** Inline instructions mean "skill not native" here, and a slash command must stay last. */
  readonly placesTurnContext = true;
  /** Set only with `mayReceiveContextSteers`: see `ClaudeContextSteer`. */
  readonly steerContext?: (text: string) => Promise<void>;

  private readonly input: CreateStructuredSessionInput;
  private listener: StructuredSessionListener | undefined;
  private mapperState: ClaudeMapperState;
  private promptQueue = new AsyncPromptQueue();
  private pendingPromptAdmission:
    | {
        generation: number;
        uuid: string | undefined;
        acknowledge: (() => void) | undefined;
        reject: ((error: Error) => void) | undefined;
      }
    | undefined;
  private queryRuntime: Query | undefined;
  private queryReady: Promise<Query> | undefined;
  // Query.close() initiates shutdown; captured children prove it has finished.
  private readonly spawnedProcesses = new Set<ChildProcess>();
  private readonly ownedProcessGroups = new WeakSet<ChildProcess>();
  private readonly processTerminations = new Map<ChildProcess, Promise<void>>();
  private disposal: Promise<void> | undefined;
  private streamStarted = false;
  private queryEnded = false;
  private disposed = false;
  private sessionId: string | undefined;
  private openedResumeSessionId: string | undefined;
  private currentConfig: ThreadConfig;
  private appliedModel: string | undefined;
  private appliedContextWindow: number | undefined;
  // Launch-time size: a relaunch deferred behind background work keeps this model variant.
  private appliedContextSize: string | undefined;
  private sessionHasHistory = false;
  private appliedPermissionMode: PermissionMode | undefined;
  private bypassPlanPermissions = false;
  private appliedSandboxDisabled = false;
  private readonly mcpServers: ClaudeSdkMcpServers;
  private managedMcpServers: readonly ResolvedMcpServer[];
  /** Spawn-time MCP config files, kept until the CLI that reads each has initialized. */
  private readonly mcpConfigFiles = new Map<Query, ClaudeMcpConfigFile>();
  private appliedEffort: string | undefined;
  private appliedUltracode = false;
  private appliedFast = false;
  private currentStatus: ThreadStatus = "idle";
  private currentAttention: ThreadAttention = "none";
  private currentSlashCommands: AgentSlashCommand[] | undefined;
  /** Raw SDK command list, kept so a later skill-name update can re-flavor it. */
  private lastSdkCommands: readonly SlashCommand[] | undefined;
  /** Skill names last reported by the CLI (`skills` on the `system` init message). */
  private lastSkillNames: ReadonlySet<string> | undefined;
  private pendingRequests = new Map<ThreadServerRequestId, PendingRequest>();
  private completedTurns: CompletedClaudeTurn[] = [];
  private currentTurnAssistantUuid: string | undefined;
  private currentTurnInFlight = false;
  /** Resume point the live query was opened at (revert-anchor idempotence). */
  private activeResumeAt: string | undefined;
  private pendingSteers: Parameters<ClaudeSdkSession["startTurn"]>[] = [];
  private submissionGeneration = 0;
  private submissionAbort = new AbortController();

  private advanceSubmission(): number {
    this.submissionGeneration++;
    this.submissionAbort.abort();
    this.submissionAbort = new AbortController();
    return this.submissionGeneration;
  }
  private steerError: string | undefined;
  private readonly steerDelivery = new ClaudeSteerDelivery();
  private readonly contextSteer: ClaudeContextSteer | undefined;
  // A turn's `result` settles its status immediately, but flipping the thread
  // to idle while a background subagent task is still live would mark a GUI
  // thread finished mid-work. Hold the completion status here until the
  // live-task registry drains; flush it if the stream stops first.
  private readonly deferredCompletion = new DeferredTurnCompletion();
  private readonly backgroundTaskControls: ClaudeBackgroundTaskControls;
  private readonly backgroundStopDrain: ClaudeBackgroundStopDrain;
  // Grace timer between the last task_notification draining the registry and
  // the deferred completion actually flushing. The SDK usually wakes the model
  // right after that notification to consume the results; flushing idle in
  // that gap resets the thread's "Working for" timer and fires a premature
  // done-notification. See flushDeferredCompletionIfDrained.
  private deferredFlushTimer: ReturnType<typeof setTimeout> | undefined;
  // openThread() fires `startQuery` as a fire-and-forget IIFE and returns
  // synchronously, but the runtime calls `setListener` only afterwards from
  // `spawnThread`. Anything emitted in that window — early SDK system/stream
  // messages, or the catch-block error from a failed spawn/import — would be
  // dropped by `?.` chaining. Buffer here and drain on attach.
  private bufferedRuntimeEvents: RuntimeEvent[] = [];
  private pendingError: string | undefined;
  // Set when `interruptTurn()` runs; cleared when the next `result` arrives.
  // Lets us classify the post-interrupt result as interrupted even when
  // claude.exe emits subtype "error_during_execution" without "abort"/"interrupt"
  // in the errors array — otherwise the supervisor's drain-on-idle hook would
  // miss the steer and the staged prompt would never flush.
  private interruptInFlight = false;
  /**
   * Set while Poracode itself interrupts a turn to deliver a goal set/clear
   * steer: the interrupted-result cleanup must then keep every staged steer
   * (not only goal ones) because the user never asked to cancel them.
   */
  private goalSteerInterruptInFlight = false;
  private goalTrackingTimer: ReturnType<typeof setInterval> | undefined;

  private constructor(
    input: CreateStructuredSessionInput,
    private readonly deferMcpServersToTurn = false,
    managedMcpServers: readonly ResolvedMcpServer[] = [],
  ) {
    this.input = input;
    this.managedMcpServers = managedMcpServers;
    this.mcpServers = new ClaudeSdkMcpServers(
      deferMcpServersToTurn ? async () => this.managedMcpServers : input.resolveMcpServersForTurn,
      deferMcpServersToTurn,
    );
    this.currentConfig = input.config;
    this.mapperState = createClaudeMapperState(input.threadId);
    this.backgroundTaskControls = new ClaudeBackgroundTaskControls(this.mapperState, () =>
      this.disposed ? undefined : this.queryRuntime,
    );
    this.backgroundStopDrain = new ClaudeBackgroundStopDrain(this.backgroundTaskControls);
    // Its hook costs a control round-trip per tool batch, so only a session
    // the runtime may steer pays for it.
    if (input.mayReceiveContextSteers) {
      const contextSteer = new ClaudeContextSteer({
        canTakeContext: () => !this.disposed && this.currentTurnInFlight && !this.interruptInFlight,
      });
      this.contextSteer = contextSteer;
      this.steerContext = (text) => contextSteer.steer(text);
    }
  }

  static create(input: CreateStructuredSessionInput): Promise<ClaudeSdkSession> {
    return this.createWithMode(input, false, []);
  }

  private static createWithMode(
    input: CreateStructuredSessionInput,
    deferMcpServersToTurn: boolean,
    managedMcpServers: readonly ResolvedMcpServer[],
  ): Promise<ClaudeSdkSession> {
    if (
      [...(input.mcpServers ?? []), ...managedMcpServers].some(
        (server) => server.transport.type === "stdio" && server.transport.cwd,
      )
    ) {
      return Promise.reject(new Error("Claude SDK MCP working directories are unsupported."));
    }
    return Promise.resolve(new ClaudeSdkSession(input, deferMcpServersToTurn, managedMcpServers));
  }

  static createSidecar(input: CreateStructuredSessionInput): Promise<ClaudeSdkSession> {
    const { mcpServers = [], ...rest } = input;
    if (mcpServers.some((server) => server.disabledTools?.length)) {
      return Promise.reject(
        new Error("Claude SDK cannot enforce the requested MCP configuration."),
      );
    }
    return this.createWithMode(
      { ...rest, ...(rest.env ? { env: { ...rest.env } } : {}) },
      true,
      mcpServers,
    );
  }

  async updateMcpServers(servers: readonly ResolvedMcpServer[]): Promise<void> {
    if (!this.deferMcpServersToTurn) {
      throw new Error("Claude SDK MCP updates require managed turn synchronization.");
    }
    if (
      servers.some(
        (server) =>
          server.disabledTools?.length ||
          (server.transport.type === "stdio" && server.transport.cwd),
      )
    ) {
      throw new Error("Claude SDK cannot enforce the requested MCP configuration.");
    }
    this.managedMcpServers = servers;
  }

  setListener(listener: StructuredSessionListener): void {
    this.listener = listener;
    if (this.bufferedRuntimeEvents.length > 0 && listener.onRuntimeEvent) {
      const drain = this.bufferedRuntimeEvents;
      this.bufferedRuntimeEvents = [];
      for (const ev of drain) listener.onRuntimeEvent(ev);
    }
    if (this.currentSlashCommands !== undefined) {
      listener.onUpdate({
        status: this.currentStatus,
        attention: this.currentAttention,
        slashCommands: this.currentSlashCommands,
        ...(this.sessionId ? { sessionRef: createKnownSessionRef(this.sessionId) } : {}),
      });
    }
    if (this.pendingError !== undefined) {
      const message = this.pendingError;
      this.pendingError = undefined;
      listener.onError(message);
    }
  }

  getBackgroundTasks(): readonly BackgroundTask[] {
    return this.backgroundTaskControls.decorate(this.mapperState.reportedBackgroundTasks ?? []);
  }

  listSessionActions() {
    return this.backgroundTaskControls.listActions();
  }

  invokeSessionAction(actionId: string, payload: unknown): Promise<Record<string, unknown>> {
    return this.backgroundTaskControls.invoke(actionId, payload);
  }

  private emitUpdate(update: StructuredSessionUpdate): void {
    this.currentStatus = update.status;
    this.currentAttention = update.attention;
    this.listener?.onUpdate({
      ...update,
      ...(this.currentSlashCommands !== undefined && update.slashCommands === undefined
        ? { slashCommands: this.currentSlashCommands }
        : {}),
    });
  }

  private updateSlashCommands(commands: AgentSlashCommand[]): void {
    if (areAgentSlashCommandsEqual(this.currentSlashCommands, commands)) {
      return;
    }
    this.currentSlashCommands = commands;
    this.listener?.onUpdate({
      status: this.currentStatus,
      attention: this.currentAttention,
      slashCommands: commands,
      ...(this.sessionId ? { sessionRef: createKnownSessionRef(this.sessionId) } : {}),
    });
  }

  /**
   * Re-maps the last raw SDK command list against the last-seen skill names.
   * Commands and skill names arrive on independent paths (control response vs.
   * the `system` init stream message), so either side re-applies on arrival and
   * `updateSlashCommands` swallows the no-op.
   */
  private applySdkSlashCommands(commands?: readonly SlashCommand[]): void {
    if (commands) this.lastSdkCommands = commands;
    const raw = this.lastSdkCommands;
    if (!raw || raw.length === 0) return;
    this.updateSlashCommands(mapClaudeSlashCommands(raw, this.lastSkillNames));
  }

  /** Skill names from the CLI's `system` init message; ignored on older CLIs. */
  private captureSkillNames(names: unknown): void {
    if (!Array.isArray(names)) return;
    const skillNames = new Set(names.filter((name): name is string => typeof name === "string"));
    if (
      this.lastSkillNames &&
      this.lastSkillNames.size === skillNames.size &&
      [...skillNames].every((name) => this.lastSkillNames?.has(name))
    ) {
      return;
    }
    this.lastSkillNames = skillNames;
    this.applySdkSlashCommands();
  }

  private async refreshSlashCommands(runtime: Query): Promise<void> {
    try {
      const init = await runtime.initializationResult();
      if (init.commands.length > 0) {
        this.applySdkSlashCommands(init.commands);
        return;
      }
    } catch {
      // Fall back to the narrower command-list control request below.
    }

    try {
      const supported = await runtime.supportedCommands();
      if (supported.length > 0) {
        // Reuses the last-seen skill set, so the fallback list is split the
        // same way as the init list.
        this.applySdkSlashCommands(supported);
      }
    } catch {
      // Install-time/default capabilities still provide the static fallback.
    }
  }

  async activate(): Promise<void> {
    if (this.disposed) throw new Error("ClaudeSdkSession was disposed before activation.");
  }

  getSessionRef(): SessionRef | undefined {
    return this.sessionId ? createKnownSessionRef(this.sessionId) : undefined;
  }

  async openThread(config: ThreadConfig, sessionRef?: SessionRef): Promise<string> {
    this.currentConfig = config;
    this.sessionId = sessionRef?.providerSessionId ?? randomUUID();
    this.openedResumeSessionId = sessionRef?.providerSessionId;
    this.sessionHasHistory = this.openedResumeSessionId !== undefined;
    // Usage scope for per-call spend events: fresh only when the SDK session
    // starts brand-new (a resumed session's history is not new spend).
    this.mapperState.usageScope = new ClaudeUsageScopeTracker(
      this.sessionId,
      this.openedResumeSessionId === undefined,
    );
    this.startQuery(sessionRef?.providerSessionId);
    await this.requireQuery();
    return this.sessionId ?? "";
  }

  private async setConfirmedPermissionMode(query: Query, mode: PermissionMode): Promise<void> {
    const result = await query.setPermissionMode(mode);
    const applied = result?.mode;
    if (
      (applied !== undefined && applied !== mode) ||
      (applied === undefined && mode === "bypassPermissions")
    ) {
      throw new Error("Claude did not confirm the requested permission mode.");
    }
  }

  async startTurn(
    prompt: string,
    config: ThreadConfig,
    segments?: PromptSegment[],
    options?: StartTurnOptions,
  ): Promise<void> {
    if (this.disposed) return;
    if (this.queryRuntime && this.mcpServers.isUnsafe(this.queryRuntime)) {
      this.reopenQuery(this.sessionHasHistory ? this.sessionId : undefined, this.activeResumeAt);
    }
    this.bypassPlanPermissions = false;
    // The CLI reads its auto-compact window at launch: applyFlagSettings does
    // not change the effective window (verified with SDK/CLI 0.3.296/2.1.296).
    // A relaunch would end the CLI's background tasks, so while any are live
    // the turn runs on the current process and the first turn after they
    // drain applies the new window.
    if (
      this.queryRuntime &&
      resolveClaudeContextWindowTokens(config.contextSize) !== this.appliedContextWindow &&
      !this.hasLiveBackgroundWork()
    ) {
      this.currentConfig = config;
      this.reopenQuery(this.sessionHasHistory ? this.sessionId : undefined, this.activeResumeAt);
      void this.requireQuery().then(
        () => this.refreshContextUsage(),
        () => {},
      );
    }
    if (this.queryEnded) throw new Error("Claude SDK stream has ended.");
    this.rejectPendingPromptAdmission();
    const generation = this.advanceSubmission();
    this.pendingPromptAdmission =
      options?.onPromptSubmitted || options?.onPromptRejected
        ? {
            generation,
            uuid: undefined,
            acknowledge: options.onPromptSubmitted,
            reject: options.onPromptRejected,
          }
        : undefined;
    this.steerError = undefined;
    this.beginTurn(prompt, config, segments, options);

    const query = await this.requireQuery();
    const isCurrent = () =>
      !this.disposed && generation === this.submissionGeneration && query === this.queryRuntime;
    if (!isCurrent()) return;
    await this.mcpServers.sync(query, config, isCurrent, this.submissionAbort.signal);
    if (!isCurrent()) return;
    await this.syncModel(query, config);
    if (!isCurrent()) return;
    const permissionMode = permissionModeForConfig(config);
    const basePermissionMode = basePermissionModeForConfig(config);
    const bypassPlan = config.mode === "plan" && basePermissionMode === "bypassPermissions";
    if (config.mode === "plan" && (bypassPlan || basePermissionMode === "auto")) {
      // Native Plan entry remembers the preceding mode. Re-enter Auto so its
      // classifier survives a policy/model change while already planning.
      // Confirm Bypass is permitted before honoring it in canUseTool; the
      // SDK's allowDangerouslySkipPermissions only makes it selectable.
      await this.setConfirmedPermissionMode(query, basePermissionMode);
      this.appliedPermissionMode = basePermissionMode;
      if (!isCurrent()) return;
    }
    if (permissionMode !== this.appliedPermissionMode || config.mode === "plan") {
      await this.setConfirmedPermissionMode(query, permissionMode);
      this.appliedPermissionMode = permissionMode;
    }

    if (!isCurrent()) return;
    this.bypassPlanPermissions = bypassPlan;
    await this.syncSandbox(query, config);
    if (!isCurrent()) return;
    await this.syncEffortFlags(query);
    await this.syncFastMode(query);

    const message = await buildSdkUserMessage(
      prompt,
      segments,
      options?.inlineInstructions,
      options?.turnContext,
    );
    if (this.disposed || generation !== this.submissionGeneration) return;
    const uuid = randomUUID();
    if (this.pendingPromptAdmission?.generation === generation)
      this.pendingPromptAdmission.uuid = uuid;
    this.promptQueue.push({ ...message, uuid });
  }

  private rejectPendingPromptAdmission(): void {
    const admission = this.pendingPromptAdmission;
    this.pendingPromptAdmission = undefined;
    admission?.reject?.(new Error("Claude ended before the prompt was accepted."));
  }

  private acknowledgePendingPromptAdmission(message: SDKMessage): void {
    const admission = this.pendingPromptAdmission;
    if (
      !admission?.uuid ||
      admission.generation !== this.submissionGeneration ||
      readParentToolUseId(message)
    )
      return;
    const matches =
      message.type === "user"
        ? (!("agent_id" in message) || !message.agent_id) && message.uuid === admission.uuid
        : (message.type === "assistant" ||
            message.type === "stream_event" ||
            message.type === "result") &&
          (message.type !== "assistant" || !message.error) &&
          (message.user_message_uuid === admission.uuid ||
            message.user_message_uuids?.includes(admission.uuid));
    if (!matches) return;
    this.pendingPromptAdmission = undefined;
    admission.acknowledge?.();
  }

  private discardPendingInputs(
    message: string,
    options: { retain?: "all" | "buffered" | "goals"; resetDelivery?: boolean } = {},
  ): void {
    const buffered = this.pendingSteers;
    const native = this.steerDelivery.takePending();
    const retained =
      options.retain === "all"
        ? [...native, ...buffered]
        : options.retain === "buffered"
          ? buffered
          : options.retain === "goals"
            ? this.steersSurvivingInterrupt(false)
            : [];
    this.pendingSteers = retained;
    if (options.resetDelivery) this.steerDelivery.reset();
    this.promptQueue.clear();
    this.rejectPendingPromptAdmission();
    const retainedSet = new Set(retained);
    const error = new Error(message);
    for (const steer of new Set([...native, ...buffered]))
      if (!retainedSet.has(steer)) steer[3]?.onPromptRejected?.(error);
  }

  private beginTurn(
    prompt: string,
    config: ThreadConfig,
    segments?: PromptSegment[],
    options?: StartTurnOptions,
  ): void {
    this.currentConfig = config;
    const turnId = `turn-${randomUUID()}`;
    this.currentTurnAssistantUuid = undefined;
    this.currentTurnInFlight = true;
    this.deferredCompletion.clear();
    this.clearDeferredFlushTimer();
    this.emitRuntimeEvents(
      startClaudeTurn(this.mapperState, turnId, prompt, segments, options?.userMessageItemId),
    );
    this.emitUpdate({ status: "working", attention: "working" });
    this.startGoalTracking();
  }

  /**
   * Deliver ordinary follow-ups immediately through the SDK without
   * resetting the running mapper. Commands and config changes need a fresh
   * turn; older CLIs also keep local admission because Stop cannot cancel
   * their queued input atomically.
   */
  async steerTurn(
    prompt: string,
    config: ThreadConfig,
    segments?: PromptSegment[],
    options?: StartTurnOptions,
  ): Promise<void> {
    if (this.disposed) return;
    if (this.queryEnded) throw new Error("Claude SDK stream has ended.");
    if (!this.currentTurnInFlight && !this.steerDelivery.hasPending) {
      return this.startTurn(prompt, config, segments, options);
    }
    const userMessageItemId = options?.userMessageItemId ?? `user-${randomUUID()}`;
    const steerOptions = { ...options, userMessageItemId };
    if (
      !this.steerDelivery.supported ||
      this.pendingSteers.length > 0 ||
      prompt.trimStart().startsWith("/") ||
      !isThreadConfigEqual(this.currentConfig, config)
    ) {
      this.pendingSteers.push([prompt, config, segments, steerOptions]);
      this.emitRuntimeEvents(
        steerClaudeTurn(this.mapperState, prompt, segments, userMessageItemId),
      );
      if (this.currentTurnInFlight && isGoalMutationPrompt(prompt)) this.interruptForGoalSteer();
      return;
    }
    const uuid = randomUUID();
    const generation = this.submissionGeneration;
    this.steerDelivery.add(uuid, [prompt, config, segments, steerOptions]);
    this.emitRuntimeEvents(steerClaudeTurn(this.mapperState, prompt, segments, userMessageItemId));
    try {
      await this.steerDelivery.serialize(async () => {
        if (this.disposed || generation !== this.submissionGeneration) return;
        const query = await this.requireQuery();
        await this.mcpServers.sync(
          query,
          config,
          () =>
            !this.disposed &&
            generation === this.submissionGeneration &&
            query === this.queryRuntime,
          this.submissionAbort.signal,
        );
        if (this.disposed || generation !== this.submissionGeneration) return;
        const message = await buildSdkUserMessage(
          prompt,
          segments,
          options?.inlineInstructions,
          options?.turnContext,
        );
        if (this.disposed || generation !== this.submissionGeneration) return;
        // A child may execute before the CLI registers its task. Wait for
        // that readiness edge instead of interrupting and killing it.
        let foreground: ClaudeForegroundSteerState = "none";
        if (this.pendingRequests.size === 0 && this.queryRuntime) {
          foreground = await this.steerDelivery.backgroundForegroundTools(
            this.queryRuntime,
            () =>
              [...this.mapperState.toolItemsById.values()].filter(
                (tool) =>
                  !tool.inputStreaming &&
                  !this.mapperState.subAgentChildToolItemIds?.has(tool.itemId) &&
                  (tool.itemType === "command_execution" || isSubAgentParentTool(tool)),
              ),
            () =>
              !this.disposed &&
              generation === this.submissionGeneration &&
              this.pendingRequests.size === 0,
          );
        }
        if (this.disposed || generation !== this.submissionGeneration) return;
        if (
          this.queryRuntime &&
          foreground === "none" &&
          !this.steerDelivery.canSendNow(this.queryRuntime) &&
          !this.steerDelivery.hasBackgroundedTools &&
          !this.hasLiveBackgroundWork() &&
          this.pendingRequests.size === 0
        ) {
          // Interrupt BEFORE sending new input so the old abort cannot catch
          // the replacement cycle. Leave earlier SDK-queued input runnable.
          await interruptClaudeQuery(this.queryRuntime, false).catch(() => {});
        }
        if (this.disposed || generation !== this.submissionGeneration) return;
        // Keep an open question/permission callback intact until it is answered.
        const priority = this.pendingRequests.size > 0 ? "later" : "now";
        this.steerDelivery.recordSubmitted(uuid);
        this.promptQueue.push({ ...message, uuid, priority });
        if (priority === "now" && foreground !== "blocked" && this.queryRuntime) {
          await this.steerDelivery.sendNow(
            this.queryRuntime,
            uuid,
            () =>
              !this.disposed &&
              generation === this.submissionGeneration &&
              this.pendingRequests.size === 0,
          );
        }
      });
    } catch (error) {
      if (this.disposed || generation !== this.submissionGeneration) return;
      this.steerError = error instanceof Error ? error.message : String(error);
      this.discardPendingInputs("Claude failed before the steer was accepted.");
      this.advanceSubmission();
      this.deferredCompletion.clear();
      this.clearDeferredFlushTimer();
      if (this.queryRuntime) {
        void interruptClaudeQuery(this.queryRuntime, true).catch(() => {});
      }
      this.emitUpdate({ status: "error", attention: "error", errorMessage: this.steerError });
      throw error;
    }
  }

  /**
   * A goal set/clear cannot wait for the running turn: the CLI's goal Stop hook
   * may keep it open forever. Interrupt it (after backgrounding live work),
   * re-stage any SDK-queued steers ahead of the goal command (the interrupt
   * cancels their SDK copies so they cannot run inside the dying turn), and let the interrupted result open the goal
   * command as a fresh turn via startPendingSteer. The user row was already
   * painted by steerTurn; startClaudeTurn re-emits it under the same item id,
   * which the stores treat as a no-op.
   */
  private interruptForGoalSteer(): void {
    if (this.interruptInFlight || !this.queryRuntime) return;
    this.discardPendingInputs("Claude interrupted the prompt before admission.", { retain: "all" });
    this.advanceSubmission();
    this.interruptInFlight = true;
    this.goalSteerInterruptInFlight = true;
    const runtime = this.queryRuntime;
    const cancelQueued = this.steerDelivery.supported;
    // Same rule as prepareSteerInterrupt: foreground Bash and subagents become
    // background tasks instead of dying with the replaced goal's turn.
    void (async () => {
      try {
        await runtime.backgroundTasks();
      } catch {
        // Older CLIs lack the control request; the interrupt still applies.
      }
      await interruptClaudeQuery(runtime, cancelQueued);
    })().catch(() => {});
  }

  /**
   * Staged steers that outlive an interrupted turn. A Poracode goal-steer
   * interrupt keeps all of them. Any other interrupt (user Stop, in-CLI Esc)
   * drops ordinary follow-ups but still delivers a queued goal set/clear as
   * the next turn: the user explicitly replaced or cleared the goal, and
   * silently dropping it would leave the dock on the goal they abandoned.
   */
  private steersSurvivingInterrupt(goalSteerInterrupt: boolean): typeof this.pendingSteers {
    if (goalSteerInterrupt) return this.pendingSteers;
    return this.pendingSteers.filter(([prompt]) => isGoalMutationPrompt(prompt));
  }

  private startPendingSteer(): boolean {
    const next = this.pendingSteers.shift();
    if (!next) return false;
    // startTurn opens the next lifecycle synchronously, before any idle update
    // can release the supervisor's FIFO queue. It also applies all live config.
    const options = next[3];
    let settled = false;
    const startOptions = options?.onPromptRejected
      ? {
          ...options,
          onPromptSubmitted: () => {
            settled = true;
            options.onPromptSubmitted?.();
          },
          onPromptRejected: (error: Error) => {
            if (settled) return;
            settled = true;
            options.onPromptRejected?.(error);
          },
        }
      : options;
    const submission = this.startTurn(next[0], next[1], next[2], startOptions);
    const generation = this.submissionGeneration;
    void submission.catch((error: unknown) => {
      if (this.disposed || generation !== this.submissionGeneration) return;
      const rejection = new Error("Claude failed before the steer was accepted.");
      this.discardPendingInputs(rejection.message);
      startOptions?.onPromptRejected?.(rejection);
      const message = error instanceof Error ? error.message : String(error);
      this.reportError(message);
      this.emitRuntimeEvents([{ type: "error", threadId: this.input.threadId, message }]);
      this.emitUpdate({ status: "error", attention: "error", errorMessage: message });
    });
    return true;
  }

  /**
   * Preserve Claude's foreground Bash commands and subagents before the shared
   * steer lifecycle interrupts the main turn. The SDK turns them into
   * background tasks, while Poracode stages the replacement prompt and opens it
   * as a fresh turn after the interrupted result settles.
   */
  async prepareSteerInterrupt(): Promise<void> {
    await this.queryRuntime?.backgroundTasks();
  }

  /**
   * Apply the configured model via a live control request when it differs from
   * the last applied one. setModel takes effect at the next turn boundary; it
   * never affects an in-flight turn.
   */
  private async syncModel(runtime: Query, config: ThreadConfig): Promise<void> {
    const model = applyClaudeContextSuffix(config.model, this.appliedContextSize);
    if (model === this.appliedModel) return;
    try {
      await runtime.setModel(model);
      this.appliedModel = model;
    } catch {
      // Older SDK transports can reject live model updates; the launch model still applies.
    }
  }

  private async syncSandbox(runtime: Query, config: ThreadConfig): Promise<void> {
    const disabled = basePermissionModeForConfig(config) === "bypassPermissions";
    if (disabled === this.appliedSandboxDisabled) return;
    // Bypass is Poracode's full-access choice. Inheriting a project's Bash
    // sandbox here prevents native browser launches even after tool approval.
    // Clearing our flag on exit restores the user's saved sandbox settings.
    await runtime.applyFlagSettings({ sandbox: disabled ? { enabled: false } : null });
    this.appliedSandboxDisabled = disabled;
  }

  /**
   * Effort and `ultracode` live in the flag-settings layer once the query runs
   * (CLI: `--effort` and `--settings '{"ultracode":true}'` at launch). Ultracode
   * runs at any effort, but an `effortLevel` change sent without the
   * `ultracode` key turns it off, so an effort change always carries both.
   */
  private async syncEffortFlags(runtime: Query): Promise<void> {
    const { effort, ultracode } = claudeEffortAndUltracode(this.currentConfig);
    const effortChanged = effort !== this.appliedEffort;
    if (!effortChanged && ultracode === this.appliedUltracode) return;
    try {
      await runtime.applyFlagSettings({
        ...(effortChanged
          ? { effortLevel: effort ? (effort.toLowerCase() as EffortLevel) : null }
          : {}),
        ultracode: ultracode ? true : null,
      });
      this.appliedEffort = effort;
      this.appliedUltracode = ultracode;
    } catch {
      // Older CLIs reject unknown flags; the launch effort still applies.
    }
  }

  /**
   * Fast mode is a session flag (`fastMode`), not a model-level setting. Apply
   * it through the flag-settings layer when the user enabled the Fast toggle.
   * When the account can't use fast mode the toggle is gated off upstream, so
   * `config.fast` is never true here in that case.
   */
  private async syncFastMode(runtime: Query): Promise<void> {
    const wantFast = this.currentConfig.fast === true;
    if (wantFast === this.appliedFast) return;
    try {
      await runtime.applyFlagSettings({ fastMode: wantFast ? true : null });
      this.appliedFast = wantFast;
    } catch {
      // Older CLIs ignore the flag; fast mode simply stays off.
    }
  }

  /**
   * WS2 stage 3: freeze the absolute resume point for a `numTurns` rollback
   * without touching session or provider state. The backend journals this
   * anchor and later restores from it, so a retried revert never recomputes
   * the target against an already-rolled-back conversation.
   */
  async createRevertAnchor(numTurns: number): Promise<ProviderRevertAnchor> {
    const resumeSessionAt = this.planResumeAnchor(numTurns);
    return {
      version: 1,
      data: {
        resumeSessionAt,
        remainingTurns: this.completedTurns.length - numTurns,
      },
    };
  }

  /**
   * Reopens the SDK query at the anchor's absolute resume point. Idempotent:
   * re-issuing an applied anchor with an unchanged ledger is a no-op, and a
   * ledger that grew past the anchor truncates back to the anchor's turn.
   */
  async restoreToRevertAnchor(anchor: ProviderRevertAnchor): Promise<ThreadHistory> {
    const data = parseClaudeRevertAnchor(anchor);
    const sessionId = this.assertRollbackReady();
    const resumeSessionAt = data.resumeSessionAt;
    // Absolute ledger truncation: anchor on the recorded turn's resume point,
    // not a relative count. An unknown anchor (fresh process resume with an
    // empty/partial ledger) leaves the ledger alone — the provider-side
    // reopen below still lands on the anchor position.
    const anchorIndex = this.completedTurns.findLastIndex(
      (turn) => turn.resumeSessionAt === resumeSessionAt,
    );
    if (this.activeResumeAt === resumeSessionAt && anchorIndex === this.completedTurns.length - 1) {
      // Already restored to this exact position.
      return { providerSessionId: sessionId, messages: [] };
    }
    if (anchorIndex >= 0) {
      this.completedTurns = this.completedTurns.slice(0, anchorIndex + 1);
    }
    this.reopenQuery(sessionId, resumeSessionAt);
    await this.requireQuery();
    return { providerSessionId: sessionId, messages: [] };
  }

  async rollbackThread(numTurns: number): Promise<ThreadHistory> {
    const sessionId = this.assertRollbackReady();
    const resumeSessionAt = this.planResumeAnchor(numTurns);
    this.completedTurns = this.completedTurns.slice(0, this.completedTurns.length - numTurns);
    this.reopenQuery(sessionId, resumeSessionAt);
    await this.requireQuery();
    return { providerSessionId: sessionId, messages: [] };
  }

  /** Shared rollback guards + absolute target computation (no mutation). */
  private planResumeAnchor(numTurns: number): string {
    this.assertRollbackReady();
    if (!Number.isInteger(numTurns) || numTurns <= 0) {
      throw new Error(`rollbackThread: numTurns must be a positive integer (got ${numTurns}).`);
    }
    if (numTurns > this.completedTurns.length) {
      throw new Error("Claude SDK rollback only supports turns completed in this runtime.");
    }
    const nextTurns = this.completedTurns.slice(0, this.completedTurns.length - numTurns);
    const resumeSessionAt = nextTurns.at(-1)?.resumeSessionAt;
    if (!resumeSessionAt) {
      throw new Error("Claude SDK rollback requires an assistant resume point.");
    }
    return resumeSessionAt;
  }

  private assertRollbackReady(): string {
    if (this.currentStatus === "working" || this.currentAttention === "working") {
      throw new Error("Claude SDK rollback is unavailable while a turn is running.");
    }
    if (this.pendingRequests.size > 0) {
      throw new Error("Claude SDK rollback is unavailable while a request is pending.");
    }
    // The CLI owns its background tasks: a relaunch would silently end them.
    if (this.hasLiveBackgroundWork()) {
      throw new Error(
        "Claude SDK rollback restarts Claude, which would end running background tasks. Stop the background tasks first, then try again.",
      );
    }
    if (!this.sessionId) {
      throw new Error("Claude SDK rollback requires an open session.");
    }
    return this.sessionId;
  }

  /** Restart with launch-only controls, optionally retaining a rollback anchor. */
  private reopenQuery(resumeSessionId: string | undefined, resumeSessionAt?: string): void {
    this.deferredCompletion.clear();
    this.clearDeferredFlushTimer();
    this.backgroundStopDrain.cancel();
    this.stopGoalTracking();
    this.cancelPendingRequests();
    this.emitRuntimeEvents(
      closeClaudeOpenItems(this.mapperState, { closePlan: true, abandonTools: true }),
    );
    this.mapperState.activeSubAgentTaskToTool?.clear();
    this.mapperState.activeSubAgentToolToTask?.clear();
    this.discardPendingInputs("Claude restarted before the steer was accepted.", {
      retain: "buffered",
      resetDelivery: true,
    });
    this.advanceSubmission();
    this.contextSteer?.cancel("The Claude query restarted before the context reached it.");
    this.currentTurnAssistantUuid = undefined;
    this.currentTurnInFlight = false;
    this.openedResumeSessionId = resumeSessionId;
    this.interruptInFlight = false;
    this.goalSteerInterruptInFlight = false;
    this.activeResumeAt = resumeSessionAt;
    this.promptQueue.close();
    const retiringQuery = this.queryRuntime;
    const retiringProcesses = [...this.spawnedProcesses];
    const retirement = this.retireQuery(retiringQuery, retiringProcesses);
    this.promptQueue = new AsyncPromptQueue();
    this.queryRuntime = undefined;
    this.queryReady = undefined;
    this.streamStarted = false;
    this.appliedModel = undefined;
    this.appliedPermissionMode = undefined;
    this.bypassPlanPermissions = false;
    this.appliedUltracode = false;
    this.appliedFast = false;
    this.startQuery(resumeSessionId, resumeSessionAt, retirement);
  }

  /** Drain the transcript and confirm descendant exit before resuming its session. */
  private async retireQuery(runtime: Query | undefined, children: ChildProcess[]): Promise<void> {
    try {
      runtime?.close();
      if (runtime) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            runtime.return(),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, CLI_SHUTDOWN_GRACE_MS);
            }),
          ]);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      }
    } finally {
      await Promise.all([
        runtime ? this.releaseMcpConfigFile(runtime) : undefined,
        ...children.map((child) => this.terminateSpawnedProcess(child)),
      ]);
    }
  }

  /**
   * The CLI reads `--mcp-config` before it answers `initialize`, so the file is
   * spent then. The entry stays until the query retires, which retries a failed removal.
   */
  private holdMcpConfigFile(runtime: Query, file: ClaudeMcpConfigFile): void {
    this.mcpConfigFiles.set(runtime, file);
    const release = () => void file.dispose();
    void Promise.resolve()
      .then(() => runtime.initializationResult())
      .then(release, release);
  }

  /** A failed removal keeps the entry, so session disposal tries again. */
  private async releaseMcpConfigFile(runtime: Query): Promise<void> {
    const file = this.mcpConfigFiles.get(runtime);
    if (file && (await file.dispose())) this.mcpConfigFiles.delete(runtime);
  }

  /**
   * A live (or still-starting) Claude query is a CLI process that can own
   * background work (or a goal continuation) even when the thread is idle.
   * Poracode intentionally does not keep a warm CLI process after an explicit
   * Stop: retire the query and resume its saved session on the next submit.
   * Steer interrupts reuse the process, so they never require this close.
   */
  requiresSessionCloseForInterrupt(reason: StructuredInterruptReason = "steer"): boolean {
    return (
      reason === "user-stop" &&
      !this.disposed &&
      (this.queryRuntime !== undefined || this.queryReady !== undefined)
    );
  }

  async interruptTurn(): Promise<void> {
    // A user Stop cancels ordinary follow-ups but not a queued goal set/clear
    // (see steersSurvivingInterrupt); the interrupted result delivers it.
    this.goalSteerInterruptInFlight = false;
    this.discardPendingInputs("Claude stopped before the steer was accepted.", {
      retain: "goals",
      resetDelivery: true,
    });
    this.contextSteer?.cancel("The Claude turn was stopped before the context reached it.");
    this.advanceSubmission();
    this.interruptInFlight = true;
    this.cancelPendingRequests("User cancelled tool execution.");
    try {
      if (this.queryRuntime && !this.mcpServers.isUnsafe(this.queryRuntime)) {
        await interruptClaudeQuery(this.queryRuntime, this.steerDelivery.supported);
      }
    } catch {
      // Best-effort; stream/result handling will settle state if the SDK already stopped.
    }
  }

  forceCompleteTurn(): void {
    this.cancelPendingRequests("User cancelled tool execution.");
    // A process-tree kill covers native children, but WSL/detached task trees
    // can outlive the CLI. The drain owns the foreground interrupt and keeps
    // the stream alive (via dispose) until the native stop controls and their
    // terminal evidence settle. An empty roster keeps a short receptive window
    // for a task-start frame racing this Stop.
    const runtime = this.queryRuntime;
    void this.backgroundStopDrain.begin(
      runtime !== undefined,
      runtime ? () => interruptClaudeQuery(runtime, true) : undefined,
    );
    this.backgroundTaskControls.reset();
    this.discardPendingInputs("Claude ended before the steer was accepted.", {
      resetDelivery: true,
    });
    this.contextSteer?.cancel("The Claude turn ended before the context reached it.");
    this.advanceSubmission();
    this.deferredCompletion.clear();
    this.clearDeferredFlushTimer();
    this.stopGoalTracking();
    this.mapperState.activeSubAgentTaskToTool?.clear();
    this.mapperState.activeSubAgentToolToTask?.clear();
    const events = clearBackgroundTasks(this.mapperState);
    events.push(...closeClaudeOpenItems(this.mapperState, { closePlan: true }));
    if (this.mapperState.currentTurnId) {
      events.push({
        type: "turn.completed",
        threadId: this.input.threadId,
        turnId: this.mapperState.currentTurnId,
        state: "interrupted",
      });
      delete this.mapperState.currentTurnId;
    }
    this.currentTurnAssistantUuid = undefined;
    this.currentTurnInFlight = false;
    this.emitRuntimeEvents(events);
  }

  async resolveServerRequest(requestId: ThreadServerRequestId, response: unknown): Promise<void> {
    const pending = this.pendingRequests.get(requestId);
    if (!pending) return;
    if (pending.kind === "elicitation") {
      const result = normalizeClaudeElicitationResponse(pending.request, response);
      this.settleElicitation(requestId, result);
      return;
    }
    if (pending.kind === "question") {
      this.pendingRequests.delete(requestId);
      if (isQuestionCancelResponse(response)) {
        pending.resolve({ behavior: "deny", message: "User cancelled tool execution." });
        this.emitRuntimeEvents([
          {
            type: "request.resolved",
            threadId: this.input.threadId,
            requestId: String(requestId),
            outcome: "cancelled",
          },
        ]);
        this.updatePendingRequestStatus();
        return;
      }
      const rawAnswers = rawQuestionAnswers(response, pending);
      const answers = normalizeQuestionAnswersForSdk(rawAnswers, pending);
      pending.resolve({
        behavior: "allow",
        updatedInput: {
          questions: pending.originalQuestions,
          answers,
        },
      });
      this.emitRuntimeEvents([
        {
          type: "request.resolved",
          threadId: this.input.threadId,
          requestId: String(requestId),
          outcome: "answered",
        },
        ...buildClaudeQuestionAnswerEvents({
          threadId: this.input.threadId,
          itemId: `question-answer-${randomUUID()}`,
          questions: pending.questions,
          answers: rawAnswers,
        }),
      ]);
      this.updatePendingRequestStatus();
      return;
    }

    if (pending.resolving) return pending.resolving;
    const resolving = this.resolvePermissionRequest(requestId, pending, response);
    pending.resolving = resolving;
    try {
      await resolving;
    } finally {
      delete pending.resolving;
    }
  }

  private async resolvePermissionRequest(
    requestId: ThreadServerRequestId,
    pending: PendingPermission,
    response: unknown,
  ): Promise<void> {
    const decision = permissionDecision(response);
    if (
      decision.kind === "acceptForSession" &&
      (!pending.suggestions?.length ||
        (decision.suggestionIndex !== undefined && !pending.suggestions[decision.suggestionIndex]))
    ) {
      // An older client may still display the former synthetic Always allow
      // option. Keep the request open rather than silently treating it as once.
      throw new Error(msg("thread.permission.persistentUnavailable"));
    }
    if (decision.kind === "accept" || decision.kind === "acceptForSession") {
      let approvedPlanMode: PermissionMode | undefined;
      if (isExitPlanModeToolName(pending.toolName)) {
        // Approval resumes this same turn, before the saved client config
        // reaches startTurn. Leave native Plan active until the response's
        // permission update atomically applies the selected policy.
        this.bypassPlanPermissions = false;
        approvedPlanMode =
          exitPlanApprovalMode(response) ?? basePermissionModeForConfig(this.currentConfig);
        const runtime = await this.requireQuery();
        if (this.pendingRequests.get(requestId) !== pending) return;
        const config: ThreadConfig = {
          ...this.currentConfig,
          mode: "agent",
          approvalPolicy: approvedPlanMode,
        };
        await this.syncSandbox(runtime, config);
        if (this.pendingRequests.get(requestId) !== pending) return;
        this.currentConfig = config;
        this.appliedPermissionMode = approvedPlanMode;
      }
      this.pendingRequests.delete(requestId);
      const pickedSuggestion =
        decision.suggestionIndex !== undefined
          ? pending.suggestions?.[decision.suggestionIndex]
          : undefined;
      const updatedPermissions: PermissionUpdate[] | undefined = approvedPlanMode
        ? [{ type: "setMode", mode: approvedPlanMode, destination: "session" }]
        : decision.kind === "acceptForSession" && pending.suggestions
          ? pickedSuggestion
            ? [pickedSuggestion]
            : pending.suggestions
          : undefined;
      pending.resolve({
        behavior: "allow",
        updatedInput: pending.toolInput,
        ...(updatedPermissions ? { updatedPermissions } : {}),
      });
      this.emitRuntimeEvents([
        {
          type: "request.resolved",
          threadId: this.input.threadId,
          requestId: String(requestId),
          outcome: "accepted",
        },
      ]);
      this.updatePendingRequestStatus();
      return;
    }

    this.pendingRequests.delete(requestId);
    pending.resolve({
      behavior: "deny",
      message: buildDenyMessage(decision.kind, pending),
    });
    this.emitRuntimeEvents([
      {
        type: "request.resolved",
        threadId: this.input.threadId,
        requestId: String(requestId),
        outcome: "declined",
      },
    ]);
    this.updatePendingRequestStatus();
  }

  private hasPendingTurn(): boolean {
    return (
      this.currentTurnInFlight ||
      this.deferredCompletion.hasPending ||
      this.pendingSteers.length > 0 ||
      this.steerDelivery.hasPending
    );
  }

  private updatePendingRequestStatus(): void {
    if (this.disposed) return;
    const pending = this.pendingRequests.values().next().value;
    const status = !pending
      ? this.hasPendingTurn()
        ? "working"
        : "idle"
      : pending.kind === "permission"
        ? "needs_approval"
        : "needs_reply";
    this.emitUpdate({ status, attention: status === "idle" ? "none" : status });
  }

  private settleElicitation(requestId: ThreadServerRequestId, result: ElicitationResult): void {
    const pending = this.pendingRequests.get(requestId);
    if (!pending || pending.kind !== "elicitation") return;
    this.pendingRequests.delete(requestId);
    pending.cleanup();
    pending.resolve(result);
    this.emitRuntimeEvents([
      {
        type: "request.resolved",
        threadId: this.input.threadId,
        requestId: String(requestId),
        outcome:
          result.action === "accept"
            ? "answered"
            : result.action === "decline"
              ? "declined"
              : "cancelled",
      },
    ]);
    this.updatePendingRequestStatus();
  }

  private cancelToolRequest(requestId: ThreadServerRequestId): void {
    const pending = this.pendingRequests.get(requestId);
    if (!pending || pending.kind === "elicitation") return;
    this.pendingRequests.delete(requestId);
    pending.resolve({ behavior: "deny", message: "User cancelled tool execution." });
    this.emitRuntimeEvents([
      {
        type: "request.resolved",
        threadId: this.input.threadId,
        requestId: String(requestId),
        outcome: "cancelled",
      },
    ]);
    this.updatePendingRequestStatus();
  }

  private startGoalTracking(): void {
    this.stopGoalTracking();
    if (!this.mapperState.activeGoalItemId) return;
    this.goalTrackingTimer = setInterval(() => {
      if (this.disposed || !this.mapperState.activeGoalItemId) {
        this.stopGoalTracking();
        return;
      }
      void this.refreshContextUsage();
    }, 15_000);
  }

  private stopGoalTracking(): void {
    if (this.goalTrackingTimer !== undefined) {
      clearInterval(this.goalTrackingTimer);
      this.goalTrackingTimer = undefined;
    }
  }

  /** Resolves when a forced stop leaves native work unconfirmed. */
  forcedStopWarning(): Promise<string | undefined> {
    return this.backgroundStopDrain.warningForStop();
  }

  dispose(): Promise<void> {
    if (this.disposal) {
      this.backgroundTaskControls.reset();
      return this.disposal;
    }
    const firstDisposal = !this.disposed;
    const taskDrain = this.backgroundStopDrain.begin(false);
    // A provider stream must stay live while terminal task confirmations drain;
    // otherwise every other frame is dropped until disposal.
    if (!this.backgroundStopDrain.active) this.disposed = true;
    this.backgroundTaskControls.reset();
    const disposal = Promise.resolve()
      .then(async () => {
        if (firstDisposal) this.closeSessionResources();
        // Query creation can still be resolving the executable or spawning its child.
        await this.queryReady?.catch(() => undefined);
        await Promise.all([...this.mcpConfigFiles.keys()].map((q) => this.releaseMcpConfigFile(q)));
        await taskDrain;
        this.disposed = true;
        // Release the query input only after the native stop window closes.
        this.promptQueue.close();
        let closeFailure: { error: unknown } | undefined;
        try {
          const runtime = this.queryRuntime;
          runtime?.close();
          // Let the owner CLI shut down through its own transport wait before
          // the process-tree kill below force-terminates anything left. The
          // grace is bounded: a hung return() must not strand cleanup.
          if (typeof runtime?.return === "function") {
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
              await Promise.race([
                runtime.return().catch(() => undefined),
                new Promise<void>((resolve) => {
                  timer = setTimeout(resolve, CLI_SHUTDOWN_GRACE_MS);
                }),
              ]);
            } finally {
              if (timer !== undefined) clearTimeout(timer);
            }
          }
        } catch (error) {
          closeFailure = { error };
        }
        while (this.spawnedProcesses.size > 0 || this.processTerminations.size > 0) {
          const pending = new Set(this.processTerminations.values());
          for (const child of this.spawnedProcesses)
            pending.add(this.terminateSpawnedProcess(child));
          const outcomes = await Promise.allSettled(pending);
          const failure = outcomes.find((outcome) => outcome.status === "rejected");
          if (failure?.status === "rejected") throw failure.reason;
        }
        if (closeFailure) throw closeFailure.error;
        this.queryRuntime = undefined;
        this.queryReady = undefined;
        this.listener?.onClose();
      })
      .catch((error: unknown) => {
        this.disposal = undefined;
        throw error;
      });
    this.disposal = disposal;
    return disposal;
  }

  private closeSessionResources(): void {
    this.discardPendingInputs("Claude closed before the steer was accepted.", {
      resetDelivery: true,
    });
    this.contextSteer?.cancel("The Claude session closed before the context reached it.");
    this.advanceSubmission();
    this.stopGoalTracking();
    this.flushDeferredCompletion();
    this.cancelPendingRequests();
    this.emitRuntimeEvents(closeClaudeOpenItems(this.mapperState, { closePlan: true }));
  }

  private cancelPendingRequests(message = "Session closed."): void {
    for (const [requestId, pending] of this.pendingRequests) {
      if (pending.kind === "elicitation") {
        pending.cleanup();
        pending.resolve({ action: "cancel" });
      } else {
        pending.resolve({ behavior: "deny", message });
      }
      this.emitRuntimeEvents([
        {
          type: "request.resolved",
          threadId: this.input.threadId,
          requestId: String(requestId),
          outcome: "cancelled",
        },
      ]);
    }
    this.pendingRequests.clear();
  }

  /**
   * Prevent new SDK children after shutdown begins, and retain raced children
   * until their process termination has been confirmed.
   */
  private spawnTrackedProcess(
    spawn: () => SpawnedProcess,
    ownedProcessGroup = false,
  ): SpawnedProcess {
    if (this.disposed) throw new Error("ClaudeSdkSession cannot spawn after disposal.");
    const proc = spawn();
    const child = proc as unknown as ChildProcess;
    if (ownedProcessGroup) this.ownedProcessGroups.add(child);
    this.spawnedProcesses.add(child);
    const forget = (): void => {
      // A detached leader can exit while its descendants still own the process group.
      if (!ownedProcessGroup) this.spawnedProcesses.delete(child);
    };
    child.once("exit", forget);
    if (this.disposed) {
      // Disposal observes the same promise; keep failed children available for retry.
      void this.terminateSpawnedProcess(child).catch(() => {});
    }
    return proc;
  }

  private terminateSpawnedProcess(child: ChildProcess): Promise<void> {
    const pending = this.processTerminations.get(child);
    if (pending) return pending;
    const termination = Promise.resolve()
      .then(() =>
        awaitProcessTermination(child, {
          ownedProcessGroup: this.ownedProcessGroups.has(child),
        }),
      )
      .then(() => {
        this.spawnedProcesses.delete(child);
      })
      .finally(() => {
        this.processTerminations.delete(child);
      });
    this.processTerminations.set(child, termination);
    return termination;
  }

  private requireQuery(): Promise<Query> {
    if (this.queryEnded) throw new Error("Claude SDK stream has ended.");
    if (!this.queryReady) throw new Error("ClaudeSdkSession.openThread has not completed.");
    return this.queryReady;
  }

  private startQuery(
    resumeSessionId: string | undefined,
    resumeSessionAt?: string,
    retirement?: Promise<void>,
  ): void {
    if (this.disposed) throw new Error("ClaudeSdkSession cannot open a disposed session.");
    if (this.streamStarted) return;
    this.streamStarted = true;
    this.queryEnded = false;
    this.steerDelivery.supported = false;
    this.backgroundTaskControls.reset();
    this.activeResumeAt = resumeSessionAt;
    // The `background_tasks_changed` level is per CLI process: it is not
    // emitted at startup, so a restarted query (rollback re-spawns the CLI)
    // must reset to the empty set and let the next membership change
    // repopulate it — stale ids would hold goal completion forever.
    this.emitRuntimeEvents(clearBackgroundTasks(this.mapperState));

    this.queryReady = (async () => {
      if (retirement) await retirement;
      if (this.disposed) throw new Error("ClaudeSdkSession was disposed during query retirement.");
      const wslPrime =
        this.input.projectLocation.kind === "wsl"
          ? primeWslProjectShellEnv(
              this.input.projectLocation.distro,
              this.input.projectLocation.linuxPath,
            )
          : undefined;
      const sdk = await import("@anthropic-ai/claude-agent-sdk");
      const { query } = sdk;
      const wslShellEnv = wslPrime ? await wslPrime : undefined;
      const permissionMode = basePermissionModeForConfig(this.currentConfig);
      const contextSize = this.currentConfig.contextSize;
      const contextWindow = resolveClaudeContextWindowTokens(contextSize);
      const model = applyClaudeContextSuffix(this.currentConfig.model, contextSize);
      // The SDK's spawn options determine PATH for the child. Prefer the project-scoped shell env
      // captured by `primeProjectShellEnv` (fnm / asdf / mise / volta cd-hooks
      // applied at the project root) over Electron's `process.env`, which on
      // macOS-from-Finder is launchd's skeleton PATH and pins the CLI to
      // homebrew node regardless of `.nvmrc`. Falls back to the homedir-scoped
      // primed env, then to bare `process.env`.
      const posixCwd = projectCwd(this.input.projectLocation);
      const posixEnv =
        this.input.projectLocation.kind === "posix"
          ? (getProjectShellEnv(posixCwd) ??
            getPrimedPosixEnv() ??
            (process.env as Record<string, string>))
          : undefined;
      // CLI parity defaults go first so inherited, settings, and profile values
      // win, and yield to the shell env the spawn layers this env over.
      const launchLocation = this.input.projectLocation;
      const parityDefaults = claudeSdkCliParityDefaults(
        launchLocation.kind === "wsl"
          ? wslShellEnv
          : launchLocation.kind === "windows"
            ? getProjectShellEnv(launchLocation.path)
            : undefined,
      );
      const env: Record<string, string | undefined> =
        launchLocation.kind === "wsl"
          ? {
              ...parityDefaults,
              CLAUDE_AGENT_SDK_CLIENT_APP: "poracode",
              BROWSER: "/bin/true",
              ...claudeSdkSettingsEnv(this.input.projectLocation, this.input.agentSettings),
              ...(this.input.env ?? {}),
            }
          : {
              ...parityDefaults,
              ...(posixEnv ?? process.env),
              CLAUDE_AGENT_SDK_CLIENT_APP: "poracode",
              ...claudeSdkSettingsEnv(this.input.projectLocation, this.input.agentSettings),
              ...(this.input.env ?? {}),
            };
      if (process.platform === "win32" && launchLocation.kind !== "wsl") {
        // Windows environment names are case-insensitive. Remove inherited
        // spellings so the child receives the session's explicit overrides.
        for (const [key, value] of Object.entries(this.input.env ?? {})) {
          for (const inherited of Object.keys(env)) {
            if (inherited !== key && inherited.toLowerCase() === key.toLowerCase()) {
              delete env[inherited];
            }
          }
          env[key] = value;
        }
      }
      // Posix builds ship without the SDK's bundled `claude` SEA binary
      // (electron-builder strips `@anthropic-ai/claude-agent-sdk-*` from the
      // asar). The SDK falls back to that binary when `pathToClaudeCodeExecutable`
      // is missing, so unresolved on posix is a hard error — surface it
      // explicitly instead of letting the SDK throw its "Native CLI binary
      // for darwin-arm64 not found" message.
      let claudeExecutablePath: string | undefined;
      switch (this.input.projectLocation.kind) {
        case "posix": {
          claudeExecutablePath =
            resolveAgentBinaryPath(this.input.projectLocation, "claude") ??
            (await resolveExecutablePathAsync("claude"));
          if (!claudeExecutablePath) {
            throw new Error(
              "Claude Code CLI not found on PATH. Install Claude Code (`npm i -g @anthropic-ai/claude-code` or via Homebrew) and restart Poracode.",
            );
          }
          break;
        }
        case "windows": {
          claudeExecutablePath = resolveAgentBinaryPath(this.input.projectLocation, "claude");
          break;
        }
        case "wsl":
          // WSL spawns through wsl.exe (see spawnClaudeInWsl), but the SDK
          // still resolves `pathToClaudeCodeExecutable` eagerly — if unset,
          // it tries to load its bundled win32-x64 SEA binary and throws
          // "Native CLI binary for win32-x64 not found" even though our
          // custom `spawnClaudeCodeProcess` will override the actual spawn.
          // Pass the in-distro path as a placeholder; fall back to `claude`
          // so the SDK's truthy check passes when detection hasn't primed
          // the binary cache yet.
          claudeExecutablePath =
            resolveAgentBinaryPath(this.input.projectLocation, "claude") ?? "claude";
          break;
        default: {
          const _exhaustive: never = this.input.projectLocation;
          void _exhaustive;
        }
      }
      // A restart spawns with the set the last turn resolved, so its first turn
      // does not hold the prompt to re-send servers added since launch.
      // The host hands over the managed set at launch and again before each
      // turn, so a restart never revives servers it has since withdrawn.
      const mcpServers = this.deferMcpServersToTurn
        ? buildClaudeMcpServers([...this.managedMcpServers])
        : this.mcpServers.spawnSet(buildClaudeMcpServers(this.input.mcpServers ?? []));
      const hasMcp = Object.keys(mcpServers).length > 0;
      const backgroundMcp =
        hasMcp &&
        (await canConnectClaudeMcpInBackground(this.input.projectLocation, model, env, (options) =>
          sdk.resolveSettings(options),
        ));
      let spawnClaudeCodeProcess: ((spawnOptions: SpawnOptions) => SpawnedProcess) | undefined;
      switch (this.input.projectLocation.kind) {
        case "wsl": {
          const location = this.input.projectLocation;
          spawnClaudeCodeProcess = (spawnOptions) =>
            this.spawnTrackedProcess(() => spawnClaudeInWsl(location, spawnOptions));
          break;
        }
        case "windows": {
          const location = this.input.projectLocation;
          spawnClaudeCodeProcess = (spawnOptions) =>
            this.spawnTrackedProcess(() => spawnClaudeNative(location, spawnOptions));
          break;
        }
        case "posix": {
          spawnClaudeCodeProcess = (spawnOptions) =>
            this.spawnTrackedProcess(
              () =>
                spawnChild(
                  spawnOptions.command,
                  claudeSdkPermissionArgs(
                    spawnOptions.args,
                    process.getuid?.(),
                    spawnOptions.env.IS_SANDBOX === "1" ||
                      Boolean(spawnOptions.env.CLAUDE_CODE_BUBBLEWRAP),
                  ),
                  {
                    cwd: spawnOptions.cwd,
                    env: spawnOptions.env,
                    signal: spawnOptions.signal,
                    stdio: ["pipe", "pipe", "pipe"],
                    detached: true,
                  },
                ) as unknown as SpawnedProcess,
              true,
            );
          break;
        }
      }
      const launchEffort = claudeEffortAndUltracode(this.currentConfig).effort;
      const nativeChromeArgs = claudeSdkNativeChromeArgs(
        this.input.projectLocation,
        this.input.agentSettings,
      );
      const contextEnv = claudeContextWindowEnv(contextSize);
      // Servers go to the CLI at spawn, so its first request already lists them
      // (a resumed turn included). A private file keeps bearer headers and env
      // values out of argv; WSL keeps the inline option, as the file's host path
      // would need translating for the distro.
      const mcpConfigFile =
        hasMcp && this.input.projectLocation.kind !== "wsl"
          ? await writeClaudeMcpConfigFile(this.input.projectLocation, mcpServers)
          : undefined;
      const options: ClaudeQueryOptions = {
        cwd: projectCwd(this.input.projectLocation),
        model,
        systemPrompt: CLAUDE_GUI_SYSTEM_PROMPT,
        settingSources: ["user", "project", "local"],
        permissionMode,
        // An explicitly resolved CLI may predate the initialize delivery protocol.
        ...(claudeExecutablePath ? { settingsDelivery: "argv" as const } : {}),
        // A WSL CLI must support initialization over stdin to keep MCP secrets out of argv.
        ...(hasMcp && !mcpConfigFile ? { mcpServersDelivery: "initialize" as const } : {}),
        // Like the terminal launch, allow the user to select Bypass later;
        // the selected permission mode and native policy checks still apply.
        allowDangerouslySkipPermissions: true,
        ...(resumeSessionId ? { resume: resumeSessionId } : {}),
        ...(resumeSessionAt ? { resumeSessionAt } : {}),
        ...(!resumeSessionId && this.sessionId ? { sessionId: this.sessionId } : {}),
        includePartialMessages: true,
        extraArgs: {
          "replay-user-messages": null,
          ...nativeChromeArgs,
          ...(mcpConfigFile ? { "mcp-config": mcpConfigFile.path } : {}),
        },
        forwardSubagentText: true,
        canUseTool: this.canUseTool,
        onElicitation: this.onElicitation,
        ...(this.contextSteer ? { hooks: this.contextSteer.hooks } : {}),
        env: {
          ...env,
          ...contextEnv,
          // Connect in the background instead of holding the first request; the
          // model finds the tools through ToolSearch. An explicit value wins.
          ...(backgroundMcp && env.CLAUDE_CODE_MCP_STARTUP_WAIT_MS === undefined
            ? { CLAUDE_CODE_MCP_STARTUP_WAIT_MS: "0" }
            : {}),
        },
        ...(launchEffort
          ? { effort: launchEffort as NonNullable<ClaudeQueryOptions["effort"]> }
          : {}),
        ...(claudeExecutablePath ? { pathToClaudeCodeExecutable: claudeExecutablePath } : {}),
        ...(hasMcp && !mcpConfigFile ? ({ mcpServers } as Partial<ClaudeQueryOptions>) : {}),
        spawnClaudeCodeProcess,
      };

      let runtime: Query;
      try {
        if (this.disposed) throw new Error("ClaudeSdkSession was disposed during query creation.");
        runtime = query({ prompt: this.promptQueue, options });
      } catch (error) {
        await mcpConfigFile?.dispose();
        throw error;
      }
      this.queryRuntime = runtime;
      if (mcpConfigFile) this.holdMcpConfigFile(runtime, mcpConfigFile);
      this.mcpServers.initialize(runtime, mcpServers);
      this.appliedModel = model;
      this.appliedContextWindow = contextWindow;
      this.appliedContextSize = contextSize;
      // The CLI can silently fall back when settings forbid Bypass. Confirm
      // that mode through the control API before disabling the saved sandbox.
      this.appliedPermissionMode =
        permissionMode === "bypassPermissions" ? undefined : permissionMode;
      this.appliedSandboxDisabled = false;
      void this.refreshSlashCommands(this.queryRuntime);
      // The ultracode flag is sent below via applyFlagSettings.
      this.appliedEffort = launchEffort;
      void this.syncEffortFlags(this.queryRuntime);
      void this.syncFastMode(this.queryRuntime);
      void enableBashEditDiff(this.queryRuntime);
      return this.queryRuntime;
    })();

    void this.queryReady
      .then(async (runtime) => {
        try {
          for await (const message of runtime) {
            if (this.disposed || runtime !== this.queryRuntime) break;
            this.handleSdkMessage(message);
          }
          if (runtime !== this.queryRuntime) return;
          this.queryEnded = true;
          this.discardPendingInputs("Claude closed before the steer was accepted.", {
            resetDelivery: true,
          });
          this.advanceSubmission();
          if (!this.disposed) {
            if (this.currentTurnInFlight) {
              this.forceCompleteTurn();
              this.emitUpdate({ status: "idle", attention: "none" });
            }
            this.flushDeferredCompletion();
            this.releaseEndedProcessTasks();
          }
        } catch (error) {
          if (runtime !== this.queryRuntime) return;
          this.queryEnded = true;
          this.discardPendingInputs("Claude failed before the steer was accepted.", {
            resetDelivery: true,
          });
          this.advanceSubmission();
          this.contextSteer?.cancel("The Claude query failed before the context reached it.");
          if (!this.disposed) {
            captureSupervisorException(error, {
              "poracode.feature_area": "provider-sdk",
              "poracode.provider": "claude",
            });
            const message = error instanceof Error ? error.message : String(error);
            this.reportError(message);
            this.emitRuntimeEvents([{ type: "error", threadId: this.input.threadId, message }]);
            this.flushDeferredCompletion();
            this.releaseEndedProcessTasks();
          }
        }
      })
      .catch((error) => {
        if (this.disposed) return;
        captureSupervisorException(error, {
          "poracode.feature_area": "provider-sdk",
          "poracode.provider": "claude",
        });
        const message = error instanceof Error ? error.message : String(error);
        this.reportError(message);
        this.emitRuntimeEvents([{ type: "error", threadId: this.input.threadId, message }]);
      });
  }

  private readonly onElicitation: OnElicitation = async (request, { signal }) => {
    if (this.disposed || signal.aborted) return { action: "cancel" };
    const requestId = `claude-elicitation-${randomUUID()}` as ThreadServerRequestId;
    const event = mapClaudeElicitationRequest(this.input.threadId, String(requestId), request);
    if (!event) return { action: "cancel" };
    return await new Promise<ElicitationResult>((resolve) => {
      const cancel = () => {
        this.settleElicitation(requestId, { action: "cancel" });
      };
      this.pendingRequests.set(requestId, {
        kind: "elicitation",
        request,
        resolve,
        cleanup: () => signal.removeEventListener("abort", cancel),
      });
      signal.addEventListener("abort", cancel, { once: true });
      this.updatePendingRequestStatus();
      this.emitRuntimeEvents([event]);
    });
  };

  private readonly canUseTool: CanUseTool = async (toolName, toolInput, callbackOptions) => {
    if (this.disposed) return { behavior: "deny", message: "Session closed." };
    if (callbackOptions.signal.aborted)
      return { behavior: "deny", message: "User cancelled tool execution." };
    if (this.bypassPlanPermissions && canBypassPlanPermission(toolName, callbackOptions)) {
      return { behavior: "allow", updatedInput: toolInput };
    }
    if (toolName === "AskUserQuestion") {
      const requestId = `claude-question-${randomUUID()}` as ThreadServerRequestId;
      const questions = parseClaudeQuestions(toolInput);
      return await new Promise<PermissionResult>((resolve) => {
        this.pendingRequests.set(requestId, {
          kind: "question",
          questions,
          originalQuestions: toolInput.questions,
          resolve,
        });
        callbackOptions.signal.addEventListener(
          "abort",
          () => {
            this.cancelToolRequest(requestId);
          },
          { once: true },
        );
        this.emitRuntimeEvents([
          mapClaudeQuestionRequest({
            threadId: this.input.threadId,
            requestId: String(requestId),
            questions,
          }),
        ]);
        this.updatePendingRequestStatus();
      });
    }

    const requestId = `claude-perm-${randomUUID()}` as ThreadServerRequestId;
    const suggestions = callbackOptions.suppressAlwaysAllowRule
      ? undefined
      : callbackOptions.suggestions;
    return await new Promise<PermissionResult>((resolve) => {
      this.pendingRequests.set(requestId, {
        kind: "permission",
        toolName,
        toolInput,
        ...(suggestions ? { suggestions: [...suggestions] } : {}),
        resolve,
      });
      callbackOptions.signal.addEventListener(
        "abort",
        () => {
          this.cancelToolRequest(requestId);
        },
        { once: true },
      );
      this.emitRuntimeEvents([
        mapClaudePermissionRequest({
          threadId: this.input.threadId,
          requestId: String(requestId),
          toolName,
          toolInput,
          ...(callbackOptions.title ? { title: callbackOptions.title } : {}),
          ...(callbackOptions.description ? { description: callbackOptions.description } : {}),
          ...(callbackOptions.displayName ? { displayName: callbackOptions.displayName } : {}),
          ...(callbackOptions.blockedPath ? { blockedPath: callbackOptions.blockedPath } : {}),
          ...(callbackOptions.decisionReason
            ? { decisionReason: callbackOptions.decisionReason }
            : {}),
          ...(callbackOptions.toolUseID ? { toolUseID: callbackOptions.toolUseID } : {}),
          ...(suggestions ? { suggestions } : {}),
          cwd: projectCwd(this.input.projectLocation),
        }),
      ]);
      this.updatePendingRequestStatus();
    });
  };

  /**
   * The SDK can resume the model after a turn has already settled to `idle` —
   * a `ScheduleWakeup`, a `/loop` tick, or a backgrounded Bash task finishing
   * all re-invoke it WITHOUT a user prompt, so none of them flow through
   * `startTurn`. Such a resume streams assistant content (`item.started` /
   * `content.delta`) with neither a fresh `turn.started` nor a `working`
   * status, which leaves the GUI thread stuck on `idle` while answers stream
   * in: the renderer's reopen safety-net is gated off by the prior
   * `turn.completed`, and the SDK does not reliably emit
   * `session_state_changed: "running"` on these resumes. Detect the first
   * assistant activity after a settled turn and open a new runtime turn so both
   * the status channel and the renderer's turn-open gate reflect that the model
   * is working again. The eventual `result` then closes this turn normally.
   */
  private beginResumedTurnIfNeeded(message: SDKMessage): void {
    if (this.disposed || this.currentTurnInFlight) return;
    if (!isResumedAssistantActivity(message)) return;
    const turnId = `turn-${randomUUID()}`;
    this.currentTurnInFlight = true;
    this.currentTurnAssistantUuid = undefined;
    this.deferredCompletion.clear();
    this.clearDeferredFlushTimer();
    delete this.mapperState.pendingGoalCompletionOnTaskDrain;
    // Seed the mapper's turn id so the eventual `result` emits the matching
    // `turn.completed`, re-closing the renderer's turn-open gate.
    this.mapperState.currentTurnId = turnId;
    this.emitRuntimeEvents([{ type: "turn.started", threadId: this.input.threadId, turnId }]);
    this.emitUpdate({ status: "working", attention: "working" });
    this.startGoalTracking();
  }

  private handleSdkMessage(message: SDKMessage): void {
    if (this.backgroundStopDrain.active) {
      this.backgroundStopDrain.observe(message);
      return;
    }
    if (this.backgroundTaskControls.shouldIgnore(message)) return;
    // History and admission are separate: only a correlated main-thread
    // replay or reply proves that the current prompt was consumed.
    if (
      (message.type === "user" || message.type === "assistant") &&
      !readParentToolUseId(message)
    ) {
      this.sessionHasHistory = true;
      this.activeResumeAt = undefined;
    }
    if (message.type !== "result") this.acknowledgePendingPromptAdmission(message);
    const sessionId =
      "session_id" in message && typeof message.session_id === "string"
        ? message.session_id
        : undefined;
    if (sessionId && sessionId !== this.sessionId && this.shouldAdoptSessionId(message)) {
      this.sessionId = sessionId;
      // Same conversation under a new provider session id: new usage scope epoch.
      this.mapperState.usageScope?.adoptScope(sessionId);
      this.emitUpdate({
        status: this.currentStatus,
        attention: this.currentAttention,
        sessionRef: createKnownSessionRef(sessionId),
      });
    }

    const consumedSteer = this.steerDelivery.observe(message);
    consumedSteer?.[3].onPromptSubmitted?.();
    if (consumedSteer && !this.currentTurnInFlight) this.beginTurn(...consumedSteer);
    this.beginResumedTurnIfNeeded(message);

    if (message.type === "system" && message.subtype === "init") {
      // Bundled skills are reported both here and in the slash-command list;
      // this set is what splits them out as model-invoked (streaming) skills.
      this.captureSkillNames(message.skills);
    }

    if (message.type === "system" && message.subtype === "elicitation_complete") {
      for (const [requestId, pending] of this.pendingRequests) {
        if (
          pending.kind === "elicitation" &&
          pending.request.mode === "url" &&
          pending.request.serverName === message.mcp_server_name &&
          pending.request.elicitationId === message.elicitation_id
        ) {
          this.settleElicitation(requestId, { action: "accept" });
        }
      }
    }

    if (message.type === "system" && message.subtype === "session_state_changed") {
      const mapped = mapSessionState(message.state);
      // While a turn completion is deferred behind live background tasks, a
      // session-state idle must not settle the thread — the deferred update
      // owns the settling status (and preserves an error outcome). Non-settling
      // states (working, needs_approval) still pass through.
      if (mapped.status !== "idle" || (!this.hasPendingTurn() && this.currentStatus !== "error")) {
        this.emitUpdate(mapped);
      }
      // A running state while a drained completion sits in its grace window
      // means the model is waking to consume the task results — restart the
      // grace so the first assistant activity (beginResumedTurnIfNeeded) can
      // clear the stale completion instead of it flushing mid-resume.
      if (
        mapped.status === "working" &&
        this.deferredCompletion.hasPending &&
        this.deferredFlushTimer !== undefined
      ) {
        this.clearDeferredFlushTimer();
        this.scheduleDeferredFlush();
      }
    }

    if (message.type === "assistant" && !readParentToolUseId(message)) {
      // Only main-thread assistant uuids are valid resume anchors; a sub-agent
      // uuid (parent_tool_use_id set) must never become a rollback resume point.
      this.currentTurnAssistantUuid = message.uuid;
      this.contextSteer?.observeAssistantMessage(message);
    }

    let wasInterrupted = false;
    let failed = false;
    let interruptedSpecificSteer = false;
    let resultState: TurnState | undefined;
    if (message.type === "result") {
      wasInterrupted =
        this.interruptInFlight || (message.subtype !== "success" && isInterruptedResult(message));
      if (this.steerError) resultState = "failed";
      else if (wasInterrupted) resultState = "interrupted";
      const remaining = nonDiagnosticErrors(message);
      // claude.exe surfaces upstream API failures (e.g. 401 auth, 429 rate
      // limit) as subtype "success" with `is_error: true` / `api_error_status`
      // set — the failure text lives in `result`, not `errors[]`.
      const apiErrored = isApiErrorResult(message);
      // An interrupt always wins. A steered/aborted turn comes back as
      // `error_during_execution` with `is_error: true` and only
      // `[ede_diagnostic]` lines — that would otherwise trip both the API-error
      // and non-success checks below and surface a spurious "Claude turn
      // failed." every time the user steers. Genuine API failures (401/429)
      // arrive with `wasInterrupted` false, so they still surface. The
      // diagnostic-only case is itself treated as an interrupt via
      // `isInterruptedResult`, covering external (in-CLI) Esc interrupts where
      // `interruptInFlight` is false.
      failed =
        this.steerError !== undefined ||
        (!wasInterrupted &&
          (apiErrored || (message.subtype !== "success" && remaining.length > 0)));
      if (!failed) {
        if (!wasInterrupted) this.acknowledgePendingPromptAdmission(message);
        const resultUuids = new Set([
          ...(message.user_message_uuids ?? []),
          ...(message.user_message_uuid ? [message.user_message_uuid] : []),
        ]);
        const admissionUuid = this.pendingPromptAdmission?.uuid;
        if (
          admissionUuid &&
          (resultUuids.size === 0 || (wasInterrupted && resultUuids.has(admissionUuid)))
        )
          this.rejectPendingPromptAdmission();
        const settled = this.steerDelivery.settleResult(message, wasInterrupted);
        for (const steer of settled.admitted) steer[3].onPromptSubmitted?.();
        for (const steer of settled.rejected)
          steer[3].onPromptRejected?.(new Error("Claude ended before the steer was accepted."));
        interruptedSpecificSteer =
          wasInterrupted && !this.interruptInFlight && settled.rejected.length > 0;
      }
      if (
        !failed &&
        !this.interruptInFlight &&
        (this.steerDelivery.hasPending ||
          (interruptedSpecificSteer && this.pendingPromptAdmission !== undefined))
      ) {
        // `now` can end the old generation before the replacement is echoed,
        // or echo it before the old result arrives. Neither ends the user's
        // logical turn: preserve live tools, goals, and submission ownership.
        this.emitRuntimeEvents(closeClaudeGenerationItems(this.mapperState));
        void this.refreshContextUsage();
        return;
      }
    }
    const backgroundTaskDetailsChanged = this.backgroundTaskControls.observe(message);
    const events = mapClaudeSdkMessage(
      message,
      this.mapperState,
      resultState ? { resultState } : undefined,
    );
    if (
      backgroundTaskDetailsChanged &&
      !events.some((event) => event.type === "background_tasks.changed")
    ) {
      const tasks = this.mapperState.reportedBackgroundTasks ?? [];
      if (tasks.length > 0)
        events.push({
          type: "background_tasks.changed",
          threadId: this.input.threadId,
          tasks: [...tasks],
        });
    }
    this.emitRuntimeEvents(events);
    if (message.type === "result") {
      void this.refreshContextUsage();
      this.interruptInFlight = false;
      const errorMessage = failed
        ? (this.steerError ?? extractResultErrorMessage(message) ?? "Claude turn failed.")
        : undefined;
      if (this.currentTurnInFlight && !failed && !wasInterrupted) {
        this.completedTurns.push({ resumeSessionAt: this.currentTurnAssistantUuid });
      }
      this.currentTurnAssistantUuid = undefined;
      this.currentTurnInFlight = false;
      // A later batch belongs to another turn: the caller falls back instead.
      this.contextSteer?.cancel("The Claude turn ended before the context reached it.");
      const goalSteerInterrupt = this.goalSteerInterruptInFlight;
      this.goalSteerInterruptInFlight = false;
      // Stop the 15s goal-tracking poller on every turn end — including
      // interrupts and steers — so it does not keep firing context-usage
      // round-trips while the thread sits idle. The goal itself is NOT cleared
      // here: completion is driven by the SDK's `active_goal` Stop-hook
      // verdict (see applyActiveGoalMessage; clean turn end is only a
      // fallback for CLIs that never emit it), and the next turn restarts
      // tracking via startGoalTracking().
      this.stopGoalTracking();
      const completion: StructuredSessionUpdate = {
        status: failed ? "error" : "idle",
        attention: failed ? "error" : "none",
        ...(errorMessage ? { errorMessage } : {}),
        ...(this.sessionId ? { sessionRef: createKnownSessionRef(this.sessionId) } : {}),
      };
      if (failed || wasInterrupted) {
        const hadPendingDelivery = this.steerDelivery.hasPending;
        this.discardPendingInputs(
          failed
            ? "Claude failed before the steer was accepted."
            : "Claude interrupted the steer before admission.",
          failed
            ? {}
            : { retain: goalSteerInterrupt || interruptedSpecificSteer ? "buffered" : "goals" },
        );
        this.advanceSubmission();
        if (failed && hadPendingDelivery && this.queryRuntime && this.steerDelivery.supported) {
          void interruptClaudeQuery(this.queryRuntime, true).catch(() => {});
        }
      }
      if (this.startPendingSteer()) return;
      // A registered sub-agent edge whose task is missing from a known level is
      // the only trace left of a run that ended unreported. Hold the clean
      // completion for the resume grace and settle it in the flush callback;
      // the flush itself sees no awaited work and arms that grace. Edge maps
      // never hold the thread indefinitely while a level exists.
      const hasRegisteredSubAgentEdges = (this.mapperState.activeSubAgentTaskToTool?.size ?? 0) > 0;
      if (
        !failed &&
        !wasInterrupted &&
        (hasAwaitedBackgroundWork(this.mapperState) || hasRegisteredSubAgentEdges)
      ) {
        this.deferredCompletion.defer(completion);
      } else {
        this.emitUpdate(completion);
      }
    }
    this.flushDeferredCompletionIfDrained();
  }

  /**
   * Whether the CLI still owns live work, for process reuse, rollback and goal
   * tracking. The authoritative `background_tasks_changed` level wins once it
   * exists (plain backgrounded Bash, watchers and sub-agent runs alike);
   * older CLIs without it fall back to the task_started/task_notification edge
   * registry. Independent commands may outlive a completed response.
   */
  private hasLiveBackgroundWork(): boolean {
    return hasLiveBackgroundWork(this.mapperState);
  }

  /**
   * Release a deferred turn-completion status once the live background-task
   * registry has drained. Called after every SDK message so the authoritative
   * `task_notification` that closes the last subagent task flips the thread to
   * its held idle/error state.
   *
   * The release is not immediate: the SDK typically wakes the model right
   * after that notification to consume the task's results. Settling idle in
   * that gap resets the renderer's "Working for" timer to zero and fires a
   * premature done-notification, only for the thread to flip back to working
   * a moment later. A short grace window lets the resume win: assistant
   * activity clears the held completion (beginResumedTurnIfNeeded) and the
   * thread stays continuously live. If nothing resumes, the held status
   * flushes when the grace expires.
   */
  private flushDeferredCompletionIfDrained(): void {
    if (hasAwaitedBackgroundWork(this.mapperState)) return;
    // A goal held open across a clean turn end also drains here, so the
    // pending goal alone is enough to arm the flush, or the dock would sit
    // active until the session ends.
    if (this.steerDelivery.hasPending) return;
    if (
      !this.deferredCompletion.hasPending &&
      (!this.mapperState.pendingGoalCompletionOnTaskDrain || this.hasLiveBackgroundWork())
    ) {
      return;
    }
    this.scheduleDeferredFlush();
  }

  private scheduleDeferredFlush(): void {
    if (this.deferredFlushTimer !== undefined) return;
    this.deferredFlushTimer = setTimeout(() => {
      this.deferredFlushTimer = undefined;
      if (
        this.disposed ||
        hasAwaitedBackgroundWork(this.mapperState) ||
        this.steerDelivery.hasPending
      )
        return;
      // Only a completion that is actually still held may settle a missing
      // report; and only once the CLI has emitted a level. A rerun that opens a
      // new turn clears the held completion, and a resume/notification that
      // arrives inside this grace replaces the provisional error before it is
      // ever emitted.
      if (
        this.deferredCompletion.hasPending &&
        this.mapperState.liveBackgroundTaskIds !== undefined &&
        !this.currentTurnInFlight
      ) {
        const settlementEvents = settleMissingSubAgentTaskReports(this.mapperState);
        if (settlementEvents.length > 0) {
          this.emitRuntimeEvents(settlementEvents);
          // No awaited subagent is live at this point, so any child rows still
          // tracked belong to the settled runs and can never receive a result.
          this.emitRuntimeEvents(closeClaudeOpenItems(this.mapperState, { abandonChildren: true }));
        }
      }
      this.emitRuntimeEvents(completeActiveGoalOnTaskDrainEvents(this.mapperState));
      const update = this.deferredCompletion.take();
      if (update) this.emitUpdate(update);
    }, DEFERRED_FLUSH_RESUME_GRACE_MS);
  }

  private clearDeferredFlushTimer(): void {
    if (this.deferredFlushTimer !== undefined) {
      clearTimeout(this.deferredFlushTimer);
      this.deferredFlushTimer = undefined;
    }
  }

  /** The level set is per process; an ended stream must not leave restarts blocked. */
  private releaseEndedProcessTasks(): void {
    this.backgroundTaskControls.reset();
    this.mapperState.activeSubAgentTaskToTool?.clear();
    this.mapperState.activeSubAgentToolToTask?.clear();
    this.emitRuntimeEvents(clearBackgroundTasks(this.mapperState));
  }

  /**
   * Emit any held turn-completion status unconditionally — used when the stream
   * ends, errors, or the session is disposed while background tasks were still
   * live, so the thread never stays stuck `working`.
   */
  private flushDeferredCompletion(): void {
    this.clearDeferredFlushTimer();
    this.emitRuntimeEvents(completeActiveGoalOnTaskDrainEvents(this.mapperState));
    const update = this.deferredCompletion.take();
    if (update) this.emitUpdate(update);
  }

  private shouldAdoptSessionId(message: SDKMessage): boolean {
    if (this.openedResumeSessionId) {
      return false;
    }
    if (message.type !== "system") {
      return true;
    }
    return (
      message.subtype !== "hook_started" &&
      message.subtype !== "hook_progress" &&
      message.subtype !== "hook_response"
    );
  }

  private async refreshContextUsage(): Promise<void> {
    try {
      const runtime = this.queryRuntime;
      if (!runtime) return;
      // This refresh runs after every result and on the goal tick. `summary`
      // answers from the last response's usage instead of issuing a
      // token-count API call per category; CLIs that predate it ignore it.
      const usage = await runtime.getContextUsage({ detail: "summary" });
      if (this.disposed || runtime !== this.queryRuntime) return;
      const event = mapClaudeContextUsageResponse(this.input.threadId, usage);
      if (event) this.emitRuntimeEvents([event]);
      // Goal token spend accumulates from per-call assistant-message usage
      // (see accumulateActiveGoalAssistantSpend); the `apiUsage` snapshot on
      // this response is the LAST call's usage, not spend, so it must not feed
      // the goal total. The tick just rolls the dock's elapsed time forward.
      if (this.mapperState.activeGoalItemId) {
        const tick = emitActiveGoalTick(this.mapperState);
        if (tick) this.emitRuntimeEvents([tick]);
      }
    } catch {
      // Older transports can reject this control call. In that case, keep the
      // existing context snapshot; assistant messages still update goal spend.
    }
  }

  private emitRuntimeEvents(events: RuntimeEvent[]): void {
    if (events.length === 0) return;
    events = events.map((event) => {
      if (event.type !== "background_tasks.changed") return event;
      const tasks = this.backgroundTaskControls.decorate(event.tasks);
      this.backgroundTaskControls.reconcile(tasks);
      return { ...event, tasks };
    });
    if (!this.listener?.onRuntimeEvent) {
      this.bufferedRuntimeEvents.push(...events);
      return;
    }
    for (const event of events) this.listener.onRuntimeEvent(event);
  }

  private reportError(message: string): void {
    if (this.listener) {
      this.listener.onError(message);
      return;
    }
    // Surface in supervisor stderr so silent listener-not-yet-attached
    // failures still leave a trail; the message is also queued for replay
    // when `setListener` runs.
    console.error(`[claude-sdk-session] ${this.input.threadId} pre-listener error: ${message}`);
    this.pendingError = message;
  }
}

/**
 * Whether an SDK message represents the model starting to produce fresh
 * assistant output. A streamed message opens with a `message_start` stream
 * event; non-streaming transports deliver a whole `assistant` message instead.
 * Sub-agent output also arrives as assistant messages / stream events, but it
 * carries a `parent_tool_use_id` and keeps arriving AFTER the main turn's
 * `result` — it must never open a resumed turn (that would flip the thread back
 * to working on background subagent chatter). Exclude anything parent-attributed
 * here. Used to detect a wakeup/background resume that bypassed `startTurn`.
 */
function isResumedAssistantActivity(message: SDKMessage): boolean {
  if (readParentToolUseId(message)) return false;
  if (message.type === "assistant") return true;
  if (message.type === "stream_event") {
    return message.event.type === "message_start";
  }
  return false;
}

function isInterruptedResult(message: Extract<SDKMessage, { type: "result" }>): boolean {
  const filtered = nonDiagnosticErrors(message);
  // claude.exe emits an `error_during_execution` result whose only error is
  // an `[ede_diagnostic]` line when a turn was interrupted before producing
  // assistant content. Treat that as an interrupt — the SDK itself filters
  // those lines out as informational.
  if (filtered.length === 0) return true;
  const joined = filtered.join(" ").toLowerCase();
  return joined.includes("abort") || joined.includes("interrupt");
}

function mapSessionState(messageState: string): {
  status: ThreadStatus;
  attention: ThreadAttention;
} {
  switch (messageState) {
    case "running":
      return { status: "working", attention: "working" };
    case "requires_action":
      return { status: "needs_approval", attention: "needs_approval" };
    case "idle":
    default:
      return { status: "idle", attention: "none" };
  }
}
