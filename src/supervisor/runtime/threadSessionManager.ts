import { randomUUID } from "node:crypto";
import { isThreadReadUnavailableRefusal } from "@/shared/threadLaunchRefusal";
import { normalizeAgentRuntimeStart } from "../agents/registry";
import {
  WORKSPACE_TERMINAL_READ_LIMIT,
  type ControlWorkspaceTerminalPayload,
  type ControlWorkspaceTerminalResult,
} from "@/shared/contracts/workspaceTerminal";
import { matchesWorkspaceTerminal } from "@/shared/workspaceTerminalScope";
import type {
  ControlThreadExecutionPayload,
  ThreadExecutionReservationPayload,
  ControlledThreadRequestPayload,
} from "@/shared/contracts/threadExecution";
import { ThreadExecutionControl } from "./threadExecutionControl";
import { LiveThreadRequests, type RequestHandle } from "./threadSession/liveThreadRequests";
import type { AppThreadRequestsPayload } from "@/shared/contracts/appThreadRequests";
import { toError } from "@/shared/errorMessage";
import { msg } from "@/shared/messages";
import { ThreadSessionAbsenceRefusalError } from "@/shared/threadSessionRefusal";
import { retainThreadToolOverrides } from "@/shared/contracts/config";
import type {
  ListThreadSessionActionsPayload,
  InvokeThreadSessionActionPayload,
} from "@/shared/contracts/sessionActions";
import { listSessionActions, invokeSessionAction } from "./threadSession/sessionActions";
import type {
  ConnectThreadVoicePayload,
  ConnectThreadVoiceResult,
  DisconnectThreadVoicePayload,
} from "@/shared/contracts/liveVoice";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { spawnExecdPty } from "../pty/execdPtySpawn";
import {
  managedPtyCustody,
  type ControlledPtyExecution,
  type IPty,
  type TerminalPtyFactory,
} from "../pty/managedPty";
import type { ExecdRecoverySession } from "@/shared/execdControl";
import type { McpThreadIdentity } from "@/shared/browserMcpThread";
import type {
  ResolveMcpSessionIdentityPayload,
  ResolveMcpSessionIdentityResult,
  SubAgentSubscribePayload,
  SubAgentSubscribeResult,
  SupervisorEvent,
} from "@/shared/ipc";
import {
  type ClearPendingSteerPayload,
  type ControlThreadGoalPayload,
  type AgentEventEnvelope,
  type AgentKind,
  type BackgroundTask,
  type CloseThreadConfirmedResult,
  type CloseThreadPayload,
  type CreateRevertAnchorPayload,
  type PromptSegment,
  type ProjectLocation,
  type ProviderRevertAnchor,
  type ResizeTerminalPayload,
  type ReloadAgentMcpServersPayload,
  type ResolveThreadServerRequestPayload,
  type RestoreToRevertAnchorPayload,
  type RollbackThreadConversationPayload,
  type SendThreadInputPayload,
  type SetPendingSteerPayload,
  type StageThreadInputPayload,
  type StartShellPayload,
  type StartThreadResult,
  type TerminalSize,
  type TerminalShellSnapshot,
  type TerminalSnapshot,
  type ThreadConfig,
  type ThreadRuntimeSnapshot,
  type WriteTerminalPayload,
  type RuntimeEvent,
  type McpLaunchSnapshot,
  type ResolvedMcpServer,
  appendTerminalGenerationBoundary,
  resolveLaunchPluginOverrides,
} from "@/shared/contracts";
import { effectiveAgentSettings } from "@/shared/machineSettings";
import { agentEnvForLocation, localMachineKey } from "@/shared/machines";
import { applyHomeScopePermissions } from "@/shared/agents/unrestrictedPermissions";
import { knownTerminalColumns } from "@/shared/terminalColumnHistory";
import { TranscriptBuffer } from "@/shared/transcriptBuffer";
import {
  createKnownSessionRef,
  adapterForLaunch,
  defaultFormatPromptSegments,
  getRefreshedWindowsPath,
  isCompletedWithoutTurn,
  primeProjectShellEnv,
  resolveLaunchSpec,
  type StartTurnOptions,
  type StructuredTurnResult,
} from "../agents/base";
import { BufferedLogWriter } from "./bufferedLogWriter";
import { countOtherWorkingSessions, CrewLeadEditMonitor } from "./crewLeadEditMonitor";
import {
  acquireOrHandoff,
  HostResourceAdmissionOwner,
  UNLIMITED_HOST_RESOURCE_ADMISSION_POLICY,
  type HostResourceAdmission,
} from "./hostResourceAdmission";
import { canonicalThreadIdsOf } from "../supervisorIpcMessagePolicy";
import type { QueuedStructuredTurn, SessionRuntime, ShellSessionRuntime } from "./sessionTypes";
import { effectiveProjectLocation } from "./sessionTypes";
import {
  type StartThreadRuntimeInput,
  assertWorkspaceLaunchSupported,
  assertWorkspaceLiveConfig,
  assertWorkspaceScopeUnchanged,
  snapshotWorkspaceStart,
  snapshotWorkspaceScope,
} from "./workspaceScope";
import {
  EXECUTOR_TRANSCRIPT_TAIL_MAX_CHARS,
  ThreadOutputPipeline,
  resolveThreadStatusSource,
} from "./threadOutputPipeline";
import { rewriteSegmentsForWorkspace, rewriteSegmentsForWsl } from "./threadAttachments";

import {
  isInterruptibleBusyStatus,
  isUserInterruptKeystroke,
  USER_INTERRUPT_RECOVERY_GRACE_MS,
} from "./threadSession/userInterrupt";
import { writeSubmittedPrompt } from "./threadSession/promptWrite";
import { resolveTerminalColorEnvAsync } from "./threadSession/terminalEnv";
import {
  fenceSessionForRetirement,
  requireSessionPty,
  stopSessionRefWatcher,
} from "./threadSession/helpers";
import { resolveThreadMentionSegments } from "./threadMentionResolver";
import { formatTurnClientContext } from "./turnClientContext";
import { RuntimeEventRouter } from "./threadSession/runtimeEventRouter";
import {
  isEligiblePreRuntimeLaunchFailure,
  publishUnpublishedStartFailure,
  wrapConfirmedIpcThreadLaunchFailure,
  type StartThreadAttemptOutcome,
} from "./threadSession/unpublishedStartFailure";
import type { RuntimeEventBufferOverflow } from "./threadSession/runtimeEventBuffer";
import { SessionRuntimeLifecycle } from "./threadSession/sessionRuntimeLifecycle";
import type { ThreadSessionManagerOptions } from "./threadSession/managerOptions";
import { PtyLifecycle } from "./threadSession/ptyLifecycle";
import { describeSpawnFailure, sanitizedProcessEnv } from "./threadSession/spawnDiagnostics";
import { CliHookSessionCoordinator } from "./threadSession/cliHookPlugin";
import { InvalidSessionRecoveryCoordinator } from "./threadSession/invalidSessionRecovery";
import { StructuredInterruptWatchdog } from "./threadSession/structuredInterruptWatchdog";
import { SteerCoordinator, type SteerSubmissionOptions } from "./threadSession/steerCoordinator";
import { FollowUpQueueCoordinator } from "./threadSession/followUpQueueCoordinator";
import { buildShellCommand } from "./threadSession/shellCommand";
import {
  SpawnPipeline,
  workspaceLaunchConfig,
  type SpawnThreadInput,
} from "./threadSession/spawnPipeline";
import { StructuredTurnQueue } from "./threadSession/structuredTurnQueue";
import { grantCrossHostPrompt } from "./threadSession/crossHostPromptGrant";
import { StructuredFailureReporter } from "./threadSession/structuredFailureReporter";
import {
  SessionRetirement,
  STRUCTURED_DISPOSAL_SETTLE_MS,
} from "./threadSession/sessionRetirement";
import { assertAdapterSupportsPresentation } from "./threadSession/presentationSupport";
import { readSupervisorSharedSettings } from "./supervisorSharedSettings";
import {
  buildRetainedShellSnapshot,
  isRetainedShellExpired,
  putRetainedShellSnapshot,
  snapshotFromLiveShell,
  type RetainedShellSnapshot,
} from "./retainedShellSnapshots";

import {
  isTerminalPtySession,
  requireThreadMentionTools,
} from "./threadSession/shellManagerHelpers";

export { isUserInterruptKeystroke, USER_INTERRUPT_RECOVERY_GRACE_MS, writeSubmittedPrompt };
export type { ThreadSessionManagerOptions };

const RECENTLY_REMOVED_THREAD_LIMIT = 256;

export class ThreadSessionManager {
  readonly sessions = new Map<string, SessionRuntime>();
  private readonly sessionRuntimeLifecycle: SessionRuntimeLifecycle;

  attachRecoveredExecution(
    input: ExecdRecoverySession,
    pty: IPty,
    execution: ControlledPtyExecution,
    streamGenerationId: string,
  ): void {
    const registeredAdapter = this.options.adapters.get(input.agentKind);
    const custody = managedPtyCustody(pty);
    if (
      !registeredAdapter ||
      !custody ||
      (input.projectLocation.kind !== "windows" && input.projectLocation.kind !== "wsl") ||
      input.threadId !== execution.scopeKey ||
      input.outputLength < input.scrollback.length
    )
      throw new Error("Recovered terminal session does not match persisted thread metadata.");
    const current = this.sessions.get(input.threadId);
    if (current) {
      if (
        !current.pty ||
        !managedPtyCustody(current.pty) ||
        current.ignoreExit ||
        current.ptyExited
      )
        throw new Error("Recovered terminal session does not match the live runtime.");
      this.executionControl.reattach(execution, custody);
      current.pty = pty;
      current.instanceId = streamGenerationId;
      current.generationBoundaries = appendTerminalGenerationBoundary(
        current.generationBoundaries ?? [],
        { fromCursor: current.outputLength, generation: streamGenerationId },
      );
      current.terminalSize = { cols: pty.cols, rows: pty.rows };
      current.prevChunk = "";
      current.lastStrippedPtyChunk = "";
      delete current.ptyOscCarry;
      delete current.pendingLaunchPrompt;
      delete current.pendingTerminalPreInputs;
      delete current.pendingTerminalWriteInFlight;
      delete current.pendingTerminalPrompt;
      delete current.pendingTerminalSegments;
      this.sessionRuntimeLifecycle.reattachPty(current);
      this.outputPipeline.emitState(current);
      this.options.emit({
        type: "thread-stream-generation",
        threadId: input.threadId,
        generation: streamGenerationId,
        fromCursor: current.outputLength,
      });
      return;
    }
    const adapter = adapterForLaunch(registeredAdapter, {
      location: input.projectLocation,
      config: input.config,
      presentationMode: "terminal",
      ...(input.sessionRef ? { sessionRef: input.sessionRef } : {}),
    });
    const lease = acquireOrHandoff(this.hostResourceAdmission, undefined, {
      resourceClass: "agent-session",
      key: input.threadId,
    });
    try {
      this.executionControl.adopt(execution, custody);
      // Executor-owned custody already retains the full stream durably in Rust,
      // so a recovered/adopted session keeps the same short Node tail budget as
      // a fresh executor spawn instead of a second 200 KB copy.
      const transcript = new TranscriptBuffer(EXECUTOR_TRANSCRIPT_TAIL_MAX_CHARS);
      transcript.append(input.scrollback);
      const session: SessionRuntime = {
        instanceId: streamGenerationId,
        threadId: input.threadId,
        agentKind: input.agentKind,
        adapter,
        pty,
        resourceLease: lease,
        projectLocation: input.projectLocation,
        config: input.config,
        mcpLaunchSnapshot: { mcpServers: [], disabledBuiltInMcpServerIds: [] },
        ...(input.sessionRef ? { sessionRef: input.sessionRef } : {}),
        status: input.status,
        attention: input.attention,
        canResumeWithConfig: input.canResumeWithConfig,
        terminalSize: { cols: pty.cols, rows: pty.rows },
        launchPrompt: "",
        outputLength: input.outputLength,
        outputTranscript: transcript,
        generationBoundaries: appendTerminalGenerationBoundary(input.generationBoundaries ?? [], {
          fromCursor: input.outputLength,
          generation: streamGenerationId,
        }),
        presentationMode: "terminal",
        prevChunk: "",
        lastStrippedPtyChunk: "",
      };
      this.sessionRuntimeLifecycle.attach(session);
      lease.activate();
      this.options.emit({
        type: "thread-stream-generation",
        threadId: input.threadId,
        generation: streamGenerationId,
        fromCursor: session.outputLength,
      });
    } catch (error) {
      lease.cancel();
      throw error;
    }
  }
  readonly shellSessions = new Map<string, ShellSessionRuntime>();
  /**
   * The one host execution-slot owner for this supervisor. Every counted
   * launch funnel (threads, shells, subagents, generation helpers) acquires
   * through this instance; capacity decisions never read map sizes.
   */
  readonly hostResourceAdmission: HostResourceAdmission;
  /** Reverse index: agent-native session id → SessionRuntime, for CLI hook routing fallback. */
  readonly sessionsBySessionId = new Map<string, SessionRuntime>();
  /**
   * Naturally-exited dev shells keep a bounded in-memory snapshot so remote
   * cursor-sync clients can still hydrate after the PTY goes away. Shells are
   * not written to SQLite scrollback; agent threads use the DB fallback path.
   */
  private readonly exitedShellSnapshots = new Map<string, RetainedShellSnapshot>();
  private readonly startLocks = new Map<string, Promise<void>>();
  private readonly directInputAdmissions = new Map<string, Promise<void>>();
  private readonly inputStopGenerations = new Map<string, { generation: number; active: number }>();
  private readonly workspaceStarts = new Map<string, StartThreadRuntimeInput>();
  private readonly pendingStartInterrupts = new Set<string>();
  private readonly pendingStartAborts = new Set<string>();
  private readonly pendingLaunchConfigs = new Map<string, ThreadConfig>();
  /**
   * Custody for sessions/shells whose retirement was not confirmed after they
   * left the live maps (close, replacement failure). Entries are bounded by
   * the admission owner — one per unreleased reservation — and pruned as soon
   * as the lease is released or a retry confirms cleanup.
   */
  private readonly retiringSessions = new Map<string, SessionRuntime>();
  private readonly retiringShells = new Map<string, ShellSessionRuntime>();
  private readonly ptyLifecycle = new PtyLifecycle();
  private readonly sessionRetirement: SessionRetirement;
  private readonly logWriter = new BufferedLogWriter();
  private readonly outputPipeline: ThreadOutputPipeline;
  private readonly runtimeEventRouter: RuntimeEventRouter;
  private readonly liveRequests = new LiveThreadRequests();
  private readonly forwardedRequestHandles = new WeakMap<SessionRuntime, RequestHandle>();
  private readonly steerCoordinator: SteerCoordinator;
  private readonly structuredInterruptWatchdog: StructuredInterruptWatchdog;
  private readonly cliHookPlugin: CliHookSessionCoordinator;
  private readonly spawnPipeline: SpawnPipeline;
  private readonly invalidSessionRecovery: InvalidSessionRecoveryCoordinator;
  private readonly structuredTurnQueue: StructuredTurnQueue;
  private readonly followUpQueue: FollowUpQueueCoordinator;
  private readonly structuredFailureReporter = new StructuredFailureReporter();
  private readonly recentlyRemovedThreadIds = new Set<string>();
  /**
   * Sessions already stopped because their bounded canonical-event buffer hit
   * its cap while host persistence was backpressured. Prevents a stop loop.
   */
  private readonly canonicalOverflowStopped = new Set<string>();
  private disposed = false;
  private readonly executionControl = new ThreadExecutionControl({
    assertAvailable: (threadId) => {
      if (this.disposed) throw new Error("ThreadSessionManager is disposed.");
      if (
        this.sessions.has(threadId) ||
        this.shellSessions.has(threadId) ||
        this.startLocks.has(threadId) ||
        this.retiringSessions.has(threadId) ||
        this.retiringShells.has(threadId) ||
        this.sessionRetirement.hasAbandoned("agent-session", threadId) ||
        this.sessionRetirement.hasAbandoned("terminal-shell", threadId) ||
        this.followUpQueue.getThreadFollowUpQueue(threadId) ||
        this.followUpQueue.hasPendingInput(threadId)
      )
        throw new Error(
          "This thread already has runtime work or retained retirement custody. Stop it and confirm retirement before preparing a controlled execution.",
        );
    },
    start: (payload) => this.startThreadRuntime(payload, true),
    close: (threadId) => this.closeThreadConfirmed({ threadId }),
    respond: (payload) => this.resolveOwnedThreadServerRequest(payload),
  });

  controlThreadExecution(
    payload: ControlThreadExecutionPayload,
    workspaceScope?: StartThreadRuntimeInput["workspaceScope"],
  ) {
    return this.executionControl.control(payload, workspaceScope);
  }

