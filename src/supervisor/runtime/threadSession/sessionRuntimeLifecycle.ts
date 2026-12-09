import { isDeepStrictEqual } from "node:util";
import {
  areAgentSlashCommandsEqual,
  isThreadConfigEqual,
  isThreadTurnActive,
  type RuntimeEvent,
} from "@/shared/contracts";
import type { StructuredSessionHandle, StructuredSessionUpdate } from "../../agents/base";
import { captureSupervisorException } from "../../diagnostics/sentry";
import type { CrewLeadEditMonitor } from "../crewLeadEditMonitor";
import type { SessionRuntime } from "../sessionTypes";
import type { ThreadOutputPipeline } from "../threadOutputPipeline";
import {
  retireStructuredSessionState,
  shouldReleaseInitialStructuredIdleSuppression,
  stopSessionRefWatcher,
} from "./helpers";
import { STRUCTURED_DISPOSAL_SETTLE_MS } from "./sessionRetirement";
import type { ThreadSessionManagerOptions } from "./managerOptions";
import type { PtyLifecycle } from "./ptyLifecycle";
import type { RuntimeEventRouter } from "./runtimeEventRouter";
import { type SteerCoordinator, isSteerDrainableStatus } from "./steerCoordinator";
import type { StructuredInterruptWatchdog } from "./structuredInterruptWatchdog";
import type { FollowUpQueueCoordinator } from "./followUpQueueCoordinator";
import { captureRuntimePayloadOrigin } from "@/shared/runtimePayloadOriginProtocol";

export interface SessionRuntimeLifecycleContext {
  sessions: Map<string, SessionRuntime>;
  sessionsBySessionId: Map<string, SessionRuntime>;
  ptyLifecycle: Pick<PtyLifecycle, "track" | "resolveExit" | "kill">;
  outputPipeline: Pick<
    ThreadOutputPipeline,
    "emitState" | "updateState" | "noteTurnFailed" | "handlePtyData" | "clearSessionTimers"
  >;
  runtimeEventRouter: Pick<RuntimeEventRouter, "flush" | "append">;
  observeLiveRequest?(handle: StructuredSessionHandle, event: RuntimeEvent): void;
  steerCoordinator: Pick<SteerCoordinator, "maybeDrainPendingSteer"> &
    Partial<Pick<SteerCoordinator, "noteSteerTurnStarted" | "onSessionClosing">>;
  retireAgentSession?(session: SessionRuntime): Promise<unknown>;
  /** Optional for compatibility with focused lifecycle harnesses. */
  followUpQueue?: Pick<
    FollowUpQueueCoordinator,
    "onSessionAttached" | "onSessionClosing" | "onStructuredRuntimeEvent" | "onStructuredUpdate"
  >;
  /** Crew lead edit reminders; optional for focused lifecycle harnesses. */
  crewLeadEdits?: Pick<CrewLeadEditMonitor, "onRuntimeEvent">;
  structuredInterruptWatchdog: Pick<
    StructuredInterruptWatchdog,
    "clearStructuredInterruptWatchdog"
  >;
  emit: ThreadSessionManagerOptions["emit"];
  isCurrentSession(session: SessionRuntime): boolean;
  failStructuredSession(session: SessionRuntime, error: unknown): void;
  indexSessionRef(session: SessionRuntime, prevId: string | undefined): void;
  pollSessionRefDiscovery(session: SessionRuntime): void;
  /**
   * A runtime generation was published for this thread (initial launch, resume,
   * restart, or replacement). Used to reset per-generation producer state that
   * must not outlive the session it described.
   */
  onSessionAttached?(threadId: string): void;
  /**
   * Notified when an observed effect released this session's execution lease.
   * The manager prunes retained retirement custody on release; a timed-out
   * retirement entry must not outlive the reservation it was protecting.
   */
  onResourceLeaseRelease?(session: SessionRuntime): void;
}

/** Registers a newly-created runtime and owns its structured-session / PTY event bindings. */
export class SessionRuntimeLifecycle {
  constructor(private readonly context: SessionRuntimeLifecycleContext) {}