  reserveThreadExecution(payload: ThreadExecutionReservationPayload) {
    return this.executionControl.reserve(payload);
  }

  controlledThreadRequest(payload: ControlledThreadRequestPayload) {
    return this.executionControl.request(payload);
  }

  constructor(private readonly options: ThreadSessionManagerOptions) {
    this.hostResourceAdmission =
      options.admission ??
      new HostResourceAdmissionOwner(() => UNLIMITED_HOST_RESOURCE_ADMISSION_POLICY);
    // The production settle pause lives here so every teardown funnel
    // (close, restart, recovery, shutdown) shares one retirement path.
    this.sessionRetirement = new SessionRetirement(
      this.ptyLifecycle,
      () => sleep(STRUCTURED_DISPOSAL_SETTLE_MS),
      options.structuredDisposalTimeoutMs,
      // A lease released by retirement itself cannot be protected by a
      // retained generation, so its custody entry is pruned on the same
      // observation that freed capacity.
      (lease) => {
        if (lease.resourceClass === "agent-session") {
          this.retiringSessions.delete(lease.key);
        } else if (lease.resourceClass === "terminal-shell") {
          this.retiringShells.delete(lease.key);
        }
      },
    );
    this.runtimeEventRouter = new RuntimeEventRouter(options.emit, {
      onRequestEvent: (threadId, event) => this.executionControl.observe(event, threadId),
      onOverflow: (info) => this.handleCanonicalBufferOverflow(info),
      ...(options.canonicalCapacity ? { canonicalCapacity: options.canonicalCapacity } : {}),
    });
    const crossHostGrantCallbacks = {
      ...(options.grantCrossHostThreadReads
        ? { grantCrossHostThreadReads: options.grantCrossHostThreadReads }
        : {}),
      ...(options.activateCrossHostThreadReads
        ? { activateCrossHostThreadReads: options.activateCrossHostThreadReads }
        : {}),
      ...(options.revokeCrossHostThreadReads
        ? { revokeCrossHostThreadReads: options.revokeCrossHostThreadReads }
        : {}),
    };
    this.outputPipeline = new ThreadOutputPipeline({
      emit: options.emit,
      ...crossHostGrantCallbacks,
      isCurrentSession: (session) => this.isCurrentSession(session),
      isDev: options.isDev,
      logWriter: this.logWriter,
      resolveLogPath: (threadId) => this.resolveLogPath(threadId),
      resolveHintLogPath: (threadId) => this.resolveHintLogPath(threadId),
      readDisableCliHookPlugin: this.options.readDisableCliHookPlugin,
      onRecoverInvalidSessionRef: (session) => this.recoverInvalidSessionRef(session),
      onStartQueuedLaunchPrompt: (session) =>
        this.structuredTurnQueue.startQueuedLaunchPrompt(session),
      onStartSessionRefDiscovery: (session) => this.pollSessionRefDiscovery(session),
    });
    // Construct the watchdog first: it drains the pending-steer slot via the
    // free `clearPendingSteerSlot` (no back-reference to SteerCoordinator), so
    // SteerCoordinator can then take the concrete watchdog instance without a
    // mutual lazy dependency or construction-order fragility.
    this.structuredInterruptWatchdog = new StructuredInterruptWatchdog({
      sessions: this.sessions,
      isDisposed: () => this.disposed,
      completeForcedInterrupt: (session) => this.completeForcedStructuredInterrupt(session),
      disposeForceStoppedSession: (session, handle) => {
        // One shared cleanup path (not a bespoke fire-and-forget): the handle
        // and its single disposal operation stay retained on the session until
        // the disposal actually settles, so a later close/restart joins it
        // instead of reading the cleared handle as "retired".
        this.sessionRetirement.startForceStoppedDisposal(session, handle);
      },
      reportForcedStopWarning: (session, message) => {
        if (this.disposed) return;
        // The thread already settled idle; surface the unconfirmed provider
        // work on the error channel without pretending process cleanup failed.
        this.enqueueRuntimeEvent(session.threadId, {
          type: "error",
          threadId: session.threadId,
          message,
        });
        this.runtimeEventRouter.flushThread(session.threadId);
      },
    });
    this.structuredTurnQueue = new StructuredTurnQueue({
      emit: options.emit,
      ...crossHostGrantCallbacks,
      emitTurnContinuation: (threadId, events) => {
        for (const event of events) this.enqueueRuntimeEvent(threadId, event);
        this.runtimeEventRouter.flushThread(threadId);
      },
      sessions: this.sessions,
      outputPipeline: this.outputPipeline,
      beginFailureEpisode: (session) => this.structuredFailureReporter.beginEpisode(session),
      failStructuredSession: (session, error) => this.failStructuredSession(session, error),
    });
    this.followUpQueue = new FollowUpQueueCoordinator({
      emit: options.emit,
      sessions: this.sessions,
      waitForPendingStart: (threadId) => this.waitForPendingStart(threadId),
      isCurrentSession: (session) => this.isCurrentSession(session),
      prepareTurn: (session, payload) => this.prepareQueuedFollowUp(session, payload),
      startStructuredTurn: (session, turn) => this.startQueuedStructuredTurn(session, turn),
      restartStructuredTurn: (session, turn) => this.restartThreadSettlingFailure(session, turn),
      requiresConfigRestart: (session, config) => this.requiresConfigRestart(session, config),
      steer: (payload, steerOptions) => this.setPendingSteer(payload, steerOptions),
    });
    this.steerCoordinator = new SteerCoordinator({
      emit: options.emit,
      ...crossHostGrantCallbacks,
      sessions: this.sessions,
      interruptStructuredTurn: (session) =>
        this.structuredInterruptWatchdog.interruptStructuredTurn(session),
      startStructuredTurn: (session, turn) => {
        return this.startDirectStructuredTurn(session, turn);
      },
      restartStructuredTurn: (session, turn) => this.restartThreadSettlingFailure(session, turn),
      requiresConfigRestart: (session, config) => this.requiresConfigRestart(session, config),
      failStructuredSession: (session, error) => this.failStructuredSession(session, error),
      emitOptimisticUserMessage: (threadId, prompt, segments, requestedItemId, emitOptions) =>
        this.structuredTurnQueue.emitOptimisticUserMessage(
          threadId,
          prompt,
          segments,
          requestedItemId,
          emitOptions,
        ),
      resolveSkillTurnInjection: (session, segments) =>
        this.resolveSkillTurnInjection(session, segments),
      noteDirectSteerSubmitted: (session) => this.followUpQueue.noteDirectSteerSubmitted(session),
      noteDirectSteerCompletedWithoutTurn: (session) =>
        this.followUpQueue.onDirectTurnCompletedWithoutTurn(session),
    });
    this.cliHookPlugin = new CliHookSessionCoordinator({
      sessions: this.sessions,
      sessionsBySessionId: this.sessionsBySessionId,
      options: this.options,
      outputPipeline: this.outputPipeline,
      indexSessionRef: (session, prevId) => this.indexSessionRef(session, prevId),
    });
    const memberRunActivity = options.crossagentMcp?.memberRunActivity?.bind(options.crossagentMcp);
    const readDirtySetSnapshot = options.readDirtySetSnapshot?.bind(options);
    const crewLeadEdits = new CrewLeadEditMonitor({
      isCurrentSession: (session) => this.isCurrentSession(session),
      hasPendingUserInput: (threadId) =>
        this.followUpQueue.hasPendingInput(threadId) ||
        this.steerCoordinator.hasPendingSteerAdmission(threadId),
      otherWorkingSessions: (session) => countOtherWorkingSessions(this.sessions.values(), session),
      onReminder: (event) => {
        if (!process.env.PORACODE_CREW_DEBUG) return;
        console.error(`[crew-lead-reminder] ${JSON.stringify(event)}`);
      },
      ...(memberRunActivity ? { memberRunActivity } : {}),
      ...(readDirtySetSnapshot ? { readDirtySetSnapshot } : {}),
    });
    const sessionRuntimeLifecycle = new SessionRuntimeLifecycle({
      sessions: this.sessions,
      sessionsBySessionId: this.sessionsBySessionId,
      ptyLifecycle: this.ptyLifecycle,
      outputPipeline: this.outputPipeline,
      runtimeEventRouter: this.runtimeEventRouter,
      observeLiveRequest: (handle, event) => this.liveRequests.observe(handle, event),
      steerCoordinator: this.steerCoordinator,
      followUpQueue: this.followUpQueue,
      crewLeadEdits,
      structuredInterruptWatchdog: this.structuredInterruptWatchdog,
      emit: this.options.emit,
      isCurrentSession: (session) => this.isCurrentSession(session),
      failStructuredSession: (session, error) => this.failStructuredSession(session, error),
      indexSessionRef: (session, prevId) => this.indexSessionRef(session, prevId),
      pollSessionRefDiscovery: (session) => this.pollSessionRefDiscovery(session),
      // A newly published generation is genuinely new: the overflow stop that
      // retired a predecessor must not make this session unstoppable. A later
      // explicit relaunch that overflows again is stopped again.
      onSessionAttached: (threadId) => {
        this.canonicalOverflowStopped.delete(threadId);
      },
      // A released lease cannot be protected by a retired generation, so its
      // retained custody entry is dropped on the same observation that freed
      // capacity (the retention stays bounded by live reservations).
      retireAgentSession: (session) => this.sessionRetirement.retireAgentSession(session),
      onResourceLeaseRelease: (session) => {
        this.retiringSessions.delete(session.threadId);
      },
    });
    this.sessionRuntimeLifecycle = sessionRuntimeLifecycle;
    this.spawnPipeline = new SpawnPipeline({
      options: this.options,
      isExecutionControlled: (threadId) => this.executionControl.ownsThread(threadId),
      getControlledPtyExecution: (threadId) => this.executionControl.getPtyExecution(threadId),
      attachControlledPty: (threadId, custody) =>
        this.executionControl.attachPty(threadId, custody),
      markExecutorStartNotAttempted: (threadId) =>
        this.executionControl.markExecutorStartNotAttempted(threadId),
      markExecutorStartAttempted: (threadId) =>
        this.executionControl.markExecutorStartAttempted(threadId),
      sessions: this.sessions,
      pendingStartInterrupts: this.pendingStartInterrupts,
      pendingStartAborts: this.pendingStartAborts,
      pendingLaunchConfigs: this.pendingLaunchConfigs,
      ptyLifecycle: this.ptyLifecycle,
      admission: this.hostResourceAdmission,
      retirement: this.sessionRetirement,
      outputPipeline: this.outputPipeline,
      runtimeEventRouter: this.runtimeEventRouter,
      sessionRuntimeLifecycle,
      onStructuredTurnCompletedWithoutTurn: (session) => {
        this.followUpQueue.onDirectTurnCompletedWithoutTurn(session);
        this.followUpQueue.onStructuredUpdate(session, session.status);
      },
      cliHookPlugin: this.cliHookPlugin,
      closeThread: async (payload) => {
        await this.retireThreadRuntime(payload, { replacement: true });
      },
      failStructuredSession: (session, error) => this.failStructuredSession(session, error),
      isCurrentSession: (session) => this.isCurrentSession(session),
      resolveAgentSettings: (adapter, location) => this.resolveAgentSettings(adapter, location),
      emitOptimisticUserMessage: (threadId, prompt, segments, requestedItemId, emitOptions) =>
        this.structuredTurnQueue.emitOptimisticUserMessage(
          threadId,
          prompt,
          segments,
          requestedItemId,
          emitOptions,
        ),
      noteTurnModel: (threadId, model, noteOptions) =>
        this.structuredTurnQueue.noteTurnModel(threadId, model, noteOptions),
      emitProviderHandoff: (threadId, fromAgentKind, toAgentKind, requestedItemId) =>
        this.structuredTurnQueue.emitProviderHandoff(
          threadId,
          fromAgentKind,
          toAgentKind,
          requestedItemId,
        ),
    });
    this.invalidSessionRecovery = new InvalidSessionRecoveryCoordinator({
      spawnPipeline: this.spawnPipeline,
      cliHookPlugin: this.cliHookPlugin,
      outputPipeline: this.outputPipeline,
      ptyLifecycle: this.ptyLifecycle,
      admission: this.hostResourceAdmission,
      retirement: this.sessionRetirement,
      isCurrentSession: (session) => this.isCurrentSession(session),
      failStructuredSession: (session, error) => this.failStructuredSession(session, error),
      settleAfterStructuredDispose: () => sleep(STRUCTURED_DISPOSAL_SETTLE_MS),
      primeProjectShellEnv,
      resolveLaunchSpec,
    });
  }

  /**
   * Resolve a provider-native root or child session to its live Poracode
   * thread. Root ids use the reverse index; provider-owned child sessions can
   * opt into the fallback through `ownsProviderSession`.
   */
  getThreadIdByProviderSessionId(providerSessionId: string): string | undefined {
    const indexed = this.sessionsBySessionId.get(providerSessionId);
    if (indexed?.adapter.capabilities.crossagentMcpRouting === "provider-session") {
      return indexed.threadId;
    }

    for (const session of this.sessions.values()) {
      if (session.adapter.capabilities.crossagentMcpRouting !== "provider-session") continue;
      if (session.sessionRef?.providerSessionId === providerSessionId) {
        this.sessionsBySessionId.set(providerSessionId, session);
        return session.threadId;
      }
      if (session.structuredSession?.ownsProviderSession?.(providerSessionId)) {
        return session.threadId;
      }
    }
    return undefined;
  }

  async resolveMcpSessionIdentity(
    payload: ResolveMcpSessionIdentityPayload,
  ): Promise<ResolveMcpSessionIdentityResult> {
    const threadId = this.getThreadIdByProviderMcpMetadata(payload.metadata);
    const session = threadId ? this.sessions.get(threadId) : undefined;
    if (!session) return null;
    const presentationMode =
      session.presentationMode ?? session.adapter.capabilities.presentationMode;
    const effectiveConfig =
      presentationMode === "gui"
        ? this.spawnPipeline.resolveMcpLaunchConfig(
            workspaceLaunchConfig(
              session.projectLocation,
              session.config,
              session.adapter,
              session.mcpLaunchSnapshot.disabledBuiltInMcpServerIds,
              session.mcpLaunchSnapshot.pluginBuiltInMcpServerIds,
              effectiveProjectLocation(session),
            ),
            session.mcpLaunchSnapshot,
            session.adapter,
            session.threadId,
            session.projectLocation,
            presentationMode,
          )
        : (session.launchConfig ?? session.config);
    const disabledServers = session.mcpLaunchSnapshot.disabledBuiltInMcpServerIds;
    const disabledByServer = session.mcpLaunchSnapshot.disabledBuiltInMcpTools;
    let disabledTools: readonly string[] | undefined;
    if (payload.serverId === "browser") {
      if (disabledServers.includes("browser") || effectiveConfig.browserMcp !== true) {
        return null;
      }
      disabledTools = disabledByServer?.browser;
    } else if (payload.serverId === "chrome") {
      if (disabledServers.includes("chrome") || effectiveConfig.chromeMcp !== true) {
        return null;
      }
      disabledTools = disabledByServer?.chrome;
    } else if (payload.serverId === "computer-use") {
      if (disabledServers.includes("computer-use") || effectiveConfig.computerUse !== true) {
        return null;
      }
      disabledTools = disabledByServer?.["computer-use"];
    } else if (payload.serverId === "app-controls") {
      disabledTools = disabledByServer?.["app-controls"];
    }
    return {
      threadId: session.threadId,
      ...(session.mcpTitle ? { title: session.mcpTitle } : {}),
      ...(disabledTools && disabledTools.length > 0 ? { disabledTools: [...disabledTools] } : {}),
    };
  }

  /** Provider parsers cannot route calls to a different adapter's sessions. */
  getThreadIdByProviderMcpMetadata(
    metadata: Readonly<Record<string, unknown>>,
  ): string | undefined {
    let threadId: string | undefined;
    for (const session of this.sessions.values()) {
      if (session.adapter.capabilities.crossagentMcpRouting !== "provider-session") continue;
      const sessionId = session.adapter.readMcpSessionId?.(metadata);
      if (
        !sessionId ||
        (session.sessionRef?.providerSessionId !== sessionId &&
          !session.structuredSession?.ownsProviderSession?.(sessionId))
      ) {
        continue;
      }
      // Ambiguous metadata must never select a parent by iteration order.
      if (threadId !== undefined && threadId !== session.threadId) return undefined;
      threadId = session.threadId;
    }
    return threadId;
  }

  getThreadSnapshots(): ThreadRuntimeSnapshot[] {
    return [...this.sessions.values()].map((session) => ({
      threadId: session.threadId,
      agentKind: session.agentKind,
      status: session.status,
      attention: session.attention,
      config: session.config,
      ...(session.status === "error" && session.errorMessage
        ? { errorMessage: session.errorMessage }
        : {}),
      ...(session.launchConfig ? { launchConfig: session.launchConfig } : {}),
      threadMentionToolsAvailable: session.threadMentionToolsAvailable === true,
      crossHostThreadReadsAvailable: session.crossHostThreadReadsAvailable === true,
      ...(session.sessionRef ? { sessionRef: session.sessionRef } : {}),
      ...(session.slashCommands ? { slashCommands: session.slashCommands } : {}),
      // `null` (retired / not yet negotiated) must survive the pull; only
      // "never stated" stays absent so older clients keep their cached view.
      ...(session.sessionConfigOptions !== undefined
        ? { sessionConfigOptions: session.sessionConfigOptions }
        : {}),
      canResumeWithConfig: session.canResumeWithConfig,
      threadStatusSource: resolveThreadStatusSource(
        session,
        this.options.readDisableCliHookPlugin(),
      ),
    }));
  }

  getTerminalShellSnapshots(): TerminalShellSnapshot[] {
    return [...this.shellSessions.values()]
      .filter((session) => !session.startInHome)
      .map((session) => ({
        terminalId: session.shellId,
        projectLocation: session.projectLocation,
        ...(session.worktreePath ? { worktreePath: session.worktreePath } : {}),
        outputLength: session.outputLength,
      }));
  }

  async controlWorkspaceTerminal(
    payload: ControlWorkspaceTerminalPayload,
  ): Promise<ControlWorkspaceTerminalResult> {
    const { command, terminalId } = payload;
    const live = this.shellSessions.get(terminalId);
    const shell =
      live ?? (command.action === "close" ? this.retiringShells.get(terminalId) : undefined);
    if (!shell && command.action === "close" && !this.sessions.has(terminalId)) {
      const receipt = this.exitedShellSnapshots.get(terminalId);
      if (
        receipt?.workspaceClose &&
        !isRetainedShellExpired(receipt) &&
        matchesWorkspaceTerminal({ terminalId, ...receipt.workspaceClose }, payload)
      ) {
        return { action: "close", confirmed: true };
      }
    }
    if (
      !shell ||
      shell.startInHome ||
      !matchesWorkspaceTerminal(
        { terminalId, projectLocation: shell.projectLocation, worktreePath: shell.worktreePath },
        payload,
      )
    ) {
      throw new Error(`Terminal ${terminalId} is not attached to the selected checkout.`);
    }
    switch (command.action) {
      case "read": {
        const { columnChanges: _columnChanges, ...snapshot } = snapshotFromLiveShell(
          shell,
          shell.ptyExited ? "exited" : "running",
          WORKSPACE_TERMINAL_READ_LIMIT,
        );
        return { ...snapshot, action: "read", truncated: snapshot.fromCursor > 0 };
      }
      case "write":
        await this.writeTerminal({ threadId: terminalId, data: command.data });
        return { action: "write" };
      case "resize":
        await this.resizeTerminal({ threadId: terminalId, rows: command.rows, cols: command.cols });
        return { action: "resize" };
      case "close": {
        shell.reportWorkspaceClose = true;
        const confirmed = live
          ? await this.retireLiveShell(shell)
          : await this.retryRetainedShell(terminalId);
        if (confirmed) this.reportWorkspaceShellClose(shell, null);
        return { action: "close", confirmed };
      }
    }
  }

  /**
   * Surface a structured-session failure on both axes: status (so the icon
   * goes red) and a runtime `error` event (so `ThreadErrorDock` and the chat
   * stream actually render the message while that transient item lives. The
   * status `errorMessage` still explains the red status once the item is gone.
   */
  private failStructuredSession(session: SessionRuntime, error: unknown): void {
    this.structuredFailureReporter.capture(session, error);
    const message = error instanceof Error ? error.message : String(error);
    this.outputPipeline.updateState(session, "error", "error", message);
    this.followUpQueue.onStructuredUpdate(session, "error");
    this.enqueueRuntimeEvent(session.threadId, {
      type: "error",
      threadId: session.threadId,
      message,
    });
  }

  private completeForcedStructuredInterrupt(session: SessionRuntime): void {
    this.followUpQueue.onForcedInterrupt(session);
    this.runtimeEventRouter.flush();
    this.outputPipeline.updateState(session, "idle", "none", undefined, {
      forceCloseActiveTurn: true,
    });

    // A force-stopped explicit Stop stays idle until the user's next submit.
    // A force-stopped steer is different: the submitted message is still an
    // accepted user action and must survive the dead provider process. Paint
    // it before clearing the strip, then resume the session and send it with
    // the same item id so the replacement session cannot duplicate it.
    // The Stop path clears the staged slot before requesting the interrupt, so
    // an explicit Stop never restarts a replacement here.
    const pending = session.pendingSteer;
    if (!pending) return;
    // Note the steered turn's model before painting it, so a model-switch
    // divider lands ahead of the message; the restart below re-notes the
    // same model as a no-op.
    if (session.presentationMode === "gui" && pending.prompt.length > 0) {
      this.structuredTurnQueue.noteTurnModel(session.threadId, pending.config.model);
    }
    const userMessageItemId = this.structuredTurnQueue.emitOptimisticUserMessage(
      session.threadId,
      pending.prompt,
      pending.displaySegments ?? pending.segments,
      pending.userMessageItemId,
      {
        ...(pending.questionAnswer ? { questionAnswer: pending.questionAnswer } : {}),
        ...(pending.config.model.trim() ? { model: pending.config.model } : {}),
        ...(pending.automatic ? { automatic: true } : {}),
      },
    );
    const turn: QueuedStructuredTurn = { ...pending, userMessageItemId };
    const admission = this.steerCoordinator.takePendingSteerAdmission(session);
    void this.spawnPipeline.restartThread(session, turn).then(
      () => {
        // The restart promise is the provider's admission boundary. A queued
        // steer owns its FIFO row until this resolves; the normal turn-
        // completion barrier remains event-driven.
        admission?.resolve();
      },
      (error) => {
        admission?.reject(error);
        if (!this.isCurrentSession(session)) return;
        this.failStructuredSession(session, error);
      },
    );
  }

  private enqueueRuntimeEvent(threadId: string, event: RuntimeEvent): void {
    this.runtimeEventRouter.append(threadId, stripRuntimeEventPayloadOrigin(event));
  }

  /**
   * Host persistence control (B1). While paused, canonical runtime envelopes
   * are held in the bounded per-thread buffer; control/state traffic and
   * rebuildable terminal output keep flowing. `threadIds` restricts a stop to
   * the refused threads so one thread's overflow never stops unrelated
   * sessions. A resume never clears an explicit overflow stop: the refused
   * output stays refused until the thread is explicitly relaunched.
   */
  setCanonicalEventBackpressure(paused: boolean, threadIds?: readonly string[]): void {
    if (paused && threadIds && threadIds.length > 0) {
      for (const threadId of threadIds) {
        this.stopSessionForCanonicalOverflow(
          threadId,
          "host persistence explicitly refused canonical events for this thread",
        );
      }
      return;
    }
    this.runtimeEventRouter.setPaused(paused);
  }

  /** Host canonical credit window changed; flush what now fits. */
  setCanonicalCreditCapacity(remainingBytes: number): void {
    this.runtimeEventRouter.setCanonicalCapacity(remainingBytes);
  }

  /** Final canonical drain after session retirement, including private child tails. */
  flushCanonicalEventsForShutdown(): void {
    this.runtimeEventRouter.flushAllForShutdown();
  }

  hasPendingCanonicalEvents(): boolean {
    return this.runtimeEventRouter.hasPending();
  }

  getCanonicalEventBufferStats(): {
    events: number;
    bytes: number;
    threads: number;
    paused: boolean;
  } {
    return {
      ...this.runtimeEventRouter.pendingStats(),
      paused: this.runtimeEventRouter.isPaused(),
    };
  }

  /**
   * Stop one session whose canonical output cannot be held any longer. The
   * provider capability model has no implemented pause for these runtimes, so
   * the bounded buffer's cap is a hard stop: an explicit `error` state plus a
   * control-path error event, then teardown. Only the affected session is
   * stopped; unrelated sessions (including PTY shells) are untouched.
   *
   * Non-reentrancy (F3): this runs from the sender's DEFERRED overflow hook, so
   * it never re-enters a saturated bulk queue synchronously. Post-batch
   * ordering (F9): the retained canonical batch for the thread is released
   * first, and the stop marker is queued behind whatever remains, so it can
   * never be published ahead of content the thread already produced.
   */
  stopSessionForCanonicalOverflow(threadId: string, detail: string): void {
    if (this.canonicalOverflowStopped.has(threadId)) return;
    const session = this.sessions.get(threadId);
    if (!session) return;
    this.canonicalOverflowStopped.add(threadId);
    const message = `Agent output stopped: ${detail}.`;
    console.error(`[supervisor] ${message} (thread ${threadId})`);
    // Fence late provider/PTY callbacks and timers before retiring so the dying
    // process cannot overwrite the explicit error state, and retire the
    // negotiated session controls with the handle.
    session.structuredTurnInterruptRequested = false;
    session.structuredSession?.forceCompleteTurn?.();
    fenceSessionForRetirement(session, this.outputPipeline);
    session.sessionConfigOptions = null;
    if (session.sessionRef?.providerSessionId) {
      this.sessionsBySessionId.delete(session.sessionRef.providerSessionId);
    }
    this.outputPipeline.updateState(session, "error", "error", message);
    this.steerCoordinator.onSessionClosing(session);
    this.followUpQueue.onStructuredUpdate(session, "error");
    this.followUpQueue.onSessionClosing(threadId, session);
    // Release the retained batch first (capacity-aware), then queue the stop
    // marker behind it: the marker goes out as its own control-class envelope
    // once the content ahead of it is fully out.
    this.runtimeEventRouter.releaseThread(threadId);
    this.runtimeEventRouter.queueStopMarker(threadId, {
      type: "thread-runtime-event",
      threadId,
      event: { type: "error", threadId, message },
    });
    // One retirement path: takes custody of any structured handle and detaches
    // it from `session.structuredSession` immediately so a later submit
    // relaunches via `sessionRef` instead of calling into the disposed handle.
    void this.sessionRetirement.retireAgentSession(session);
  }

  /**
   * IPC-sender overflow hook: the outbound channel filled with canonical
   * envelopes while the host was not draining and the buffer pause could not
   * prevent it. Stop exactly the affected sessions instead of failing the
   * whole supervisor process.
   */
  handleCanonicalSenderOverflow(message: SupervisorEvent): void {
    for (const threadId of canonicalThreadIdsOf(message)) {
      this.stopSessionForCanonicalOverflow(
        threadId,
        "supervisor IPC queue overflow while the host was not draining",
      );
    }
  }

  private handleCanonicalBufferOverflow(info: RuntimeEventBufferOverflow): void {
    const detail =
      info.reason === "oversize"
        ? `a single canonical event exceeded the hard event bound (${info.pendingBytes} estimated bytes)`
        : info.reason === "disk"
          ? "runtime event backlog disk storage failed"
          : `host persistence backpressure (${info.reason} buffer limit: ${info.pendingEvents} events, ${info.pendingBytes} estimated bytes${info.creditBound ? ", canonical credit exhausted" : ""})`;
    this.stopSessionForCanonicalOverflow(info.threadId, detail);
  }

  getThreadConfig(threadId: string): ThreadConfig | undefined {
    return this.pendingLaunchConfigs.get(threadId) ?? this.sessions.get(threadId)?.config;
  }

  /**
   * Subagent host hook: resolve a live parent thread's project location + config
   * so a spawned child can inherit them. Returns undefined once the thread is
   * gone. Consumed by {@link SubagentRunManager}.
   */
  getSubagentParentContext(threadId: string):
    | {
        projectLocation: ProjectLocation;
        config: ThreadConfig;
        mcpLaunchSnapshot: McpLaunchSnapshot;
      }
    | undefined {
    const session = this.sessions.get(threadId);
    if (!session) return undefined;
    // The child/one-shot/fallback carrier is not qualified yet. Never project a
    // granted parent as an empty workspace to the existing child launch API.
    if (session.workspaceScope?.additionalDirectories.length)
      throw new Error("Approved workspace directories require a qualified child launch carrier.");
    const projectLocation = effectiveProjectLocation(session);
    // Children inherit the effective launch config with built-in disables applied.
    const disabledIds = session.mcpLaunchSnapshot.disabledBuiltInMcpServerIds;
    const effectiveConfig = workspaceLaunchConfig(
      projectLocation,
      session.config,
      session.adapter,
      disabledIds,
      session.mcpLaunchSnapshot.pluginBuiltInMcpServerIds,
    );
    return {
      projectLocation,
      config: effectiveConfig,
      mcpLaunchSnapshot: session.mcpLaunchSnapshot,
    };
  }

  /** Resolve the parent's enabled MCP access for an ephemeral structured child. */
  async resolveSubagentParentMcpAccess(
    threadId: string,
    identity: McpThreadIdentity,
    targetAgentKind: AgentKind,
    projectLocation: ProjectLocation,
  ): Promise<{ mcpServers?: ResolvedMcpServer[] }> {
    const session = this.sessions.get(threadId);
    if (!session) return {};
    const targetAdapter = this.options.adapters.get(targetAgentKind);
    if (!targetAdapter) return {};
    const mcpLaunchSnapshot = session.mcpLaunchSnapshot;
    const launchConfig = workspaceLaunchConfig(
      projectLocation,
      session.config,
      targetAdapter,
      mcpLaunchSnapshot.disabledBuiltInMcpServerIds,
      mcpLaunchSnapshot.pluginBuiltInMcpServerIds,
      effectiveProjectLocation(session),
    );
    const mcpServers = await this.spawnPipeline.resolveMcpServersForLaunch({
      location: projectLocation,
      config: launchConfig,
      mcpLaunchSnapshot,
      identity,
      adapter: targetAdapter,
    });
    return mcpServers.length > 0 ||
      targetAdapter.capabilities.mcpConfigSource === "agentSettings" ||
      targetAdapter.poolsDirectoryMcp === true
      ? { mcpServers }
      : {};
  }

  /**
   * Apply a provider-level MCP settings change (the provider settings page's
   * Save) to the provider's live sessions. Only meaningful for adapters that
   * declare `mcpConfigSource: "agentSettings"` — their MCP set is re-resolved
   * from the freshly saved settings and each structured session that exposes
   * `updateMcpServers` applies the new set to its directory instance. Terminal
   * threads and sessions without the hook pick the change up on next launch.
   * Per-session failures are logged, never fatal: one broken directory update
   * must not strand the remaining sessions on the old set.
   */
  async reloadAgentMcpServers(payload: ReloadAgentMcpServersPayload): Promise<void> {
    const reloads: Promise<void>[] = [];
    for (const session of this.sessions.values()) {
      if (session.agentKind !== payload.agentKind) continue;
      if (session.adapter.capabilities.mcpConfigSource !== "agentSettings") continue;
      const update = session.structuredSession?.updateMcpServers?.bind(session.structuredSession);
      if (!update) continue;
      reloads.push(
        (async () => {
          try {
            const launchConfig = this.spawnPipeline.resolveMcpLaunchConfig(
              workspaceLaunchConfig(
                session.projectLocation,
                session.config,
                session.adapter,
                session.mcpLaunchSnapshot.disabledBuiltInMcpServerIds,
                session.mcpLaunchSnapshot.pluginBuiltInMcpServerIds,
                effectiveProjectLocation(session),
              ),
              session.mcpLaunchSnapshot,
              session.adapter,
              session.threadId,
              session.projectLocation,
              session.presentationMode ?? session.adapter.capabilities.presentationMode,
            );
            const mcpServers = await this.spawnPipeline.resolveMcpServersForLaunch({
              location: session.projectLocation,
              config: launchConfig,
              mcpLaunchSnapshot: session.mcpLaunchSnapshot,
              crossagentThreadId: session.threadId,
              adapter: session.adapter,
              ...(session.presentationMode ? { presentationMode: session.presentationMode } : {}),
            });
            if (!this.isCurrentSession(session)) return;
            await update(mcpServers);
            if (this.isCurrentSession(session)) {
              session.crossagentsMcpAttached = mcpServers.some(
                (server) => server.id === "crossagents",
              );
            }
            if (!this.isCurrentSession(session)) return;
            session.launchConfig = launchConfig;
            this.outputPipeline.emitState(session);
          } catch (error) {
            console.warn(
              `[supervisor] failed to reload MCP servers for thread ${session.threadId}:`,
              error,
            );
          }
        })(),
      );
    }
    await Promise.all(reloads);
  }