  attach(session: SessionRuntime): void {
    const context = this.context;
    context.sessions.set(session.threadId, session);
    // A replacement generation is not the stopped predecessor: per-generation
    // overflow-stop state must not suppress this session's own hard stop.
    context.onSessionAttached?.(session.threadId);
    // A new incarnation starts with no negotiated inventory: publish an
    // explicit retirement so the successor never inherits the predecessor's
    // session controls, whether or not its own agent advertises any.
    if (session.sessionConfigOptions === undefined) {
      session.sessionConfigOptions = null;
    }
    if (session.pty) {
      context.ptyLifecycle.track(session);
    }
    if (session.sessionRef?.providerSessionId) {
      context.sessionsBySessionId.set(session.sessionRef.providerSessionId, session);
    }
    context.outputPipeline.emitState(session);
    if (
      session.pty &&
      !session.sessionRef &&
      !session.sessionRefDiscoveryStarted &&
      session.adapter.discoverSessionRef
    ) {
      session.sessionRefDiscoveryStarted = true;
      context.pollSessionRefDiscovery(session);
    }

    // Providers can synchronously replay buffered turn/request events from
    // setListener. Initialize the queue before replay so those barriers survive.
    context.followUpQueue?.onSessionAttached(session);
    this.bindStructuredSession(session);
    this.bindPty(session);
  }

  private canHandleStructuredEvent(session: SessionRuntime): boolean {
    return this.context.isCurrentSession(session) && !session.ignoreExit;
  }

  private bindStructuredSession(session: SessionRuntime): void {
    const actualAdapter = session.adapter;
    const handle = session.structuredSession;
    if (!handle) return;
    // Providers can synchronously replay buffered session-open hydration events
    // (goals, plans, subagent snapshots) inside setListener before publishing
    // their initial idle sync. Those pre-turn replays must not clear startup
    // idle suppression ahead of the upcoming startTurn().
    let replayingInitialBind = true;
    try {
      handle.setListener({
        onClose: () => {
          // Transport close is the structured side's confirmed retirement.
          session.structuredRetired = true;
          // A structured-only session's logical retirement is its transport
          // close; release the slot here. When a PTY also backs this session,
          // retirement requires both owned effects (the close path kills the
          // PTY next and the PTY exit cannot release alone).
          if (!session.pty || session.ptyExited === true) {
            session.resourceLease?.confirmExit();
            this.context.onResourceLeaseRelease?.(session);
          }
          if (!this.canHandleStructuredEvent(session)) return;
          this.handleStructuredSessionClosed(session);
        },
        onError: (errorMessage) => {
          if (!this.canHandleStructuredEvent(session)) return;
          this.context.failStructuredSession(session, errorMessage);
        },
        onUpdate: (update) => {
          if (!this.canHandleStructuredEvent(session)) return;
          this.handleStructuredUpdate(session, update);
        },
        onRuntimeEvent: (event) => {
          if (!this.canHandleStructuredEvent(session)) return;
          if (session.structuredSession === handle)
            this.context.observeLiveRequest?.(handle, event);
          this.handleStructuredRuntimeEvent(
            session,
            captureRuntimePayloadOrigin(event, actualAdapter.runtimePayloadFormatOwnerKey),
            { suppressIdleRelease: replayingInitialBind },
          );
        },
        onVoiceEvent: (event) => {
          if (!this.canHandleStructuredEvent(session)) return;
          this.context.emit({ type: "thread-voice", threadId: session.threadId, event });
        },
      });
    } finally {
      replayingInitialBind = false;
    }
  }