  /**
   * Subagent host hook: append a (already re-tagged) child runtime event into a
   * parent thread's event stream. Dropped if the parent thread is no longer
   * live. Consumed by {@link SubagentRunManager}.
   */
  appendSubagentRuntimeEvent(parentThreadId: string, event: RuntimeEvent): void {
    const session = this.sessions.get(parentThreadId);
    if (!session) return;
    const isRequest = event.type === "request.opened" || event.type === "request.resolved";
    const crossagent = isRequest && !session.ignoreExit ? this.options.crossagentMcp : undefined;
    if (crossagent) {
      let handle = this.forwardedRequestHandles.get(session);
      if (!handle) {
        handle = {
          resolveServerRequest: async (id, response) => {
            if (
              !this.isCurrentSession(session) ||
              session.ignoreExit ||
              !(await crossagent.resolveChildRequest(id, response, parentThreadId, true))
            ) {
              throw new Error("The forwarded request is no longer pending.");
            }
          },
        };
        this.forwardedRequestHandles.set(session, handle);
      }
      this.liveRequests.observe(handle, event);
    }
    this.runtimeEventRouter.append(parentThreadId, event);
  }

  /**
   * Renderer-facing: subscribe a sub-agent overlay. Buffered child history is
   * replayed onto the normal runtime event stream (persisted + broadcast to WS
   * clients); subsequent child events continue on that same stream. The RPC
   * returns `history: []` — the field remains for backward compatibility with
   * older clients/hosts that still deliver drained buffer events in the body.
   */
  subagentSubscribe(payload: SubAgentSubscribePayload): SubAgentSubscribeResult {
    const subscription = this.runtimeEventRouter.subscribeWithLease(
      payload.threadId,
      payload.parentItemId,
      payload.viewerId,
    );
    return {
      history: subscription.history,
      ...(subscription.leaseMs !== undefined ? { leaseMs: subscription.leaseMs } : {}),
    };
  }

  /**
   * Renderer-facing: unsubscribe a sub-agent overlay. Subsequent child events
   * are buffered again until the parent completes, at which point the buffer
   * is flushed to the renderer so the overlay can replay every turn even if
   * it was closed while the sub-agent ran. A scoped `viewerId` releases only
   * that lease; the id-less form keeps legacy parent-only semantics.
   */
  subagentUnsubscribe(payload: SubAgentSubscribePayload): void {
    this.runtimeEventRouter.unsubscribe(payload.threadId, payload.parentItemId, payload.viewerId);
  }

  /**
   * Look up the live `SessionRuntime` for a CLI hook plugin envelope. Routing
   * precedence is `threadId` (PTY env, primary) → `sessionId`
   * (`providerSessionId` discovered after spawn, fallback for nested shells).
   */
  findSessionForCliHookPlugin(input: {
    threadId?: string;
    sessionId?: string;
  }): SessionRuntime | undefined {
    return this.cliHookPlugin.findSessionForCliHookPlugin(input);
  }

  /** Apply a CLI hook plugin state change resolved by the dispatcher. */
  applyCliHookPluginState(
    session: SessionRuntime,
    change: {
      status: import("@/shared/contracts").ThreadStatus;
      attention: import("@/shared/contracts").ThreadAttention;
    },
  ): void {
    this.cliHookPlugin.applyCliHookPluginState(session, change);
  }

  /** Mark hook ownership for routed bookkeeping events that do not carry state. */
  noteCliHookPluginActivity(session: SessionRuntime, envelope?: AgentEventEnvelope): void {
    this.cliHookPlugin.noteCliHookPluginActivity(session, envelope);
  }

  /**
   * Update the `sessionsBySessionId` index when a session's `sessionRef`
   * changes. Idempotent — clears any stale id mapping before writing the new
   * one. Call from anywhere that mutates `session.sessionRef`.
   */
  private indexSessionRef(session: SessionRuntime, prevId: string | undefined): void {
    if (prevId && this.sessionsBySessionId.get(prevId) === session) {
      this.sessionsBySessionId.delete(prevId);
    }
    const nextId = session.sessionRef?.providerSessionId;
    if (nextId) {
      this.sessionsBySessionId.set(nextId, session);
    }
  }

  /** Reopen is desired state, not permission to replace another client's runtime. */
  async ensureThreadRunning(payload: StartThreadRuntimeInput): Promise<StartThreadResult> {
    if (this.disposed) throw new Error("ThreadSessionManager is disposed.");
    const threadId = payload.threadId;
    if (
      !threadId ||
      payload.prompt.length > 0 ||
      payload.segments?.length ||
      payload.providerSwitch
    ) {
      throw new Error("Thread reopen requires an existing id and no new input or provider switch.");
    }
    const owner = this.workspaceStarts.get(threadId) ?? this.sessions.get(threadId);
    if (owner?.workspaceScope) {
      // Reopen adopts the owned grant, but may never move it to another primary.
      const workspaceScope = snapshotWorkspaceScope(owner.workspaceScope, payload.projectLocation);
      if (payload.workspaceScope !== undefined) {
        assertWorkspaceScopeUnchanged(
          workspaceScope,
          snapshotWorkspaceScope(payload.workspaceScope, payload.projectLocation),
        );
      }
      payload = { ...payload, workspaceScope };
    } else if (owner) {
      assertWorkspaceScopeUnchanged(undefined, payload.workspaceScope);
    }
    payload = snapshotWorkspaceStart(payload);
    assertWorkspaceLaunchSupported(
      payload.workspaceScope,
      this.options.adapters.get(payload.agentKind),
      payload.presentationMode,
    );
    // Inspect and acquire the same start lock synchronously: two clients must
    // not both observe an absent session and replace each other's new runtime.
    const pending = this.startLocks.get(threadId);
    if (pending) {
      await pending;
    } else {
      const current = this.sessions.get(threadId);
      if (!current || current.status === "inactive") await this.startThread(payload);
    }
    const current = this.sessions.get(threadId);
    if (!current || current.status === "inactive") {
      throw new Error("Thread reopen did not leave a running session.");
    }
    assertWorkspaceScopeUnchanged(current.workspaceScope, payload.workspaceScope);
    return { threadId };
  }

  private async waitForPendingStart(threadId: string): Promise<void> {
    // A provider switch can replace the map entry while its start lock is
    // still settling. Follow the lock that was present at each observation so
    // queued receipt handling never binds to the old SessionRuntime.
    for (;;) {
      const pending = this.startLocks.get(threadId);
      if (!pending) return;
      await pending;
      if (this.startLocks.get(threadId) === pending) return;
    }
  }

  /** Prepare a queued GUI turn without changing the live session config. */
  private async prepareQueuedFollowUp(
    session: SessionRuntime,
    payload: SetPendingSteerPayload,
  ): Promise<QueuedStructuredTurn> {
    requireThreadMentionTools(session, payload.segments);
    const mentionSegments = payload.segments
      ? resolveThreadMentionSegments(payload.segments)
      : undefined;
    const effectiveSegments = mentionSegments
      ? await rewriteSegmentsForWsl(mentionSegments, session.projectLocation, {
          preserveImageAttachments:
            session.adapter.capabilities.readsImageAttachmentsFromHost !== false,
          preservePdfAttachments: session.adapter.capabilities.readsPdfAttachmentsFromHost === true,
        })
      : undefined;
    const policySegments = await this.filterPluginSkillSegments(session, effectiveSegments);
    const prompt = this.formatSegmentsForPrompt(session, policySegments, payload.prompt);
    const effectiveConfig = applyHomeScopePermissions(
      effectiveProjectLocation(session),
      retainThreadToolOverrides(payload.config, session.config),
      session.adapter.capabilities,
    );
    const inlineInstructions = await this.resolveSkillTurnInjection(session, policySegments);
    // The queue record's own snapshot: context captured when this follow-up
    // was accepted, never the state of whichever client is current at drain.
    const turnContext = formatTurnClientContext(payload.clientContext);
    return {
      prompt,
      config: effectiveConfig,
      ...(policySegments ? { segments: policySegments } : {}),
      ...(payload.segments ? { displaySegments: payload.segments } : {}),
      ...(inlineInstructions ? { inlineInstructions } : {}),
      ...(turnContext ? { turnContext } : {}),
    };
  }

  /** Queue delivery uses ordinary startTurn only and applies config on admission. */
  private startQueuedStructuredTurn(
    session: SessionRuntime,
    turn: QueuedStructuredTurn,
  ): Promise<void | StructuredTurnResult> | undefined {
    this.executionControl.assertUnowned(session.threadId);
    // Match direct submission: apply the snapshot when dispatching. Some
    // providers resolve startTurn only at completion, after a newer steer or
    // model selection may already have changed the live config.
    assertWorkspaceLiveConfig(session, turn.config);
    session.config = turn.config;
    const start = this.structuredTurnQueue.start(session, turn);
    if (start) this.outputPipeline.emitState(session);
    return start;
  }

  /** Direct composer starts share the queue barrier but never queue. */
  private startDirectStructuredTurn(
    session: SessionRuntime,
    turn: QueuedStructuredTurn,
    grantId?: string,
  ): Promise<void | StructuredTurnResult> | undefined {
    this.executionControl.assertUnowned(session.threadId);
    // Same snapshot rule as queued dispatch: steer/follow-up startTurn reads
    // `turn.config`, and later thread-state echoes must not revive the old
    // model / effort / Fast from `session.config`.
    assertWorkspaceLiveConfig(session, turn.config);
    session.config = turn.config;
    this.followUpQueue.noteDirectTurnSubmitted(session);
    const start = this.structuredTurnQueue.start(session, turn, grantId);
    if (start) {
      void start.then(
        (result) => {
          if (isCompletedWithoutTurn(result)) {
            this.followUpQueue.onDirectTurnCompletedWithoutTurn(session);
          }
        },
        () => undefined,
      );
    }
    return start;
  }

  async queueThreadFollowUp(
    payload: SetPendingSteerPayload,
    trustedUserPrompt = false,
  ): Promise<void> {
    this.executionControl.assertUnowned(payload.threadId);
    return this.followUpQueue.queueThreadFollowUp(payload, trustedUserPrompt);
  }

  reorderQueuedThreadFollowUp(
    input: Parameters<FollowUpQueueCoordinator["reorderQueuedThreadFollowUp"]>[0],
  ) {
    return this.followUpQueue.reorderQueuedThreadFollowUp(input);
  }

  editQueuedThreadFollowUp(
    input: Parameters<FollowUpQueueCoordinator["editQueuedThreadFollowUp"]>[0],
    trustedUserPrompt = false,
  ) {
    return this.followUpQueue.editQueuedThreadFollowUp(input, trustedUserPrompt);
  }

  steerQueuedThreadFollowUp(input: { threadId: string; id: string }) {
    this.executionControl.assertUnowned(input.threadId);
    return this.followUpQueue.steerQueuedThreadFollowUp(input);
  }

  async removeQueuedThreadFollowUp(input: { threadId: string; id: string }): Promise<void> {
    return this.followUpQueue.removeQueuedThreadFollowUp(input);
  }

  pauseThreadFollowUps(input: { threadId: string; id: string }) {
    return this.followUpQueue.pauseThreadFollowUps(input);
  }

  resumeThreadFollowUps(threadId: string): Promise<void> {
    this.executionControl.assertUnowned(threadId);
    return this.followUpQueue.resumeThreadFollowUps(threadId);
  }

  getThreadFollowUpQueue(threadId: string) {
    return this.followUpQueue.getThreadFollowUpQueue(threadId);
  }

  async startThread(
    payload: StartThreadRuntimeInput,
    attemptOutcome?: StartThreadAttemptOutcome,
  ): Promise<StartThreadResult> {
    return this.startThreadRuntime(payload, false, attemptOutcome);
  }

  async startThreadForIpc(payload: StartThreadRuntimeInput): Promise<StartThreadResult> {
    const attemptOutcome: StartThreadAttemptOutcome = {};
    try {
      return await this.startThread(payload, attemptOutcome);
    } catch (error) {
      if (attemptOutcome.confirmedPreRuntimeFailure) {
        throw wrapConfirmedIpcThreadLaunchFailure(error);
      }
      throw error;
    }
  }

  private hasNoLiveOrRetiringRuntime(threadId: string | undefined): boolean {
    if (!threadId) return true;
    return (
      !this.sessions.has(threadId) &&
      !this.sessionRetirement.hasAbandoned("agent-session", threadId) &&
      !this.retiringSessions.has(threadId)
    );
  }

  private async startThreadRuntime(
    payload: StartThreadRuntimeInput,
    controlled = false,
    attemptOutcome?: StartThreadAttemptOutcome,
  ): Promise<StartThreadResult> {
    // Controlled custody has not reached the PTY factory. Its attempt or
    // attachment clears this evidence before any executor effect can occur.
    if (controlled && payload.threadId)
      this.executionControl.markExecutorStartNotAttempted(payload.threadId);
    let resourceLease: ReturnType<typeof acquireOrHandoff>;
    let predecessorLease: ReturnType<typeof acquireOrHandoff> | undefined;
    let isSessionReplacement = false;
    let threadId: string | undefined;
    try {
      payload = normalizeAgentRuntimeStart(payload);
      if (!controlled && payload.threadId) this.executionControl.assertUnowned(payload.threadId);
      if (this.disposed) {
        throw new Error("ThreadSessionManager is disposed.");
      }
      if (process.platform === "win32" && payload.projectLocation.kind === "windows") {
        await this.options.prepareWindowsShellResolution?.();
      }
      payload = snapshotWorkspaceStart(payload);
      assertWorkspaceLaunchSupported(
        payload.workspaceScope,
        this.options.adapters.get(payload.agentKind),
        payload.presentationMode,
      );
      const scopeOwner = payload.threadId
        ? (this.workspaceStarts.get(payload.threadId) ?? this.sessions.get(payload.threadId))
        : undefined;
      if (scopeOwner)
        assertWorkspaceScopeUnchanged(scopeOwner.workspaceScope, payload.workspaceScope);
      // A requested presentation must be one the adapter declares. This runs
      // before coalescing, admission, teardown or any process effect so a
      // nonstandard client can never co-produce an undeclared runtime surface.
      try {
        assertAdapterSupportsPresentation(
          this.options.adapters.get(payload.agentKind),
          payload.presentationMode,
        );
      } catch (error) {
        if (controlled && payload.threadId)
          this.executionControl.markExecutorStartNotAttempted(payload.threadId);
        throw error;
      }
      threadId = payload.threadId ?? randomUUID();
      const pending = this.startLocks.get(threadId);
      if (pending) {
        if (payload.providerSwitch) {
          const pendingStart = this.workspaceStarts.get(threadId);
          if (pendingStart) {
            if (pendingStart.agentKind !== payload.providerSwitch.fromAgentKind) {
              throw new Error(
                `Provider switch is stale: thread ${threadId} now belongs to ${pendingStart.agentKind}.`,
              );
            }
            this.pendingStartAborts.add(threadId);
            this.spawnPipeline.cancelPendingStart(threadId);
          }
          await pending;
          return this.startThread(payload, attemptOutcome);
        }
        return { threadId };
      }
      // A retained failed cleanup for this key is joined/retried before a new
      // reservation, so the same thread can start again without a supervisor
      // restart and no cleanable effect is left behind. The sync guards keep the
      // common path free of an await before the start lock is published.
      if (this.sessionRetirement.hasAbandoned("agent-session", threadId)) {
        await this.sessionRetirement.retryAbandoned("agent-session", threadId);
      }
      if (this.retiringSessions.has(threadId)) {
        await this.retryRetainedSession(threadId);
      }
      if (!controlled) this.executionControl.assertUnowned(threadId);
      const currentSession = this.sessions.get(threadId);
      isSessionReplacement = currentSession !== undefined;
      if (currentSession)
        assertWorkspaceScopeUnchanged(currentSession.workspaceScope, payload.workspaceScope);
      if (
        payload.providerSwitch &&
        currentSession &&
        currentSession.agentKind !== payload.providerSwitch.fromAgentKind
      ) {
        throw new Error(
          `Provider switch is stale: thread ${threadId} now belongs to ${currentSession.agentKind}.`,
        );
      }
      // Admit before any teardown or queue mutation. A capacity refusal here
      // leaves the current runtime untouched; a same-logical-execution
      // replacement hands the single slot over instead of needing a second one.
      try {
        resourceLease = acquireOrHandoff(
          this.hostResourceAdmission,
          currentSession?.resourceLease,
          {
            resourceClass: "agent-session",
            key: threadId,
          },
        );
      } catch (error) {
        // This refusal precedes entry into the spawn pipeline and its PTY factory.
        if (controlled && !currentSession)
          this.executionControl.markExecutorStartNotAttempted(threadId);
        throw error;
      }
      predecessorLease = currentSession?.resourceLease;
    } catch (error) {
      if (
        attemptOutcome &&
        !isSessionReplacement &&
        !payload.providerSwitch &&
        this.hasNoLiveOrRetiringRuntime(threadId ?? payload.threadId) &&
        isEligiblePreRuntimeLaunchFailure(error)
      ) {
        attemptOutcome.confirmedPreRuntimeFailure = true;
      }
      throw error;
    }
    const targetThreadId = threadId;
    if (isSessionReplacement) {
      this.followUpQueue.beginSessionReplacement(targetThreadId);
    }
    this.recentlyRemovedThreadIds.delete(targetThreadId);

    const start = this.spawnPipeline.startThreadInner({
      ...payload,
      threadId: targetThreadId,
      resourceLease,
      ...(predecessorLease ? { predecessorLease } : {}),
      ...(attemptOutcome ? { attemptOutcome } : {}),
    });
    const run = this.options.mcpApps
      ? (async () => {
          try {
            return await start;
          } finally {
            if (!this.sessions.has(targetThreadId))
              await this.options.mcpApps!.releaseThread(targetThreadId);
          }
        })()
      : start;
    const lock = run.then(
      () => undefined,
      () => undefined,
    );
    this.startLocks.set(targetThreadId, lock);
    this.workspaceStarts.set(targetThreadId, payload);
    try {
      const result = await run;
      // A settled start that never published a runtime must not leak a slot
      // (normally the abort/failure paths already settled it).
      if (resourceLease.state === "pending" && !this.sessions.has(targetThreadId)) {
        resourceLease.cancel();
      }
      if (isSessionReplacement && !this.sessions.has(targetThreadId)) {
        this.followUpQueue.sessionReplacementFailed(targetThreadId);
      }
      return result;
    } catch (error) {
      if (resourceLease.state === "pending") {
        resourceLease.cancel();
      }
      if (isSessionReplacement) {
        this.followUpQueue.sessionReplacementFailed(targetThreadId);
      }
      const effectivePresentation =
        payload.presentationMode ??
        this.options.adapters.get(payload.agentKind)?.capabilities.presentationMode;
      if (
        effectivePresentation === "gui" &&
        !isThreadReadUnavailableRefusal(error) &&
        !this.sessions.has(targetThreadId) &&
        !this.recentlyRemovedThreadIds.has(targetThreadId)
      ) {
        publishUnpublishedStartFailure(targetThreadId, error, this.runtimeEventRouter, {
          carriedPrompt: payload.prompt.trim().length > 0 || (payload.segments?.length ?? 0) > 0,
        });
      }
      if (
        attemptOutcome &&
        !isSessionReplacement &&
        !payload.providerSwitch &&
        resourceLease.state === "released" &&
        this.hasNoLiveOrRetiringRuntime(targetThreadId) &&
        !attemptOutcome.providerSessionTouched &&
        !attemptOutcome.launchTurnDispatched &&
        isEligiblePreRuntimeLaunchFailure(error)
      ) {
        attemptOutcome.confirmedPreRuntimeFailure = true;
      }
      throw error;
    } finally {
      this.releaseStartLock(targetThreadId, lock);
    }
  }

  private releaseStartLock(threadId: string, lock: Promise<void>): void {
    // Confirmed close can extend this start's exclusion through its final
    // custody observation. The original start must not remove that barrier.
    if (this.startLocks.get(threadId) !== lock) return;
    this.startLocks.delete(threadId);
    this.workspaceStarts.delete(threadId);
    if (!this.sessions.has(threadId)) {
      this.pendingStartInterrupts.delete(threadId);
      this.pendingStartAborts.delete(threadId);
    }
  }

  /**
   * Join/retry the retirement of a session that already left the live map.
   * Bounded by the shared structured-disposal deadline; throws the truthful
   * cleanup failure (or an unconfirmed notice) while the slot stays counted.
   */
  private async retryRetainedSession(threadId: string): Promise<void> {
    const session = this.retiringSessions.get(threadId);
    if (!session) return;
    const lease = session.resourceLease;
    if (!lease || lease.state === "released") {
      this.retiringSessions.delete(threadId);
      return;
    }
    const outcome = await this.sessionRetirement.retireAgentSession(session);
    if (outcome.confirmed) {
      this.retiringSessions.delete(threadId);
      return;
    }
    if (outcome.error !== undefined) throw toError(outcome.error);
    throw new Error(
      `Thread ${threadId} retirement is still unconfirmed; its execution slot stays counted.`,
    );
  }

  /** Join/retry a shell that already left the live map (close retry/shutdown). */
  private async retryRetainedShell(shellId: string): Promise<boolean> {
    const shell = this.retiringShells.get(shellId);
    if (!shell) return true;
    const lease = shell.resourceLease;
    if (!lease || lease.state === "released") {
      this.retiringShells.delete(shellId);
      return true;
    }
    const confirmed = await this.sessionRetirement.retireShellSession(shell);
    if (confirmed) {
      this.retiringShells.delete(shellId);
      return true;
    }
    return false;
  }

  async sendThreadInput(payload: SendThreadInputPayload, trustedUserPrompt = false): Promise<void> {
    this.executionControl.assertUnowned(payload.threadId);
    const stopFence = this.inputStopGenerations.get(payload.threadId) ?? {
      generation: 0,
      active: 0,
    };
    stopFence.active += 1;
    this.inputStopGenerations.set(payload.threadId, stopFence);
    const requestStopGeneration = stopFence.generation;
    const previousAdmission = this.directInputAdmissions.get(payload.threadId);
    const admission = Promise.withResolvers<void>();
    this.directInputAdmissions.set(payload.threadId, admission.promise);
    const initialSession = this.sessions.get(payload.threadId);
    const initialStopGeneration = initialSession?.stopGeneration ?? 0;
    const directInput = this.followUpQueue.beginDirectInput(payload.threadId);
    try {
      if (previousAdmission) await previousAdmission;
      await this.waitForPendingStart(payload.threadId);
      // A queued dispatch can still leave the provider-reported status at idle
      // while its async admission is in flight. Wait for that admission edge
      // before deciding whether this direct submit is a fresh turn or a steer.
      await this.followUpQueue.waitForQueuedTurnAdmission(payload.threadId);
      // A queued steer uses the same admission barrier, but it is not a queue
      // record dispatch: it remains a FIFO row until fallback startTurn has
      // emitted canonical admission. Do not start a second direct turn in
      // that narrow setup window.
      await this.steerCoordinator.waitForPendingSteerAdmission(payload.threadId);
      const session = await this.findSessionAfterPendingStart(payload.threadId);
      if (!session) {
        // Never swallow a full user prompt, even for a just-removed thread —
        // callers (renderer composer, `send_to_thread`) resume on this error.
        // Typed absence refusal: thrown before the prompt is formatted or any
        // turn effect, so the host can answer a definite failure from the code
        // alone. The exact legacy message is kept verbatim for plain-Error
        // paths and existing clients' message matchers.
        throw new ThreadSessionAbsenceRefusalError(`Unknown thread session: ${payload.threadId}`);
      }
      await Promise.all([...(session.pendingPromptAdmissions ?? [])].map((item) => item.promise));
      if (stopFence.generation !== requestStopGeneration)
        throw new Error("Thread was stopped before the prompt was delivered.");
      if (!this.isCurrentSession(session)) return this.sendThreadInput(payload, trustedUserPrompt);
      if (initialSession === session && (session.stopGeneration ?? 0) !== initialStopGeneration)
        throw new Error("Thread was stopped before the prompt was delivered.");
      const admissionStopGeneration = session.stopGeneration ?? 0;
      const usesStructuredFlow =
        session.adapter.capabilities.liveInputMode === "server" ||
        session.presentationMode === "gui";
      if (
        !session.sessionRef &&
        (session.status === "inactive" || (usesStructuredFlow && !session.structuredSession))
      ) {
        throw new Error("This thread exited before a resumable session id was discovered.");
      }
      requireThreadMentionTools(session, payload.segments);
      const mentionSegments = payload.segments
        ? resolveThreadMentionSegments(payload.segments)
        : undefined;
      const wslSegments = mentionSegments
        ? await rewriteSegmentsForWsl(mentionSegments, session.projectLocation, {
            preserveImageAttachments:
              usesStructuredFlow &&
              session.adapter.capabilities.readsImageAttachmentsFromHost !== false,
            preservePdfAttachments:
              usesStructuredFlow &&
              session.adapter.capabilities.readsPdfAttachmentsFromHost === true,
          })
        : undefined;
      const effectiveSegments = await this.filterPluginSkillSegments(session, wslSegments);
      const prompt = this.formatSegmentsForPrompt(session, effectiveSegments, payload.prompt);

      const turnConfig =
        session.presentationMode !== "gui" &&
        payload.config.mode === "plan" &&
        session.config.mode === undefined
          ? { ...payload.config, mode: undefined }
          : payload.config;
      const effectiveConfig = applyHomeScopePermissions(
        effectiveProjectLocation(session),
        retainThreadToolOverrides(turnConfig, session.config),
        session.adapter.capabilities,
      );

      const inlineInstructions = usesStructuredFlow
        ? await this.resolveSkillTurnInjection(session, effectiveSegments)
        : undefined;
      // Structured turns only: a PTY prompt has no provider-only channel.
      const turnContext = usesStructuredFlow
        ? formatTurnClientContext(payload.clientContext)
        : undefined;
      if (stopFence.generation !== requestStopGeneration)
        throw new Error("Thread was stopped before the prompt was delivered.");
      if (!this.isCurrentSession(session)) {
        return this.sendThreadInput(payload, trustedUserPrompt);
      }
      if ((session.stopGeneration ?? 0) !== admissionStopGeneration)
        throw new Error("Thread was stopped before the prompt was delivered.");
      this.executionControl.assertUnowned(payload.threadId);
      if (
        !session.sessionRef &&
        (session.status === "inactive" || (usesStructuredFlow && !session.structuredSession))
      ) {
        throw new Error("This thread exited before a resumable session id was discovered.");
      }
      if (session.status !== "inactive" && session.structuredSession) {
        assertWorkspaceLiveConfig(session, effectiveConfig);
      }
      if (!session.mcpTitle) {
        const firstLine = prompt.split("\n", 1)[0]?.trim();
        if (firstLine) session.mcpTitle = firstLine;
      }
      // Restart receives its own candidate config; leave the predecessor unchanged.
      if (!session.workspaceScope || (session.status !== "inactive" && session.structuredSession))
        session.config = effectiveConfig;
      const turn: QueuedStructuredTurn = {
        prompt,
        config: effectiveConfig,
        ...(effectiveSegments ? { segments: effectiveSegments } : {}),
        ...(payload.segments ? { displaySegments: payload.segments } : {}),
        ...(trustedUserPrompt ? { trustedUserPrompt: true } : {}),
        ...(payload.userMessageItemId ? { userMessageItemId: payload.userMessageItemId } : {}),
        ...(payload.modelSwitchItemId ? { modelSwitchItemId: payload.modelSwitchItemId } : {}),
        ...(payload.questionAnswer ? { questionAnswer: payload.questionAnswer } : {}),
        ...(payload.automaticPrompt ? { automatic: true } : {}),
        ...(inlineInstructions ? { inlineInstructions } : {}),
        ...(turnContext ? { turnContext } : {}),
      };
      if (session.status === "inactive") {
        // Guaranteed to have a sessionRef here — the no-ref case threw above.
        directInput.markStarted(session);
        this.followUpQueue.noteDirectTurnSubmitted(session);
        await this.restartUntilPromptSubmitted(session, turn);
        return;
      }
      if (
        usesStructuredFlow &&
        !session.structuredSession &&
        (session.status === "error" || session.status === "idle") &&
        session.sessionRef
      ) {
        directInput.markStarted(session);
        this.followUpQueue.noteDirectTurnSubmitted(session);
        await this.restartUntilPromptSubmitted(session, turn);
        return;
      }
      // Route through the structured session when either the adapter is
      // server-controlled OR this thread was launched in chat mode (the
      // structured session owns input/output instead of the PTY).
      if (usesStructuredFlow && session.structuredSession?.startTurn) {
        // GUI threads route submit-while-working through the pending-steer
        // path. Renderers should call `setPendingSteer` directly for that case;
        // any `sendThreadInput` that lands here while working is treated as a
        // steer (replace-latest) for backwards compatibility.
        if (session.presentationMode === "gui" && session.status === "working") {
          // Capability-based: sessions that support non-interrupting steer enqueue
          // the message onto the running turn (subagents survive); others fall
          // back to the interrupt-drain pending-steer path. A process-fixed mode
          // change cannot ride the live turn, so it drains into a restart.
          directInput.markStarted(session);
          if (
            session.structuredSession.steerTurn &&
            !this.requiresConfigRestart(session, effectiveConfig)
          ) {
            await this.steerCoordinator.steerStructuredTurn(session, turn);
            return;
          }
          this.steerCoordinator.stagePendingSteer(session, turn);
          this.steerCoordinator.fireSteerInterrupt(session);
          return;
        }
        if (session.presentationMode === "gui" && session.pendingSteer !== undefined) {
          // Drain in progress (cancel acked, slot still set). Replace it; the
          // existing drain-on-idle hook will pick up the new content.
          directInput.markStarted(session);
          this.steerCoordinator.stagePendingSteer(session, turn);
          void this.steerCoordinator.maybeDrainPendingSteer(session);
          return;
        }
        // A process-fixed posture (for example a per-process env override) cannot
        // be applied to the live provider process. Restart and await the
        // replacement's admission so a pre-admission failure rejects the submit
        // instead of reporting success while the prompt row never appears. The
        // shared restart reporter already paints the single visible error.
        if (this.requiresConfigRestart(session, effectiveConfig)) {
          directInput.markStarted(session);
          this.followUpQueue.noteDirectTurnSubmitted(session);
          await this.restartUntilPromptSubmitted(session, turn);
          return;
        }
        directInput.markStarted(session);
        const grant = grantCrossHostPrompt(this.options, session.threadId, turn);
        const staged = grant ? await grant : undefined;
        if (
          staged &&
          (!this.isCurrentSession(session) ||
            (session.stopGeneration ?? 0) !== admissionStopGeneration)
        ) {
          await this.options.revokeCrossHostThreadReads!(session.threadId, staged.grantId);
          throw new Error("Thread was stopped before the prompt was delivered.");
        }
        if (staged) {
          try {
            this.executionControl.assertUnowned(session.threadId);
            assertWorkspaceLiveConfig(session, staged.turn.config);
            if (!session.structuredSession?.startTurn)
              throw new Error("Thread session is unavailable.");
          } catch (error) {
            await this.options.revokeCrossHostThreadReads!(session.threadId, staged.grantId);
            throw error;
          }
        }
        void this.startDirectStructuredTurn(session, staged?.turn ?? turn, staged?.grantId);
        const admissions = await Promise.all(
          [...(session.pendingPromptAdmissions ?? [])].map((item) => item.promise),
        );
        if (admissions.some((accepted) => !accepted)) {
          if ((session.stopGeneration ?? 0) !== admissionStopGeneration)
            throw new Error("Thread was stopped before the prompt was delivered.");
          throw new Error("Thread prompt was not admitted by the provider.");
        }
        return;
      }

      const pty = requireSessionPty(session);
      // Terminal skills fallback: skill segments the CLI can't resolve natively
      // become short path-hint text before the prompt is typed into the PTY.
      const terminalSegments = await this.resolveTerminalSkillSegments(session, effectiveSegments);
      // Workspace-sandboxed agents (e.g. Command Code) can't read attachments that
      // live outside the project, so copy them in and re-format with the new paths.
      // localizeWorkspaceAttachments returns the same array when it's a no-op, so
      // reuse the already-formatted prompt unless paths actually changed.
      const ptySegments = await this.localizeWorkspaceAttachments(session, terminalSegments);
      const ptyPrompt =
        ptySegments === effectiveSegments
          ? prompt
          : this.formatSegmentsForPrompt(session, ptySegments, payload.prompt);
      this.executionControl.assertUnowned(payload.threadId);
      if ((session.stopGeneration ?? 0) !== admissionStopGeneration)
        throw new Error("Thread was stopped before the prompt was delivered.");
      const grant = grantCrossHostPrompt(this.options, session.threadId, turn);
      const staged = grant ? await grant : undefined;
      if (
        staged &&
        (!this.isCurrentSession(session) ||
          (session.stopGeneration ?? 0) !== admissionStopGeneration)
      ) {
        await this.options.revokeCrossHostThreadReads!(session.threadId, staged.grantId);
        throw new Error("Thread was stopped before the prompt was delivered.");
      }
      const isCurrentDelivery = () =>
        this.isCurrentSession(session) &&
        (session.stopGeneration ?? 0) === admissionStopGeneration &&
        stopFence.generation === requestStopGeneration;
      try {
        await writeSubmittedPrompt(
          pty,
          session.adapter.buildDirectInput?.(
            ptyPrompt,
            ptySegments,
            session.config,
            session.projectLocation,
          ) ?? [ptyPrompt, "\r"],
          session.projectLocation,
          isCurrentDelivery,
        );
      } catch (error) {
        if (staged)
          await this.options.revokeCrossHostThreadReads!(session.threadId, staged.grantId);
        throw error;
      }
      if (staged) this.options.activateCrossHostThreadReads!(session.threadId, staged.grantId);

      // Optimistic working edge for CLI-hook agents with no turn-START event
      // (Command Code): show `working` the instant the prompt is sent. Gated on
      // `cliHookEnvInjected` so the authoritative `Stop` hook is guaranteed wired
      // to return the thread to idle — never strands it in `working`.
      if (session.adapter.optimisticWorkingOnSubmit && session.cliHookEnvInjected) {
        this.outputPipeline.updateState(session, "working", "working");
      }

      await sleep(300);
      if (
        this.isCurrentSession(session) &&
        (session.stopGeneration ?? 0) === admissionStopGeneration &&
        session.prevChunk.includes("[Pasted text")
      ) {
        pty.write("\r");
      }
    } catch (error) {
      this.followUpQueue.directInputFailed(payload.threadId);
      throw error;
    } finally {
      directInput.release();
      admission.resolve();
      if (this.directInputAdmissions.get(payload.threadId) === admission.promise)
        this.directInputAdmissions.delete(payload.threadId);
      stopFence.active -= 1;
      if (stopFence.active === 0 && this.inputStopGenerations.get(payload.threadId) === stopFence)
        this.inputStopGenerations.delete(payload.threadId);
    }
  }