  private handleStructuredUpdate(session: SessionRuntime, update: StructuredSessionUpdate): void {
    const context = this.context;
    const wasWorking = session.status === "working";
    const hadInterruptRequest = session.structuredTurnInterruptRequested === true;
    let sessionRefChanged = false;
    if (update.sessionRef) {
      const prevId = session.sessionRef?.providerSessionId;
      sessionRefChanged =
        prevId !== update.sessionRef.providerSessionId ||
        session.sessionRef?.executionIdentity !== update.sessionRef.executionIdentity;
      session.sessionRef = update.sessionRef;
      session.canResumeWithConfig = true;
      context.indexSessionRef(session, prevId);
    }

    const configChanged =
      update.config !== undefined && !isThreadConfigEqual(session.config, update.config);
    const slashCommandsChanged =
      update.slashCommands !== undefined &&
      !areAgentSlashCommandsEqual(session.slashCommands, update.slashCommands);
    // `undefined` = "not stated" (older session, no update); `null` is an
    // explicit retirement and must store and emit like any inventory.
    const sessionConfigOptionsChanged =
      update.sessionConfigOptions !== undefined &&
      !isDeepStrictEqual(session.sessionConfigOptions, update.sessionConfigOptions);
    const stateChanged =
      session.status !== update.status ||
      session.attention !== update.attention ||
      update.errorMessage !== undefined;
    if (update.config) {
      session.config = update.config;
    }
    if (update.slashCommands !== undefined) {
      session.slashCommands = update.slashCommands;
    }
    if (update.sessionConfigOptions !== undefined) {
      session.sessionConfigOptions = update.sessionConfigOptions;
    }

    if (
      session.suppressInitialStructuredIdle === true &&
      update.status === "idle" &&
      session.status === "working" &&
      session.structuredTurnInterruptRequested !== true
    ) {
      if (
        update.sessionRef ||
        configChanged ||
        slashCommandsChanged ||
        sessionConfigOptionsChanged
      ) {
        context.outputPipeline.emitState(session);
      }
      return;
    }
    if (session.suppressInitialStructuredIdle === true && update.status !== "idle") {
      session.suppressInitialStructuredIdle = undefined;
    }

    // Runtime events are batched, while thread-state is emitted immediately.
    // Flush first so a final event cannot arrive after idle and reopen the turn.
    context.runtimeEventRouter.flush();
    context.outputPipeline.updateState(
      session,
      update.status,
      update.attention,
      update.errorMessage,
      {
        forceCloseActiveTurn:
          hadInterruptRequest && (update.status === "idle" || update.status === "needs_reply"),
      },
    );
    if (update.status !== "working") {
      session.structuredTurnInterruptRequested = false;
      context.structuredInterruptWatchdog.clearStructuredInterruptWatchdog(session);
    }
    if (
      session.presentationMode === "gui" &&
      (wasWorking || hadInterruptRequest) &&
      isSteerDrainableStatus(update.status)
    ) {
      void context.steerCoordinator.maybeDrainPendingSteer(session);
    }
    // The existing steer drain must run first. It can synchronously submit a
    // replacement turn; the queue must see that direct activity before it
    // evaluates the newly-settled status.
    context.followUpQueue?.onStructuredUpdate(session, update.status);
    if (
      (sessionRefChanged || configChanged || slashCommandsChanged || sessionConfigOptionsChanged) &&
      !stateChanged &&
      update.errorMessage === undefined
    ) {
      context.outputPipeline.emitState(session);
    }
  }

  private handleStructuredRuntimeEvent(
    session: SessionRuntime,
    event: RuntimeEvent,
    options?: { suppressIdleRelease?: boolean },
  ): void {
    if (
      !options?.suppressIdleRelease &&
      session.suppressInitialStructuredIdle === true &&
      shouldReleaseInitialStructuredIdleSuppression(event)
    ) {
      session.suppressInitialStructuredIdle = undefined;
    }
    this.context.runtimeEventRouter.append(session.threadId, event);
    this.context.crewLeadEdits?.onRuntimeEvent(session, event);
    if (event.type === "turn.started") {
      this.context.steerCoordinator.noteSteerTurnStarted?.(session);
    }
    if (event.type === "turn.completed" && event.state === "failed") {
      this.context.outputPipeline.noteTurnFailed(session);
    }
    this.context.followUpQueue?.onStructuredRuntimeEvent(session, event);
  }

  reattachPty(session: SessionRuntime): void {
    this.bindPty(session);
  }