  async interruptThread(payload: { threadId: string }): Promise<void> {
    const stopFence = this.inputStopGenerations.get(payload.threadId);
    if (stopFence) stopFence.generation += 1;
    // Stop is an explicit queue pause, not an implicit drain trigger. Set the
    // gate before looking up the session so a Stop racing startup or a queued
    // receipt cannot slip through.
    this.followUpQueue.pauseThread(payload.threadId);
    // Stop reaches every live crossagent run even when the parent session is
    // already gone or still starting, so cancel before the early returns below.
    // Start it synchronously and await only after the parent path is underway:
    // a slow child teardown must not delay the parent's own Stop, but its real
    // failure still reaches the caller. Close keeps its own evicting
    // `cancelAll` path.
    const crossagentInterrupt = this.options.crossagentMcp?.interrupt(payload.threadId);
    const session = this.sessions.get(payload.threadId);
    this.spawnPipeline.cancelPendingPromptAdmission(payload.threadId);
    if (session) this.structuredTurnQueue.cancelPendingStarts(session);
    if (!session) {
      if (this.startLocks.has(payload.threadId)) {
        this.pendingStartInterrupts.add(payload.threadId);
        this.pendingStartAborts.add(payload.threadId);
        this.rememberRemovedThread(payload.threadId);
        this.options.emit({
          type: "thread-state",
          threadId: payload.threadId,
          status: "idle",
          attention: "none",
          canResumeWithConfig: false,
          forceCloseActiveTurn: true,
          // Stop is the user deciding this turn is over: nothing to resume.
          interruptedTurn: null,
        });
        await crossagentInterrupt;
        return;
      }
      // Interrupt is idempotent "ensure this thread is not running". With no
      // session there is nothing to stop, so emit the settled state instead of
      // failing — this is the lever that unsticks a row whose session died
      // while its persisted status still says `working`.
      this.options.emit({
        type: "thread-state",
        threadId: payload.threadId,
        status: "inactive",
        attention: "none",
        canResumeWithConfig: false,
        forceCloseActiveTurn: true,
        interruptedTurn: null,
      });
      await crossagentInterrupt;
      return;
    }
    // A Stop can land after the turn already failed (a phone sent it late),
    // and a provider can report a failure while it winds down. Neither may
    // offer to resume a turn the user chose to end; a session that has not
    // said either yet retires the host's kept marker too.
    session.turnStopRequested = true;
    // Stop retires any staged replacement rather than letting it open the next
    // turn after the interrupted one. The provider is told this is a user Stop
    // so it can drop Stop-only queued work (for example a queued goal) too.
    this.steerCoordinator.clearPendingSteerSlot(session);
    if (session.presentationMode === "gui" || session.interruptedTurn !== null) {
      session.interruptedTurn = null;
      this.outputPipeline.emitState(session);
    }
    // Both run concurrently: provider interruption is not held behind child
    // cleanup, and every rejection is observed before reporting the first.
    const outcomes = await Promise.allSettled([
      crossagentInterrupt,
      this.structuredInterruptWatchdog.interruptStructuredTurn(session, "user-stop"),
    ]);
    const failure = outcomes.find(
      (outcome): outcome is PromiseRejectedResult => outcome.status === "rejected",
    );
    if (failure) throw toError(failure.reason);
  }

  async controlThreadGoal(payload: ControlThreadGoalPayload): Promise<void> {
    this.executionControl.assertUnowned(payload.threadId);
    const { threadId, ...control } = payload;
    const session = this.requireSession(threadId);
    if (session.structuredSession?.controlGoal) {
      await session.structuredSession.controlGoal(control);
      return;
    }
    if (control.action === "pause" && session.adapter.goalPauseInterruptsTurn) {
      await this.interruptThread({ threadId });
      return;
    }
    const prompt = session.adapter.buildGoalControlPrompt?.(control);
    if (!prompt) throw new Error(`${session.adapter.label} does not support this goal control.`);
    await this.sendThreadInput({ threadId, prompt, config: session.config });
  }

  listThreadSessionActions(payload: ListThreadSessionActionsPayload) {
    return listSessionActions(this.sessions.get(payload.threadId));
  }

  invokeThreadSessionAction(payload: InvokeThreadSessionActionPayload) {
    this.executionControl.assertUnowned(payload.threadId);
    return invokeSessionAction(() => this.sessions.get(payload.threadId), payload);
  }

  async connectThreadVoice(payload: ConnectThreadVoicePayload): Promise<ConnectThreadVoiceResult> {
    this.executionControl.assertUnowned(payload.threadId);
    const session = this.requireSession(payload.threadId);
    if (
      session.status !== "idle" ||
      session.presentationMode !== "gui" ||
      !session.structuredSession?.connectVoice
    ) {
      throw new Error(msg("voice.unavailable"));
    }
    const config = applyHomeScopePermissions(
      effectiveProjectLocation(session),
      retainThreadToolOverrides(payload.config, session.config),
      session.adapter.capabilities,
    );
    assertWorkspaceLiveConfig(session, config);
    session.config = config;
    return session.structuredSession.connectVoice({
      connectionId: payload.connectionId,
      offerSdp: payload.offerSdp,
      config,
    });
  }

  async disconnectThreadVoice(payload: DisconnectThreadVoicePayload): Promise<void> {
    await this.sessions
      .get(payload.threadId)
      ?.structuredSession?.disconnectVoice?.(payload.connectionId);
  }

  async rollbackThreadConversation(payload: RollbackThreadConversationPayload): Promise<void> {
    this.executionControl.assertUnowned(payload.threadId);
    if (payload.numTurns === 0) return;
    const session = this.requireSession(payload.threadId);
    this.assertRevertIdle(session);
    if (!session.structuredSession?.rollbackThread) {
      throw new Error(`${session.adapter.label} does not support checkpoint rollback.`);
    }

    const history = payload.config
      ? await session.structuredSession.rollbackThread(payload.numTurns, payload.config)
      : await session.structuredSession.rollbackThread(payload.numTurns);
    this.adoptRevertedSession(session, history);
  }

  /**
   * WS2 stage 3: freeze an absolute provider revert target without mutating
   * anything. The backend journals the returned anchor before its restore
   * side effect; sessions whose structured provider lacks the hook reject
   * here, which the backend treats as the anchor-unsupported fallback path.
   */
  async createRevertAnchor(
    payload: CreateRevertAnchorPayload,
  ): Promise<{ anchor: ProviderRevertAnchor }> {
    this.executionControl.assertUnowned(payload.threadId);
    const session = this.requireSession(payload.threadId);
    this.assertRevertIdle(session);
    const structured = session.structuredSession;
    if (!structured?.createRevertAnchor) {
      throw new Error(`${session.adapter.label} does not support revert anchors.`);
    }
    const anchor = payload.config
      ? await structured.createRevertAnchor(payload.numTurns, payload.config)
      : await structured.createRevertAnchor(payload.numTurns);
    return { anchor };
  }

  /** Restores to a previously journaled anchor; idempotent by contract. */
  async restoreToRevertAnchor(payload: RestoreToRevertAnchorPayload): Promise<void> {
    this.executionControl.assertUnowned(payload.threadId);
    const session = this.requireSession(payload.threadId);
    this.assertRevertIdle(session);
    const structured = session.structuredSession;
    if (!structured?.restoreToRevertAnchor) {
      throw new Error(`${session.adapter.label} does not support revert anchors.`);
    }
    const history = payload.config
      ? await structured.restoreToRevertAnchor(payload.anchor, payload.config)
      : await structured.restoreToRevertAnchor(payload.anchor);
    this.adoptRevertedSession(session, history);
  }

  private assertRevertIdle(session: SessionRuntime): void {
    if (session.status === "working") {
      throw new Error("Cannot roll back a thread while the agent is working.");
    }
  }

  /** Mirrors a provider-side fork/rewind into the session's resume metadata. */
  private adoptRevertedSession(
    session: SessionRuntime,
    history: { providerSessionId?: string },
  ): void {
    const previousSessionId = session.sessionRef?.providerSessionId;
    if (
      history.providerSessionId &&
      history.providerSessionId !== session.sessionRef?.providerSessionId
    ) {
      session.sessionRef = createKnownSessionRef(history.providerSessionId);
      session.canResumeWithConfig = true;
      this.indexSessionRef(session, previousSessionId);
      this.outputPipeline.emitState(session);
    }
  }

  async writeTerminal(payload: WriteTerminalPayload): Promise<void> {
    this.executionControl.assertUnowned(payload.threadId);
    const shell = this.shellSessions.get(payload.threadId);
    if (shell) {
      shell.pty.write(payload.data);
      return;
    }
    const session = this.sessions.get(payload.threadId);
    if (!session) {
      if (this.recentlyRemovedThreadIds.has(payload.threadId)) return;
      throw new Error(`Unknown thread session: ${payload.threadId}`);
    }
    requireSessionPty(session).write(payload.data);
    this.maybeArmUserInterruptRecovery(session, payload.data);
  }

  /**
   * Type a prompt into a terminal-native thread's PTY input line WITHOUT
   * submitting it. Mirrors the segment formatting of {@link sendThreadInput}'s
   * PTY path (WSL rewrite + adapter `formatPromptSegments`) but collapses the
   * result to a single line and omits the trailing carriage return, so the text
   * lands in the agent's input line for the user to review/extend before they
   * press Enter. Used to route a browser element-picker selection straight to a
   * CLI agent. Rejects for structured (server / GUI) threads, which own input
   * through their session rather than a PTY input line.
   */
  async stageThreadInput(payload: StageThreadInputPayload): Promise<void> {
    this.executionControl.assertUnowned(payload.threadId);
    const session = this.requireSession(payload.threadId);
    if (session.status === "inactive" || session.status === "launching") {
      throw new Error("This thread is not ready to receive terminal input yet.");
    }
    const usesStructuredFlow =
      session.adapter.capabilities.liveInputMode === "server" || session.presentationMode === "gui";
    if (usesStructuredFlow) {
      throw new Error("stageThreadInput is only supported for terminal-native threads.");
    }
    requireThreadMentionTools(session, payload.segments);
    const mentionSegments = payload.segments
      ? resolveThreadMentionSegments(payload.segments)
      : undefined;
    const wslSegments = mentionSegments
      ? await rewriteSegmentsForWsl(mentionSegments, session.projectLocation, {
          preserveImageAttachments: false,
        })
      : undefined;
    const policySegments = await this.filterPluginSkillSegments(session, wslSegments);
    const effectiveSegments = await this.localizeWorkspaceAttachments(session, policySegments);
    const formatted = this.formatSegmentsForPrompt(session, effectiveSegments, payload.prompt);
    // Collapse newlines so a raw PTY write cannot accidentally submit the line
    // (a bare \n reads as Enter to most shells/TUIs); the user submits manually.
    const singleLine = formatted.replace(/\s*\r?\n\s*/g, " ").trim();
    if (!singleLine) return;
    this.executionControl.assertUnowned(payload.threadId);
    requireSessionPty(session).write(singleLine);
  }

  /** Renders prompt segments to text via the adapter (or the default), falling
   * back to `fallbackPrompt` when there are no segments. */
  private formatSegmentsForPrompt(
    session: SessionRuntime,
    segments: PromptSegment[] | undefined,
    fallbackPrompt: string,
  ): string {
    return segments && segments.length > 0
      ? (session.adapter.formatPromptSegments?.(segments) ?? defaultFormatPromptSegments(segments))
      : fallbackPrompt;
  }

  /** Enforce current plugin skill policy before a segment reaches a provider. */
  private async filterPluginSkillSegments(
    session: SessionRuntime,
    segments: PromptSegment[] | undefined,
  ): Promise<PromptSegment[] | undefined> {
    if (!segments?.some((segment) => segment.kind === "skill")) return segments;
    const pluginOverrides = resolveLaunchPluginOverrides(
      session.mcpLaunchSnapshot.projectPluginOverrides,
      session.config.pluginOverrides,
    );
    if (
      !session.nativePlugins?.length &&
      segments.some((segment) => segment.kind === "skill" && segment.pluginId)
    ) {
      const contributions = await this.options.resolvePluginLaunchContributions?.(
        session.projectLocation,
        session.agentKind,
        {
          includeExternalServers: false,
          nativePluginAdapter: session.adapter,
          ...(pluginOverrides ? { pluginOverrides } : {}),
        },
      );
      if (contributions) session.nativePlugins = contributions.nativePlugins;
    }
    return (
      (await this.options.filterPluginSkillSegments?.({
        ...(pluginOverrides ? { pluginOverrides } : {}),
        agentKind: session.agentKind,
        projectLocation: session.projectLocation,
        ...(session.presentationMode
          ? { presentationMode: session.presentationMode }
          : { presentationMode: session.adapter.capabilities.presentationMode }),
        ...(session.nativePlugins ? { nativePlugins: session.nativePlugins } : {}),
        segments,
      })) ?? segments
    );
  }

  /** Portable-skills fallback for a structured turn (see managerOptions). */
  private async resolveSkillTurnInjection(
    session: SessionRuntime,
    segments: readonly PromptSegment[] | undefined,
  ): Promise<string | undefined> {
    if (!segments?.some((segment) => segment.kind === "skill")) return undefined;
    return this.options.buildSkillTurnInjection?.({
      agentKind: session.agentKind,
      projectLocation: session.projectLocation,
      ...(session.nativePlugins ? { nativePlugins: session.nativePlugins } : {}),
      segments,
    });
  }

  /** Portable-skills fallback for a terminal (PTY) prompt (see managerOptions).
   * Returns the input array unchanged when no rewrite applies, so callers can
   * cheaply detect "nothing changed" by identity. */
  private async resolveTerminalSkillSegments(
    session: SessionRuntime,
    segments: PromptSegment[] | undefined,
  ): Promise<PromptSegment[] | undefined> {
    if (!segments?.some((segment) => segment.kind === "skill")) return segments;
    return (
      (await this.options.rewriteTerminalSkillSegments?.({
        agentKind: session.agentKind,
        projectLocation: session.projectLocation,
        ...(session.nativePlugins ? { nativePlugins: session.nativePlugins } : {}),
        segments,
      })) ?? segments
    );
  }

  /**
   * Copies attachments into the workspace for adapters that can only read files
   * inside their working directory (`requiresWorkspaceLocalAttachments`, e.g.
   * Command Code). No-op for other adapters and for WSL sessions (whose
   * attachments are handled by {@link rewriteSegmentsForWsl}).
   */
  private async localizeWorkspaceAttachments(
    session: SessionRuntime,
    segments: PromptSegment[] | undefined,
  ): Promise<PromptSegment[] | undefined> {
    if (!segments || segments.length === 0) return segments;
    if (!session.adapter.capabilities.requiresWorkspaceLocalAttachments) return segments;
    if (session.projectLocation.kind === "wsl") return segments;
    return rewriteSegmentsForWorkspace(segments, session.projectLocation.path);
  }

  /**
   * Fallback for Claude's hook-gap around user interrupts: arm a grace timer
   * when the user presses Esc / Ctrl+C while hooks are active and the session
   * is in a busy status. If no hook event flips state within the grace window
   * (it won't, for plain-text interrupts or permission-dialog dismiss), treat
   * it as a local idle transition. Hook-driven state changes cancel the timer
   * from `applyCliHookPluginState`.
   */
  private maybeArmUserInterruptRecovery(session: SessionRuntime, data: string): void {
    if (!session.hasCliHookPluginActivity) return;
    if (!isInterruptibleBusyStatus(session.status)) return;
    if (!isUserInterruptKeystroke(data)) return;

    if (session.userInterruptRecoveryTimer) {
      clearTimeout(session.userInterruptRecoveryTimer);
    }
    session.userInterruptRecoveryTimer = setTimeout(() => {
      session.userInterruptRecoveryTimer = undefined;
      if (!session.hasCliHookPluginActivity) return;
      if (!isInterruptibleBusyStatus(session.status)) return;
      this.outputPipeline.applyCliHookPluginState(session, {
        status: "idle",
        attention: "none",
      });
    }, USER_INTERRUPT_RECOVERY_GRACE_MS);
  }

  async resizeTerminal(payload: ResizeTerminalPayload): Promise<void> {
    const shell = this.shellSessions.get(payload.threadId);
    if (shell) {
      this.ptyLifecycle.resize(shell, payload.cols, payload.rows);
      return;
    }
    const session = this.sessions.get(payload.threadId);
    if (!session) {
      return;
    }
    session.terminalSize = { cols: payload.cols, rows: payload.rows };
    this.ptyLifecycle.resize(session, payload.cols, payload.rows);
  }

  /**
   * Stage the user's steer message and fire the cancel notification. The
   * renderer calls this when submit-while-working happens on a GUI thread.
   * Drain is automatic on cancelled-stopReason via `maybeDrainPendingSteer`.
   */
  async setPendingSteer(
    payload: SetPendingSteerPayload,
    options?: SteerSubmissionOptions,
  ): Promise<void> {
    this.executionControl.assertUnowned(payload.threadId);
    const stopFence = this.inputStopGenerations.get(payload.threadId) ?? {
      generation: 0,
      active: 0,
    };
    stopFence.active += 1;
    this.inputStopGenerations.set(payload.threadId, stopFence);
    const requestStopGeneration = stopFence.generation;
    const previousAdmission = this.directInputAdmissions.get(payload.threadId);
    const admission = Promise.withResolvers<void>();
    this.directInputAdmissions.set(payload.threadId, admission.promise);
    const releaseAdmission = () => {
      admission.resolve();
      if (this.directInputAdmissions.get(payload.threadId) === admission.promise)
        this.directInputAdmissions.delete(payload.threadId);
    };
    const initialSession = this.sessions.get(payload.threadId);
    const initialStopGeneration = initialSession?.stopGeneration ?? 0;
    const directInput = this.followUpQueue.beginDirectInput(payload.threadId);
    let targetSession: SessionRuntime | undefined;
    let admittedSession: SessionRuntime | undefined;
    try {
      if (previousAdmission) await previousAdmission;
      // A provider switch/reconnect can leave the old SessionRuntime in the
      // map while its replacement owns the serialized start lock. Wait before
      // preparing or admitting input so a late rejection cannot reset the new
      // session's direct barrier.
      await this.waitForPendingStart(payload.threadId);
      // A queued turn can have invoked startTurn while the provider still
      // reports idle. Steer must join that admission edge before it selects a
      // submission path, otherwise it can evict the active queue owner and
      // overlap the provider setup.
      await this.followUpQueue.waitForQueuedTurnAdmission(payload.threadId);
      // A fallback steer has the same asynchronous admission window after its
      // startTurn is invoked. Wait for its canonical start before replacing or
      // steering the session again.
      await this.steerCoordinator.waitForPendingSteerAdmission(payload.threadId);
      const session = await this.findSessionAfterPendingStart(payload.threadId);
      if (!session) {
        throw new Error(`Unknown thread session: ${payload.threadId}`);
      }
      targetSession = session;
      await Promise.all([...(session.pendingPromptAdmissions ?? [])].map((item) => item.promise));
      if (stopFence.generation !== requestStopGeneration)
        throw new Error("Thread was stopped before the steer was delivered.");
      if (!this.isCurrentSession(session)) return this.setPendingSteer(payload, options);
      if (initialSession === session && (session.stopGeneration ?? 0) !== initialStopGeneration)
        throw new Error("Thread was stopped before the steer was delivered.");
      const stopGeneration = session.stopGeneration ?? 0;

      let segments: PromptSegment[] | undefined;
      if (payload.segments !== undefined) {
        requireThreadMentionTools(session, payload.segments);
        const mentionSegments = resolveThreadMentionSegments(payload.segments);
        segments = await this.filterPluginSkillSegments(session, mentionSegments);
      }

      // Preparation above may have crossed a provider replacement. Re-check
      // both the map identity and the lock before touching the old session.
      await this.waitForPendingStart(payload.threadId);
      if (stopFence.generation !== requestStopGeneration)
        throw new Error("Thread was stopped before the steer was delivered.");
      if (!this.isCurrentSession(session) || this.startLocks.has(payload.threadId)) {
        return this.setPendingSteer(payload, options);
      }
      if ((session.stopGeneration ?? 0) !== stopGeneration)
        throw new Error("Thread was stopped before the steer was delivered.");
      this.executionControl.assertUnowned(payload.threadId);

      const effectiveConfig = applyHomeScopePermissions(
        effectiveProjectLocation(session),
        retainThreadToolOverrides(payload.config, session.config),
        session.adapter.capabilities,
      );
      assertWorkspaceLiveConfig(session, effectiveConfig);
      session.config = effectiveConfig;
      admittedSession = session;
      directInput.markStarted(session);
      await this.steerCoordinator.setPendingSteer(
        session,
        {
          ...payload,
          config: effectiveConfig,
          ...(segments ? { segments } : {}),
          ...(payload.segments ? { displaySegments: payload.segments } : {}),
        },
        { ...options, onPendingSteerStaged: releaseAdmission },
      );
    } catch (error) {
      // An old session can reject after a replacement is already current.
      // Never clear/pause the replacement's direct lifecycle in that case.
      if (!targetSession || this.isCurrentSession(admittedSession ?? targetSession)) {
        this.followUpQueue.directInputFailed(payload.threadId);
      }
      throw error;
    } finally {
      directInput.release();
      releaseAdmission();
      stopFence.active -= 1;
      if (stopFence.active === 0 && this.inputStopGenerations.get(payload.threadId) === stopFence)
        this.inputStopGenerations.delete(payload.threadId);
    }
  }

  /**
   * User aborted the steer (clicked the X on the strip). Clear the slot
   * without firing a new prompt. The cancel notification we already sent
   * still completes — the agent just stops without a replacement.
   */
  async clearPendingSteer(payload: ClearPendingSteerPayload): Promise<void> {
    this.executionControl.assertUnowned(payload.threadId);
    const session = this.requireSession(payload.threadId);
    this.steerCoordinator.clearPendingSteerSlot(session);
    this.followUpQueue.cancelDirectInput(session);
  }

  async closeThread(payload: CloseThreadPayload): Promise<void> {
    await this.retireThreadRuntime(payload);
  }

  /**
   * Confirmed-retirement close: `confirmed` is true only when a live runtime
   * existed and every owned process effect was observed retired (or when there
   * was nothing live to retire). A retained/unconfirmed retirement reports
   * false and keeps its execution slot counted — destructive host policy must
   * not delete the row in that case.
   */
  async closeThreadConfirmed(payload: CloseThreadPayload): Promise<CloseThreadConfirmedResult> {
    const threadId = payload.threadId;
    const pending = this.startLocks.get(threadId);
    if (!pending) return this.retireThreadRuntime(payload);

    this.pendingStartAborts.add(threadId);
    this.rememberRemovedThread(threadId);
    const run = pending.then(async (): Promise<CloseThreadConfirmedResult> => {
      // Join the captured start only. waitForPendingStart follows replacement
      // entries, which would wait on our own barrier here. Ordinary close is
      // deliberately non-joining: startThreadInner calls it under this lock.
      // The start has already attempted cleanup; observe retained custody
      // without issuing a speculative second disposal after failure/timeout.
      if (
        this.sessionRetirement.hasAbandoned("agent-session", threadId) ||
        this.retiringSessions.has(threadId)
      ) {
        return { confirmed: false };
      }
      // Publication can win the abort race. Retire that runtime under the
      // same exclusion, never a later same-id successor. An absent runtime
      // must not re-enter the ordinary pending-start cancellation branch.
      if (!this.sessions.has(threadId)) return { confirmed: true };
      try {
        return await this.retireThreadRuntime(payload);
      } catch {
        return { confirmed: false };
      }
    });
    const lock = run.then(
      () => undefined,
      () => undefined,
    );
    this.startLocks.set(threadId, lock);
    try {
      return await run;
    } finally {
      this.releaseStartLock(threadId, lock);
    }
  }

  private async retireLiveShell(shell: ShellSessionRuntime): Promise<boolean> {
    const { shellId } = shell;
    shell.ignoreExit = true;
    this.shellSessions.delete(shellId);
    this.clearRetainedShellSnapshot(shellId);
    this.rememberRemovedThread(shellId);
    this.retiringShells.set(shellId, shell);
    const confirmed = await this.sessionRetirement.retireShellSession(shell);
    if (confirmed) {
      if (this.retiringShells.get(shellId) === shell) this.retiringShells.delete(shellId);
    } else {
      // The retiring shell keeps its lease until exit or a confirmed retry.
      console.warn(
        `[supervisor] shell ${shellId} retirement was not confirmed; its execution slot stays counted.`,
      );
    }
    return confirmed;
  }

  private async retireThreadRuntime(
    payload: CloseThreadPayload,
    options: { replacement?: boolean } = {},
  ): Promise<CloseThreadConfirmedResult> {
    this.options.emit({ type: "cross-host-thread-grants-retired", threadId: payload.threadId });
    const shell = this.shellSessions.get(payload.threadId);
    if (shell) {
      return { confirmed: await this.retireLiveShell(shell) };
    }

    const existing = this.sessions.get(payload.threadId);
    if (!existing) {
      let confirmed = true;
      // The pipeline may await workspace resolution under its own start lock.
      // Its replacement close must not cancel that same launch. External close
      // still aborts it, and confirmed close joins the unchanged custody barrier.
      if (!options.replacement && this.startLocks.has(payload.threadId)) {
        this.pendingStartAborts.add(payload.threadId);
        this.rememberRemovedThread(payload.threadId);
        // Ordinary close requests cancellation without joining (the pipeline
        // calls it internally). Cancellation alone is never confirmation.
        return { confirmed: false };
      }
      if (this.options.mcpApps) await this.options.mcpApps.releaseThread(payload.threadId);
      // Custody retained by an earlier failed retirement/abandonment: a close
      // retry joins and retries it instead of silently giving up. The sync
      // guards keep the common no-session close free of an await.
      if (this.sessionRetirement.hasAbandoned("agent-session", payload.threadId)) {
        try {
          await this.sessionRetirement.retryAbandoned("agent-session", payload.threadId);
        } catch (error) {
          console.warn(`[supervisor] thread ${payload.threadId} cleanup retry failed:`, error);
          confirmed = false;
        }
      }
      if (this.retiringSessions.has(payload.threadId)) {
        try {
          await this.retryRetainedSession(payload.threadId);
        } catch (error) {
          console.warn(`[supervisor] thread ${payload.threadId} retirement retry failed:`, error);
          confirmed = false;
        }
      }
      return { confirmed };
    }

    // A retired session reports nothing more, so anything it leaves open
    // would strand as running in storage and in every client. Close its turn
    // locally first — the close-out the Stop watchdog and a provider switch
    // apply — while its events are still admitted.
    existing.structuredSession?.forceCompleteTurn?.();
    // Cancel delegated Crossagents runs while the session is still registered:
    // their settle rows go through appendSubagentRuntimeEvent, which drops
    // events for a thread without a session, so cancelling after the delete
    // left every run (e.g. one abandoned by a lead handoff) running forever.
    this.options.crossagentMcp?.cancelAll(payload.threadId);
    this.runtimeEventRouter.flush();
    fenceSessionForRetirement(existing, this.outputPipeline);
    this.rememberRemovedThread(payload.threadId);
    this.steerCoordinator.onSessionClosing(existing);
    this.followUpQueue.onSessionClosing(payload.threadId, existing);
    // Final state before the session disappears: without it a working thread
    // freezes at `working` in the DB and in every renderer, with nothing left
    // running to ever move it.
    this.outputPipeline.updateState(existing, "inactive", "none", undefined, {
      forceCloseActiveTurn: true,
    });
    this.sessions.delete(payload.threadId);
    this.canonicalOverflowStopped.delete(payload.threadId);
    if (existing.sessionRef?.providerSessionId) {
      this.sessionsBySessionId.delete(existing.sessionRef.providerSessionId);
    }
    this.runtimeEventRouter.clearAllForThread(payload.threadId);
    this.options.crossagentMcp?.unregister(payload.threadId);
    if (this.options.mcpApps) await this.options.mcpApps.releaseThread(payload.threadId);
    const outcome = await this.sessionRetirement.retireAgentSession(existing);
    if (outcome.confirmed) {
      this.retiringSessions.delete(payload.threadId);
    } else {
      // Keep the session (handle/lease/pending disposal) reachable so a later
      // close/start/shutdown retry can join it; capacity stays counted.
      this.retiringSessions.set(payload.threadId, existing);
      console.warn(
        `[supervisor] thread ${payload.threadId} retirement was not confirmed; its execution slot stays counted.`,
      );
    }
    if (outcome.error) {
      throw toError(outcome.error);
    }
    return { confirmed: outcome.confirmed };
  }

  async startShell(payload: StartShellPayload): Promise<void> {
    this.executionControl.assertUnowned(payload.shellId);
    if (process.platform === "win32" && payload.projectLocation.kind === "windows") {
      await this.options.prepareWindowsShellResolution?.();
    }
    this.recentlyRemovedThreadIds.delete(payload.shellId);
    // Id reuse must not append old retained bytes to a new generation.
    this.clearRetainedShellSnapshot(payload.shellId);
    // A same-id shell whose close was never confirmed is joined/retried
    // before a new reservation: a later start retry finishes the old kill.
    if (
      this.retiringShells.has(payload.shellId) &&
      !(await this.retryRetainedShell(payload.shellId))
    ) {
      throw new Error(
        `Shell ${payload.shellId} did not confirm exit; refusing to start a replacement.`,
      );
    }
    const existing = this.shellSessions.get(payload.shellId);
    this.executionControl.assertUnowned(payload.shellId);
    // Admit before touching a same-id predecessor. A full class refuses here,
    // leaving a live shell untouched.
    const resourceLease = acquireOrHandoff(this.hostResourceAdmission, existing?.resourceLease, {
      resourceClass: "terminal-shell",
      key: payload.shellId,
    });
    if (existing) {
      // Replacement gate: the successor must not start until the predecessor's
      // exit is observed. An unconfirmed kill retains the slot and refuses the
      // replacement instead of running two shells under one id.
      existing.ignoreExit = true;
      const confirmed = await this.sessionRetirement.retireShellSession(existing);
      if (!confirmed) {
        resourceLease.cancel();
        throw new Error(
          `Shell ${payload.shellId} did not confirm exit; refusing to start a replacement.`,
        );
      }
      if (this.shellSessions.get(payload.shellId) === existing) {
        this.shellSessions.delete(payload.shellId);
      }
    }

    const windowsShell =
      process.platform === "win32" && payload.projectLocation.kind === "windows"
        ? this.options.resolveWindowsShell(
            payload.windowsShellRuntime === "powershell" ? "powershell" : "preferred",
          )
        : { shell: "", kind: "cmd" as const, args: [] };
    const shellCommand = buildShellCommand(payload.projectLocation, windowsShell, {
      startInHome: payload.startInHome === true,
    });
    const terminalEnv = await resolveTerminalColorEnvAsync(payload.projectLocation);
    this.options.emit({ type: "thread-reset", threadId: payload.shellId });

    // The PTY bridge expects every env value to be a string. process.env
    // is typed `Record<string, string | undefined>` and spreading can carry
    // undefined holes that surface as opaque "posix_spawnp failed" errors.
    const shellEnv: Record<string, string> = {
      ...sanitizedProcessEnv,
      ...terminalEnv,
    };
    if (payload.projectLocation.kind === "wsl") {
      const existingWslEnv = process.env.WSLENV ?? "";
      const wslEnvNames = new Set(
        existingWslEnv.split(":").map((value) => value.replace(/\/.*/, "")),
      );
      const missingNames = Object.keys(terminalEnv).filter((name) => !wslEnvNames.has(name));
      if (missingNames.length > 0) {
        shellEnv.WSLENV = [...(existingWslEnv ? [existingWslEnv] : []), ...missingNames].join(":");
      }
    } else {
      // A new native shell (terminal tab or the login/install overlay) should
      // see the same PATH a freshly-opened PowerShell would, not the
      // supervisor's launch-time snapshot. Re-read the registry-backed PATH at
      // spawn time so a CLI installed after launch (e.g. just-installed `grok`)
      // is on PATH without an app restart. Only `Path`/`PATH` are touched to
      // avoid reintroducing the undefined-value holes a raw process.env spread
      // would carry.
      const refreshedPath = getRefreshedWindowsPath();
      if (refreshedPath) {
        shellEnv.Path = refreshedPath;
        shellEnv.PATH = refreshedPath;
      }
    }

    // Start the PTY at the renderer-reported xterm size so the shell's first
    // output (Node deprecation warnings, dev server banners, etc.) wraps to
    // the actual viewport — those lines are emitted before any resize IPC
    // can land, and xterm never reflows pre-wrapped scrollback. Fall back to
    // 120×30 only if the renderer hasn't measured yet.
    let pty;
    try {
      const createPty: TerminalPtyFactory =
        this.options.createPty ?? ((file, args, options) => spawnExecdPty(file, args, options));
      pty = createPty(
        shellCommand.command,
        shellCommand.args,
        {
          name: process.platform === "win32" ? "xterm-color" : terminalEnv.TERM,
          cols: payload.initialSize?.cols ?? 120,
          rows: payload.initialSize?.rows ?? 30,
          ...(shellCommand.cwd ? { cwd: shellCommand.cwd } : {}),
          env: shellEnv,
        },
        payload.projectLocation,
        false,
      );
    } catch (error) {
      resourceLease.cancel();
      throw new Error(describeSpawnFailure("shell", shellCommand, shellEnv, error), {
        cause: error,
      });
    }

    const session: ShellSessionRuntime = {
      instanceId: randomUUID(),
      shellId: payload.shellId,
      pty,
      resourceLease,
      projectLocation: payload.projectLocation,
      outputLength: 0,
      outputTranscript: new TranscriptBuffer(200_000),
      ...(payload.worktreePath ? { worktreePath: payload.worktreePath } : {}),
      ...(payload.startInHome ? { startInHome: true } : {}),
    };

    this.shellSessions.set(payload.shellId, session);
    this.ptyLifecycle.track(session);
    pty.onData((data) => {
      if (this.shellSessions.get(payload.shellId)?.instanceId !== session.instanceId) {
        return;
      }
      const fromCursor = session.outputLength;
      const columns = knownTerminalColumns(pty.cols);
      session.outputLength += data.length;
      session.outputTranscript.append(data, { fromCursor, columns });
      if (this.options.isDev) {
        this.logWriter.append(this.resolveLogPath(payload.shellId.replace(/:/g, "_")), data);
      }
      this.options.emit({
        type: "thread-output",
        threadId: payload.shellId,
        data,
        outputLength: session.outputLength,
        terminalInstanceId: session.instanceId,
        ...(columns !== null ? { terminalColumns: columns } : {}),
      });
    });

    pty.onExit(({ exitCode }) => {
      this.ptyLifecycle.resolveExit(session);
      // Exit is the only release signal; a late predecessor exit is
      // instance-keyed, so it can neither free nor evict its successor.
      session.resourceLease?.confirmExit();
      if (this.retiringShells.get(payload.shellId) === session) {
        this.retiringShells.delete(payload.shellId);
      }
      if (session.ignoreExit) {
        this.reportWorkspaceShellClose(session, exitCode ?? null);
        return;
      }
      if (this.shellSessions.get(payload.shellId)?.instanceId !== session.instanceId) {
        return;
      }
      this.retainExitedShellSnapshot(session);
      this.shellSessions.delete(payload.shellId);
      this.rememberRemovedThread(payload.shellId);
      this.options.emit({
        type: "thread-exited",
        threadId: payload.shellId,
        exitCode: exitCode ?? null,
      });
    });

    resourceLease.activate();
  }