  private bindPty(session: SessionRuntime): void {
    const pty = session.pty;
    if (!pty) return;

    pty.onData((data) => {
      if (session.pty !== pty || !this.context.isCurrentSession(session)) return;
      try {
        this.context.outputPipeline.handlePtyData(session, data);
      } catch (error) {
        console.error(
          `[supervisor] uncaught error in onData for thread ${session.threadId}:`,
          error,
        );
        captureSupervisorException(new Error("PTY output pipeline failed."), {
          "poracode.feature_area": "thread-session-lifecycle",
          "poracode.presentation": session.presentationMode ?? "terminal",
          "poracode.provider": session.agentKind,
          "poracode.runtime_kind": "pty",
        });
      }
    });

    pty.onExit((event) => {
      if (session.pty !== pty) return;
      const context = this.context;
      context.ptyLifecycle.resolveExit(session);
      // Observed PTY exit releases a terminal session's slot; instance-keyed,
      // so a late predecessor exit cannot free a successor. A mixed session
      // (out-of-contract PTY + structured) still owes the structured side's
      // confirmation, so the PTY exit alone must not free its capacity.
      if (
        (!session.structuredSession && !session.pendingStructuredDisposal) ||
        session.structuredRetired === true
      ) {
        session.resourceLease?.confirmExit();
        context.onResourceLeaseRelease?.(session);
      }
      try {
        void Promise.resolve(session.launchCleanup?.()).catch(() => {
          // Temporary launch-resource cleanup is best effort.
        });
      } catch {
        // Temporary launch-resource cleanup is best effort.
      }
      session.launchCleanup = undefined;
      if (session.ignoreExit) return;
      if (!this.context.isCurrentSession(session)) return;

      if (context.retireAgentSession) {
        void context.retireAgentSession(session);
      } else {
        void session.structuredSession?.dispose();
      }
      context.outputPipeline.clearSessionTimers(session);
      context.steerCoordinator.onSessionClosing?.(session);
      context.followUpQueue?.onSessionClosing(session.threadId, session);
      context.outputPipeline.updateState(session, "inactive", "none");
      session.hasCliHookPluginActivity = false;
      session.cliHookEnvInjected = false;
      if (session.sessionRef?.providerSessionId) {
        context.sessionsBySessionId.delete(session.sessionRef.providerSessionId);
      }
      context.emit({
        type: "thread-exited",
        threadId: session.threadId,
        exitCode: event.exitCode,
      });
    });
  }

  private handleStructuredSessionClosed(session: SessionRuntime): void {
    this.context.emit({ type: "cross-host-thread-grants-retired", threadId: session.threadId });
    // An accepted turn can lose its transport without an error or failed-turn
    // callback. Preserve that interruption before the inactive state is emitted.
    // Retired/stale sessions are fenced by canHandleStructuredEvent; Stop and
    // steer interruptions are intentional and must never offer resume.
    if (
      isThreadTurnActive(session.status) &&
      !session.turnStopRequested &&
      !session.structuredTurnInterruptRequested
    ) {
      this.context.outputPipeline.noteTurnFailed(session);
    }
    // The transport is gone, so the handle can never accept another turn.
    // Detach it: the send path relaunches (and resumes via `sessionRef`) only
    // when no live structured session is attached. Leaving the dead handle in
    // place routes every later submit into its closed transport.
    const inventoryRetired = retireStructuredSessionState(session);
    this.context.steerCoordinator.onSessionClosing?.(session);
    if (session.sessionRef?.providerSessionId) {
      this.context.sessionsBySessionId.delete(session.sessionRef.providerSessionId);
    }
    if (session.status === "inactive") {
      if (inventoryRetired) this.context.outputPipeline.emitState(session);
      return;
    }
    this.context.followUpQueue?.onSessionClosing(session.threadId, session);
    // onError is the authoritative non-clean boundary. A derivative transport
    // close must tear down the backing PTY without overwriting the visible
    // error state or manufacturing a second failure.
    if (session.status !== "error") {
      this.context.outputPipeline.updateState(session, "inactive", "none");
    }
    this.context.emit({
      type: "thread-exited",
      threadId: session.threadId,
      exitCode: null,
    });
    session.ignoreExit = true;
    stopSessionRefWatcher(session);
    setTimeout(() => this.context.ptyLifecycle.kill(session), STRUCTURED_DISPOSAL_SETTLE_MS);
  }
}