  async resolveThreadServerRequest(payload: ResolveThreadServerRequestPayload): Promise<void> {
    this.executionControl.assertUnowned(payload.threadId);
    return this.resolveOwnedThreadServerRequest(payload);
  }

  appThreadRequests({ input }: AppThreadRequestsPayload) {
    this.executionControl.assertUnowned(input.threadId);
    const current = this.sessions.get(input.threadId);
    const session = current?.ignoreExit ? undefined : current;
    return this.liveRequests.run(
      session?.structuredSession,
      input,
      session && this.forwardedRequestHandles.get(session),
    );
  }

  private async resolveOwnedThreadServerRequest(
    payload: ResolveThreadServerRequestPayload,
  ): Promise<void> {
    // Forwarded subagent requests carry a run-namespaced id; route them to the
    // owning child handle first and only fall through to the parent session
    // when the id isn't a subagent request.
    const parent = this.sessions.get(payload.threadId);
    const forwardedHandle = parent && this.forwardedRequestHandles.get(parent);
    if (
      await this.liveRequests.submit(forwardedHandle, payload.requestId, async () =>
        this.options.crossagentMcp?.resolveChildRequest(
          payload.requestId,
          payload.response,
          payload.threadId,
        ),
      )
    ) {
      return;
    }
    const session = this.requireSession(payload.threadId);
    const handle = session.structuredSession;
    const resolve = handle?.resolveServerRequest?.bind(handle);
    if (!resolve) {
      throw new Error(`Thread ${payload.threadId} does not support server request resolution.`);
    }
    await this.liveRequests.submit(handle, payload.requestId, () =>
      resolve(payload.requestId, payload.response),
    );
  }

  readTerminalScrollback(threadId: string): string {
    return this.outputPipeline.readTerminalScrollback(
      this.sessions.get(threadId) ?? this.shellSessions.get(threadId),
    );
  }

  readTerminalSize(threadId: string): TerminalSize | null {
    return this.sessions.get(threadId)?.terminalSize ?? null;
  }

  /**
   * Snapshot for remote terminal cursor-sync. Returns live or retained-exited
   * state only — the remote server falls back to persisted SQLite scrollback
   * when this is null.
   *
   * Live agent sessions require an actual PTY **and** effective terminal
   * presentation (`session.presentationMode ?? adapter.capabilities.presentationMode`).
   * GUI/structured SessionRuntime entries often have `pty`/`ptyExited` unset;
   * returning an empty "running" snapshot for those would shadow the SQLite
   * fallback. A helper `structuredSession` on a terminal PTY does **not**
   * disqualify the live path. `processState` follows `ptyExited`. A naturally
   * exited session has already released its in-memory transcript, so the
   * pipeline reports `null` and the persisted scrollback wins.
   */
  readTerminalSnapshot(threadId: string): TerminalSnapshot | null {
    const session = this.sessions.get(threadId);
    if (session && isTerminalPtySession(session)) {
      return this.outputPipeline.readTerminalSnapshot(
        session,
        session.ptyExited ? "exited" : "running",
      );
    }
    const shell = this.shellSessions.get(threadId);
    if (shell) {
      return snapshotFromLiveShell(shell, shell.ptyExited ? "exited" : "running");
    }
    const retained = this.exitedShellSnapshots.get(threadId);
    if (retained && !isRetainedShellExpired(retained)) {
      return {
        generation: retained.generation,
        fromCursor: retained.fromCursor,
        toCursor: retained.toCursor,
        data: retained.data,
        processState: "exited",
        terminalSize: retained.terminalSize,
        ...(retained.columnChanges ? { columnChanges: retained.columnChanges } : {}),
      };
    }
    if (retained) this.exitedShellSnapshots.delete(threadId);
    return null;
  }

  private retainExitedShellSnapshot(shell: ShellSessionRuntime): void {
    putRetainedShellSnapshot(this.exitedShellSnapshots, buildRetainedShellSnapshot(shell));
  }

  private reportWorkspaceShellClose(shell: ShellSessionRuntime, exitCode: number | null): void {
    if (!shell.reportWorkspaceClose || this.shellSessions.has(shell.shellId)) return;
    delete shell.reportWorkspaceClose;
    putRetainedShellSnapshot(this.exitedShellSnapshots, {
      ...buildRetainedShellSnapshot(shell),
      workspaceClose: {
        projectLocation: shell.projectLocation,
        ...(shell.worktreePath ? { worktreePath: shell.worktreePath } : {}),
      },
    });
    this.options.emit({ type: "thread-exited", threadId: shell.shellId, exitCode });
  }

  private clearRetainedShellSnapshot(threadId: string): void {
    this.exitedShellSnapshots.delete(threadId);
  }

  readThreadBackgroundTasks(threadId: string): readonly BackgroundTask[] {
    return this.sessions.get(threadId)?.structuredSession?.getBackgroundTasks?.() ?? [];
  }

  handlePtyDataForTests(session: SessionRuntime, data: string): void {
    this.outputPipeline.handlePtyData(session, data);
  }

  spawnThreadForTests(input: SpawnThreadInput): SessionRuntime {
    return this.spawnPipeline.spawnThread(input);
  }

  async dispose(): Promise<boolean> {
    this.disposed = true;
    this.followUpQueue.dispose();
    for (const threadId of this.startLocks.keys()) {
      this.pendingStartAborts.add(threadId);
    }
    const controlledRetirement = this.executionControl.dispose();
    const shellRetirements = [...this.shellSessions.values()].map((shell) => {
      shell.ignoreExit = true;
      this.rememberRemovedThread(shell.shellId);
      return this.sessionRetirement.retireShellSession(shell);
    });

    this.runtimeEventRouter.flush();
    await Promise.allSettled([
      ...shellRetirements,
      ...[...this.sessions.values()]
        .filter((session) => !this.executionControl.ownsThread(session.threadId))
        .map(async (session) => {
          session.ignoreExit = true;
          this.rememberRemovedThread(session.threadId);
          this.outputPipeline.clearSessionTimers(session);
          await this.sessionRetirement.retireAgentSession(session);
        }),
    ]);
    const controlledExited = await controlledRetirement;
    this.sessions.clear();
    this.sessionsBySessionId.clear();
    // Retained custody from earlier unconfirmed retirements joins this
    // shutdown retry (each join is bounded). A released lease prunes; a
    // still-unconfirmed record keeps its custody for diagnostics.
    await Promise.allSettled(
      [...this.retiringSessions.keys()].map((threadId) => this.retryRetainedSession(threadId)),
    );
    await Promise.allSettled(
      [...this.retiringShells.keys()].map((shellId) => this.retryRetainedShell(shellId)),
    );
    await this.sessionRetirement.retryAllAbandoned();
    // Do not report supervisor shutdown complete while a killed PTY can still
    // emit bytes or mutate its session. The lifecycle helper bounds each wait
    // so a broken native exit callback cannot hold the owner forever.
    const ptysExited = await this.ptyLifecycle.waitForAllExits();
    this.shellSessions.clear();
    this.logWriter.dispose();
    return ptysExited && controlledExited;
  }

  private requireSession(threadId: string): SessionRuntime {
    const session = this.sessions.get(threadId);
    if (!session) {
      throw new Error(`Unknown thread session: ${threadId}`);
    }
    return session;
  }

  /**
   * Input can race an in-progress reconnect before `spawnPipeline` publishes
   * the new SessionRuntime. Wait for that thread's serialized start instead of
   * surfacing a false "Unknown thread session" error. Callers still decide
   * normal-turn vs steer from the authoritative session status after startup.
   */
  private async findSessionAfterPendingStart(
    threadId: string,
  ): Promise<SessionRuntime | undefined> {
    const live = this.sessions.get(threadId);
    if (live) return live;
    const pendingStart = this.startLocks.get(threadId);
    if (!pendingStart) return undefined;
    await pendingStart;
    return this.sessions.get(threadId);
  }

  /**
   * A failed restart must never strand the submitted turn: the renderer has
   * already painted the user message and an optimistic working state, so a
   * bare rejection leaves the thread "working" forever with the send lost.
   * Settle it with a visible error item and an errored thread state, then
   * rethrow so the caller still learns the launch failed.
   */
  private async restartThreadSettlingFailure(
    session: SessionRuntime,
    turn: QueuedStructuredTurn,
    options: Pick<StartTurnOptions, "onPromptSubmitted"> = {},
  ): Promise<void | StructuredTurnResult> {
    const stopGeneration = session.stopGeneration ?? 0;
    try {
      return await this.spawnPipeline.restartThread(session, turn, options);
    } catch (error) {
      if (this.isCurrentSession(session) && (session.stopGeneration ?? 0) === stopGeneration) {
        const message = error instanceof Error ? error.message : String(error);
        this.structuredFailureReporter.capture(session, error);
        this.enqueueRuntimeEvent(session.threadId, {
          type: "error",
          threadId: session.threadId,
          message,
        });
        this.outputPipeline.updateState(session, "error", "none", message, {
          forceCloseActiveTurn: true,
        });
      }
      throw error;
    }
  }

  private restartUntilPromptSubmitted(
    session: SessionRuntime,
    turn: QueuedStructuredTurn,
  ): Promise<void> {
    const admission = Promise.withResolvers<void>();
    const stopGeneration = session.stopGeneration ?? 0;
    void this.restartThreadSettlingFailure(session, turn, {
      onPromptSubmitted: () => admission.resolve(),
    }).then(
      () => {
        if ((session.stopGeneration ?? 0) !== stopGeneration)
          admission.reject(new Error("Thread was stopped before the prompt was delivered."));
        else admission.resolve();
      },
      (error: unknown) => admission.reject(error),
    );
    return admission.promise;
  }

  private rememberRemovedThread(threadId: string): void {
    this.recentlyRemovedThreadIds.delete(threadId);
    this.recentlyRemovedThreadIds.add(threadId);
    if (this.recentlyRemovedThreadIds.size <= RECENTLY_REMOVED_THREAD_LIMIT) return;
    const oldest = this.recentlyRemovedThreadIds.values().next().value;
    if (oldest !== undefined) {
      this.recentlyRemovedThreadIds.delete(oldest);
    }
  }

  private isCurrentSession(session: SessionRuntime): boolean {
    return this.sessions.get(session.threadId)?.instanceId === session.instanceId;
  }

  private pollSessionRefDiscovery(session: SessionRuntime): void {
    let attempt = 0;
    let polling = false;
    const existingIds = new Set<string>();
    for (const activeSession of this.sessions.values()) {
      if (activeSession.sessionRef && activeSession.threadId !== session.threadId) {
        existingIds.add(activeSession.sessionRef.providerSessionId);
      }
    }

    const poll = async (force = false) => {
      if (polling || session.sessionRef || session.status === "inactive") {
        return;
      }
      if (!force && attempt >= 5) {
        return;
      }
      polling = true;
      if (!force) {
        attempt += 1;
      }
      try {
        const ref = await session.adapter.discoverSessionRef?.(session.projectLocation);
        if (ref && !session.sessionRef && !existingIds.has(ref.providerSessionId)) {
          session.sessionRef = ref;
          session.canResumeWithConfig = true;
          this.indexSessionRef(session, undefined);
          stopSessionRefWatcher(session);
          this.outputPipeline.emitState(session);
          return;
        }
      } catch {
        // retry later
      } finally {
        polling = false;
      }
      if (!force && attempt < 5) {
        setTimeout(() => void poll(), 3000);
      }
    };

    session.stopSessionRefWatcher = session.adapter.watchSessionRef?.(
      session.projectLocation,
      () => void poll(true),
    );
    const initialDelay = session.adapter.initialSessionRefDiscoveryDelayMs ?? 0;
    if (initialDelay > 0) {
      setTimeout(() => void poll(), initialDelay);
      return;
    }
    void poll();
  }

  private recoverInvalidSessionRef(session: SessionRuntime): void {
    void this.invalidSessionRecovery.recover(session);
  }

  private resolveLogPath(threadId: string): string {
    return join(this.options.logsDir, `${threadId}.log`);
  }

  private resolveHintLogPath(threadId: string): string {
    return join(this.options.logsDir, `${threadId}.hints.log`);
  }

  /**
   * Whether this submission needs a fresh provider process rather than a live
   * config update. Only handles that declare the hook participate: their
   * launch posture can be process-fixed (e.g. a per-process env override), and
   * the current host settings decide the effective next posture. A provider
   * that answers false keeps the ordinary live-update path.
   */
  private requiresConfigRestart(session: SessionRuntime, config: ThreadConfig): boolean {
    const handle = session.structuredSession;
    if (!handle?.requiresRestartForConfig) return false;
    return handle.requiresRestartForConfig(
      config,
      this.resolveAgentSettings(session.adapter, session.projectLocation),
    );
  }

  /**
   * Live provider agent settings for the current host settings file. Shared with
   * the Crossagents run host so a structured Crew child launches with the same
   * values a top-level thread would get; the structural parameter keeps that
   * hand-off free of a provider-specific import.
   */
  resolveAgentSettings(
    adapter: {
      kind: AgentKind;
      capabilities: { agentSettingsDefaults?: Record<string, boolean | string> | undefined };
    },
    location?: ProjectLocation,
  ): Record<string, boolean | string> {
    const settings = readSupervisorSharedSettings(this.options.settingsPath);
    const env = location ? agentEnvForLocation(location) : { kind: "native" as const };
    return {
      ...(adapter.capabilities.agentSettingsDefaults ?? {}),
      ...effectiveAgentSettings(settings, localMachineKey(env), adapter.kind),
    };
  }
}
import { stripRuntimeEventPayloadOrigin } from "@/shared/runtimePayloadOriginProtocol";
