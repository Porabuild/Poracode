import type { ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { AGENT_UPDATE_REQUEST_TIMEOUT_MS } from "@/shared/agents/updatePolicy";
import { constants as osConstants, setPriority, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { PoracodeDiagnosticTags } from "@/shared/diagnostics/sentryPrivacy";
import { launchNativeSupervisor, type SupervisorHandle } from "./nativeSupervisor";
import { WorkspaceLaunchBridge, type WorkspaceLaunchSelection } from "./WorkspaceLaunchBridge";
import type { FramedIpcChannel } from "@/shared/ipc/transport/framedIpcTransport";
import {
  THREAD_WORKSPACE_RUNTIME_REQUEST,
  CONTROLLED_WORKSPACE_RUNTIME_REQUEST,
  controlledWorkspaceRuntimePayloadSchema,
} from "@/shared/threadWorkspaceRuntimeProtocol";
import {
  controlThreadExecutionPayloadSchema,
  controlThreadExecutionResultSchema,
  threadExecutionReservationResultSchema,
  controlledThreadLaunchSchema,
  THREAD_EXECUTION_CONTROL_VERSION,
  THREAD_EXECUTION_RESERVATION_VERSION,
  threadExecutionReservationPayloadSchema,
} from "@/shared/contracts/threadExecution";
import {
  retirementOperationId,
  type ExecutionCustodyChangedScopes,
  type ExecutionCustodyJournal,
  type LaunchEvidence,
  type ExecutionChange,
  type WslRecoveryClaim,
} from "@/backend/executionCustody/ExecutionCustodyJournal";
import {
  EXECD_AUTHORITY_REQUEST,
  EXECD_SERVICE_PROTOCOL_VERSION,
  type ExecdAuthority,
  type ExecdServiceReply,
} from "@/shared/contracts/execd";
import {
  EXECD_CONTROL_VERSION,
  execdControlLostSchema,
  execdControlReplySchema,
  type ExecdRecoverySession,
} from "@/shared/execdControl";
import { WorkspaceLaunchUnavailableError } from "@/shared/threadWorkspaceRefusal";
import { resolveSupervisorExecdPath } from "@/supervisor/pty/ptyFactory";
import { hasStagedWslexecHelper } from "@/supervisor/wsl/wslexec/binary";
import {
  WSL_EXECUTION_AUTHORITY_REQUEST,
  WSL_RECOVERY_PROTOCOL_VERSION,
  WSL_RECOVERY_REQUEST_TIMEOUT_MS,
  wslExecutionAuthorityReplySchema,
  type WslExecutionAuthorityReply,
  type WslExecutionAuthorityRequest,
} from "@/supervisor/wsl/wslexec/recovery";
import { DEFAULT_TERMINAL_SIZE } from "@/shared/contracts/thread";
import type { StartThreadPayload } from "@/shared/contracts";
import {
  IpcProcedurePayload,
  IpcProcedureResult,
  SUPERVISOR_EVENT_BACKPRESSURE_VERSION,
  SupervisorEvent,
  SupervisorFlowControl,
  SupervisorProcedureName,
  SupervisorReply,
  isSupervisorFlowControlCapabilities,
  isSupervisorOutputShedSignal,
} from "@/shared/ipc";
import {
  HostResourceAdmissionRefusalError,
  type ResourceAdmissionPeek,
} from "@/shared/hostResourceAdmission";
import { admissionRetryAfterMsOf } from "@/shared/admissionRefusal";
import {
  RUNTIME_PAYLOAD_ORIGIN_FORMAT_VERSION,
  admitRuntimePayloadOriginEnvelope,
  isRuntimePayloadOriginGeneration,
  stripRuntimePayloadOriginMetadata,
  type TrustedRuntimePayloadAdmission,
} from "@/shared/runtimePayloadOriginProtocol";
import {
  CANONICAL_ADMISSION_VERSION,
  CANONICAL_ADMISSION_MAX_ID_CHARS,
  isCanonicalAdmissionMessage,
  type CanonicalAdmissionMessage,
  type CanonicalAdmissionControl,
} from "@/shared/canonicalAdmissionProtocol";
import {
  GitProcessAdmissionRefusalError,
  isGitProcessAdmissionRefusalCode,
} from "@/shared/gitProcessAdmission";
import {
  ThreadLaunchFailedRefusalError,
  ThreadReadUnavailableRefusalError,
  THREAD_READ_UNAVAILABLE_REFUSAL_CODE,
  isThreadLaunchFailedRefusalCode,
} from "@/shared/threadLaunchRefusal";
import {
  ThreadSessionAbsenceRefusalError,
  isThreadSessionAbsenceRefusalCode,
} from "@/shared/threadSessionRefusal";

function isSupervisorReply(message: unknown): message is SupervisorReply {
  return typeof message === "object" && message !== null && "replyTo" in message;
}

/**
 * Rehydrates the additive typed fields of a failed supervisor reply. An old
 * supervisor reply has no `errorCode` and keeps the historical message-only
 * Error. Each known code rehydrates onto its own carrier — the missing-session
 * refusal is a definite pre-effect refusal, never a resource-pressure class.
 */
function createSupervisorFailureError(message: Extract<SupervisorReply, { ok: false }>): Error {
  const errorCode = message.errorCode;
  if (typeof errorCode !== "string" || errorCode.length === 0) {
    return new Error(message.error);
  }
  if (isThreadSessionAbsenceRefusalCode(errorCode)) {
    return new ThreadSessionAbsenceRefusalError(message.error);
  }
  if (isThreadLaunchFailedRefusalCode(errorCode)) {
    return new ThreadLaunchFailedRefusalError(message.error);
  }
  if (errorCode === THREAD_READ_UNAVAILABLE_REFUSAL_CODE) {
    return new ThreadReadUnavailableRefusalError(message.error);
  }
  const retryAfterMs = admissionRetryAfterMsOf(message);
  if (isGitProcessAdmissionRefusalCode(errorCode)) {
    return new GitProcessAdmissionRefusalError(message.error, {
      code: errorCode,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    });
  }
  return new HostResourceAdmissionRefusalError(message.error, {
    code: errorCode,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  });
}

/**
 * Typed "did not start one" rejection for non-starting diagnostics calls. The
 * caller distinguishes an unavailable supervisor from a real zero snapshot.
 */
export class SupervisorUnavailableError extends Error {
  readonly code = "supervisor_unavailable" as const;

  constructor(message = "Supervisor is not running.") {
    super(message);
    this.name = "SupervisorUnavailableError";
  }
}

/**
 * Backstop timeout for a single request/reply RPC. This is intentionally
 * generous — some procedures legitimately run for minutes (downloading or
 * installing agent binaries on a slow connection, large `git` operations).
 * It exists only to guarantee that a request can never hang *forever* if the
 * supervisor is alive but its handler deadlocks or never sends a reply; the
 * common connection-loss case is already handled by the `exit`/EPIPE paths.
 */
const REQUEST_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Diagnostics-only wait budget for the read-only admission peek. `/metrics`
 * awaits the probe while holding an ingress work slot, so a deadlocked
 * supervisor must not be allowed to withhold the diagnostic answer (and the
 * slot) for the general request timeout. One second is a deliberate operator
 * wait budget for a diagnostic, not a measured performance promise; mutating
 * procedures keep {@link REQUEST_TIMEOUT_MS}.
 */
const DIAGNOSTICS_REQUEST_TIMEOUT_MS = 1_000;

/**
 * Electron / Windows: a forked supervisor with stdio "inherit" often does
 * not surface `console.log` in the same dev terminal as the main process.
 * Pipe stdout/stderr and write through the parent's stdio so hook-debug and
 * other supervisor logs are visible next to `[db]` / main-process lines.
 */
/**
 * POSIX custody endpoint: prefer a socket beside the custody store, but
 * macOS `sun_path` caps the total at 104 bytes, so fall back to a short
 * tmpdir name when the state directory would overflow the daemon's
 * 100-byte bound.
 */
function posixExecdSocketPath(stateDir: string | undefined, executorInstanceId: string): string {
  if (stateDir) {
    const candidate = join(stateDir, `execd-${executorInstanceId}.sock`);
    if (Buffer.byteLength(candidate, "utf8") <= 100) return candidate;
  }
  return join(tmpdir(), `pxd-${executorInstanceId.slice(0, 8)}.sock`);
}

interface TerminalRecovery {
  session: ExecdRecoverySession;
  ledger?: { highWaterByte: number; streamGenerationId: string; rootId: string };
}

export interface SupervisorClientOptions {
  baseDir: string;
  executorStateDir?: string;
  executionCustody?: ExecutionCustodyJournal;
  appVersion: string;
  isDev: boolean;
  supervisorPath: string;
  /**
   * Directory containing WSL helper binaries and runtime assets shipped
   * with the app. Forwarded to the supervisor via `PORACODE_WSL_HELPERS_DIR`
   * so native helper clients and WSL launch helpers can stage them into
   * running distros.
   */
  wslHelpersDir: string;
  /**
   * Directory containing the read-only skills shipped with the app
   * (`skill-creator-poracode`, …). Forwarded to the supervisor via
   * `PORACODE_BUNDLED_SKILLS_DIR` so the skills service can surface them.
   */
  bundledSkillsDir?: string;
  /**
   * Directory containing the Agent Plugins packages shipped with the app.
   * Forwarded as `PORACODE_BUNDLED_PLUGINS_DIR` so the plugin registry can
   * discover them.
   */
  bundledPluginsDir?: string;
  secretStorageKey: string;
  /** Lower the supervisor and inherited agent processes below the desktop UI's priority. */
  preferUiResponsiveness?: boolean;
  /**
   * Optional resolver invoked at every supervisor spawn, returning extra env
   * vars to merge into the child env. Used by the in-app browser MCP wiring
   * to inject `PORACODE_BROWSER_MCP_*` per-launch.
   */
  resolveExtraEnv?: () => Record<string, string>;
  /**
   * Async preparation awaited before every supervisor fork (initial start,
   * lazy first call, explicit restart, and crash respawn alike). Compositions
   * whose {@link resolveExtraEnv} depends on a started ingress use it to settle
   * that ingress first, so no launch path can spawn an env-less supervisor
   * that later `start()` calls then keep alive idempotently. A rejection fails
   * the launch without forking; the next start retries. Must not call back
   * into this supervisor client.
   */
  prepareLaunch?: () => Promise<void>;
  /** Apply main-process launch invariants before any start reaches the supervisor. */
  prepareStartThread?(
    payload: StartThreadPayload,
    assertCurrent?: () => void,
  ): StartThreadPayload | Promise<StartThreadPayload>;
  prepareRuntimeLaunch?(threadId: string): Promise<void> | undefined;
  pendingRuntimeIngress?(): Promise<void> | undefined;
  /** Inject a channel for isolated transport tests. */
  transportFactory?(child: ChildProcess): FramedIpcChannel<unknown, unknown>;
  /** Host SQL authority only; client launch fields never supply workspace scope. */
  prepareWorkspaceLaunch?(
    payload: StartThreadPayload,
  ): WorkspaceLaunchSelection | undefined | Promise<WorkspaceLaunchSelection | undefined>;
  /** A session and its replay offset must come from the same transaction.
   * Missing ledger evidence forces a replacement generation. */
  recoverExecutorSession?(
    threadId: string,
    executionGenerationId: string,
  ): Promise<TerminalRecovery | undefined>;
  assignPid?(pid: number): Promise<void>;
  reportError?(error: unknown, tags?: PoracodeDiagnosticTags): void;
  onEvent(event: SupervisorEvent, custody?: TrustedRuntimePayloadAdmission): void;
  /** Private admission2 messages are intercepted and never published as events. */
  onCanonicalAdmission?(message: CanonicalAdmissionMessage): void;
  /**
   * The supervisor shed queued terminal-output batches for these threads
   * under IPC backpressure. The backend must ask connected clients to
   * resynchronize those threads' terminal output from the supervisor, which
   * keeps the authoritative PTY bytes; the events themselves never persisted.
   */
  onOutputShed?(threadIds: string[]): void;
  onReset(): void | Promise<void>;
  /** Do not acknowledge a Stop until the host has committed the cancellation. */
  confirmThreadStop?(threadId: string): Promise<void>;
  onExecutionCustodyChanged?(scopes: ExecutionCustodyChangedScopes): void;
  /**
   * Invoked after every (re)spawn of the supervisor process — including
   * crash-restarts — once requests can be sent. Used to push state the
   * supervisor cannot recover on its own (e.g. persisted orchestrator
   * child-thread rows).
   */
  onStarted?(): void;
  /**
   * B1: the current child advertised its flow-control vocabulary. A
   * composition that already raised persistence backpressure re-sends the
   * current signal here, so a restarted supervisor does not resume canonical
   * production into a still-degraded host.
   */
  onFlowControlReady?(): void;
}

/**
 * Calls which mutate one thread's provider/session state are serialized by the
 * supervisor client. Control messages that stop or answer an active session
 * deliberately bypass this queue so a long-running mutation can still be
 * interrupted. The coordinator is transport-level: desktop, headless, and
 * remote compositions all share the same ordering boundary.
 */
const THREAD_EXCLUSIVE_PROCEDURES = new Set<SupervisorProcedureName>([
  "startThread",
  "ensureThreadRunning",
  "sendThreadInput",
  "controlThreadGoal",
  "rollbackThreadConversation",
  "createRevertAnchor",
  "restoreToRevertAnchor",
  "setPendingSteer",
  "clearPendingSteer",
  "queueThreadFollowUp",
  "removeQueuedThreadFollowUp",
  "reorderQueuedThreadFollowUp",
  "editQueuedThreadFollowUp",
  "steerQueuedThreadFollowUp",
  "pauseThreadFollowUps",
  "resumeThreadFollowUps",
]);

const THREAD_CONTROL_PROCEDURES = new Set<SupervisorProcedureName>([
  "controlledThreadRequest",
  "interruptThread",
  "resolveThreadServerRequest",
  "closeThread",
  "closeThreadConfirmed",
  "cancelExtractContext",
]);

const THREAD_CANCELLING_PROCEDURES = new Set<SupervisorProcedureName>([
  "interruptThread",
  "closeThread",
  "closeThreadConfirmed",
]);

function threadIdForProcedure(type: SupervisorProcedureName, payload: unknown): string | undefined {
  if (!THREAD_EXCLUSIVE_PROCEDURES.has(type) && !THREAD_CONTROL_PROCEDURES.has(type)) return;
  if (!payload || typeof payload !== "object" || !("threadId" in payload)) return;
  const threadId = (payload as { threadId?: unknown }).threadId;
  return typeof threadId === "string" && threadId.length > 0 ? threadId : undefined;
}

export interface SupervisorCallOptions {
  /**
   * Private provenance set only at an authenticated client submission boundary.
   * Host and supervisor ship together; older supervisors ignore this additive
   * envelope field and cannot mint grants, so no remote protocol changes.
   */
  readonly trustedUserPrompt?: true;
  /** Host-local execution selection guard; never serialized into a launch. */
  readonly assertLaunchCurrent?: () => void;
  /** Re-read durable source authority after preparation and executor waits.
   * The synchronous epoch check still runs after the final await. */
  readonly reviewLaunch?: () => Promise<void>;
  /** Internal use while a compound operation already owns the thread lock. */
  readonly skipThreadMutation?: boolean;
  /**
   * When false, the call must not spawn a supervisor child to satisfy itself.
   * With no connected child it rejects with {@link SupervisorUnavailableError}
   * instead of starting one — the seam diagnostics use so peeking at a
   * not-started supervisor can never fork it or report a fabricated zero. It
   * also never parks behind a stop/restart transition: a diagnostic answers
   * `unavailable` for the transition itself instead of waiting it out.
   */
  readonly startIfNeeded?: boolean;
  /**
   * Override for the request/reply backstop timer. Diagnostics pass the short
   * deliberate wait budget; mutating callers omit it and keep
   * {@link REQUEST_TIMEOUT_MS}. Either way the timer retires the pending
   * request entry, so a late reply is ignored rather than left dangling.
   */
  readonly requestTimeoutMs?: number;
}

export class SupervisorClient {
  private child: SupervisorHandle | null = null;
  /** Channel for the current child; replaced only by a launch of a new child. */
  private transport: {
    child: SupervisorHandle;
    channel: FramedIpcChannel<unknown, unknown>;
  } | null = null;
  private disposed = false;
  private launchPromise: Promise<void> | null = null;
  /** Invalidated by stop/dispose so a pending preparation cannot fork afterwards. */
  private launchGeneration = 0;
  private stopPromise: Promise<void> | null = null;
  private resetPromise: Promise<void> | null = null;
  private restartPromise: Promise<void> | null = null;
  private disposePromise: Promise<void> | null = null;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private retiringChild: SupervisorHandle | null = null;
  /**
   * Coalesced in-flight diagnostics peek. Concurrent `/metrics` probes share
   * one supervisor request; the promise is cleared the moment it settles, so
   * coalescing never becomes caching.
   */
  private peekInFlight: Promise<ResourceAdmissionPeek> | null = null;
  private readonly pendingRequests = new Map<
    string,
    {
      resolve: (value: unknown) => void;
      reject: (reason?: unknown) => void;
    }
  >();
  private readonly threadMutationTails = new Map<string, Promise<void>>();
  private readonly threadMutationEpochs = new Map<string, number>();
  private readonly workspaceLaunchBridge = new WorkspaceLaunchBridge();
  private readonly controlledRetirements = new Map<string, Promise<unknown>>();
  private readonly controlledLaunchChildren = new Map<
    string,
    { child: SupervisorHandle; scopeKey: string }
  >();
  private readonly pendingControlledStarts = new Map<string, { threadId: string; count: number }>();
  // Reservation-only cancellations have no journal row; keep their IDs fenced
  // for this host lifetime, including when a cancellation reply is lost.
  private readonly cancelledReservations = new Map<string, string | undefined>();
  private readonly supervisorReplyFailures = new WeakSet<Error>();
  private readonly executorEnabledChildren = new WeakSet<SupervisorHandle>();
  private readonly reconciledExecutorChildren = new WeakSet<SupervisorHandle>();
  private executorBinding:
    | {
        child: SupervisorHandle;
        executorInstanceId: string;
        ready: Extract<ExecdServiceReply, { type: "service-ready" }>;
      }
    | undefined;
  private executorHandshake:
    | { child: SupervisorHandle; promise: Promise<string | undefined> }
    | undefined;
  private lastOfferedExecutor: { storeId: string; authority: ExecdAuthority } | undefined;
  private executorAdmissionTail: Promise<void> = Promise.resolve();
  private executorAdmissionPoisoned: { child: SupervisorHandle; operationId: string } | undefined;
  /**
   * Flow-control vocabulary the current child advertised at boot. Empty for a
   * legacy supervisor, which must never receive `set-event-backpressure`: a
   * released binary only understands `set-output-backpressure` and would shed
   * terminal output if it received an unknown control.
   */
  private peerFlowControlVersions: number[] = [];
  /**
   * Canonical credit capability of the current child. Credit grants and acks
   * are only sent when the child advertised `supportsCanonicalCredit`, and only
   * for its own boot generation, so a legacy or restarted peer never receives
   * a control it cannot honor.
   */
  private peerSupportsCanonicalCredit = false;
  private peerSupportsCanonicalAdmission = false;
  private peerCanonicalFlowGeneration: string | null = null;
  private peerPayloadOriginGeneration: string | null = null;
  private peerMaxInFlightBytes: number | undefined;
  private peerMaxEnvelopeBytes: number | undefined;
  /** Highest canonical flow sequence this generation has sent an ack for. */
  private sentAckSeq = 0;
  /** Highest admitted flow sequence waiting for the coalesced ack send. */
  private pendingAckSeq = 0;
  private ackScheduled: ReturnType<typeof setImmediate> | null = null;

  private readonly unsubscribeExecutionCustody: (() => void) | undefined;

  constructor(private readonly options: SupervisorClientOptions) {
    this.unsubscribeExecutionCustody = options.onExecutionCustodyChanged
      ? options.executionCustody?.onCommitted((scopes) =>
          this.notifyExecutionCustodyChanged(scopes),
        )
      : undefined;
  }

  private notifyExecutionCustodyChanged(scopes: ExecutionCustodyChangedScopes): void {
    try {
      this.options.onExecutionCustodyChanged?.(scopes);
    } catch (error) {
      console.error("[supervisor] execution custody projection failed:", error);
    }
  }

  private rejectPendingRequests(error: Error): void {
    for (const [id, pending] of this.pendingRequests) {
      pending.reject(error);
      this.pendingRequests.delete(id);
    }
  }

  /** Detach the channel owned by `child` (private control pipe). */
  private releaseTransport(child: SupervisorHandle): void {
    const transport = this.transport;
    if (transport?.child !== child) return;
    this.transport = null;
    transport.channel.close();
  }

  private channelFor(child: SupervisorHandle): FramedIpcChannel<unknown, unknown> {
    const transport = this.transport;
    if (transport?.child === child) return transport.channel;
    throw new SupervisorUnavailableError();
  }

  private connected(child: SupervisorHandle | null): child is SupervisorHandle {
    return child !== null && this.transport?.child === child && this.transport.channel.isConnected;
  }

  private changeExecution(
    journal: ExecutionCustodyJournal,
    change: ExecutionChange,
  ): Promise<void> | void {
    const work = journal.transition(change);
    if (work) this.trackCustody(work);
    return work;
  }

  private readonly losingOwners = new Map<string, Promise<void>>();

  private retryLostControlledLaunches(): Promise<void> | undefined {
    const journal = this.options.executionCustody;
    if (!journal) return;
    const report = (error: unknown) =>
      this.options.reportError?.(error, { "poracode.feature_area": "supervisor" });
    for (const [operationId, owner] of this.controlledLaunchChildren) {
      if (owner.child === this.child || this.losingOwners.has(operationId)) continue;
      const release = () => {
        if (this.controlledLaunchChildren.get(operationId) === owner)
          this.controlledLaunchChildren.delete(operationId);
      };
      try {
        const receipt = journal.transition({ action: "markOwnerLost", operationId });
        if (!receipt) {
          release();
          continue;
        }
        const work = receipt
          .then(release, report)
          .finally(() => this.losingOwners.delete(operationId));
        this.losingOwners.set(operationId, work);
      } catch (error) {
        report(error);
      }
    }
    if (this.losingOwners.size)
      return Promise.all(this.losingOwners.values()).then(() => undefined);
    return undefined;
  }

  private recoverLostExecutorConnection(child: SupervisorHandle): void {
    const journal = this.options.executionCustody;
    const binding = this.executorBinding;
    if (!journal || !binding || binding.child !== child || this.disposed || this.stopPromise)
      return;
    const losses: Promise<void>[] = [];
    try {
      for (const [operationId, owner] of this.controlledLaunchChildren) {
        if (owner.child !== child) continue;
        const receipt = journal.transition({ action: "markOwnerLost", operationId });
        if (receipt)
          losses.push(
            receipt.then(() => {
              if (this.controlledLaunchChildren.get(operationId) === owner)
                this.controlledLaunchChildren.delete(operationId);
            }),
          );
        else this.controlledLaunchChildren.delete(operationId);
      }
      journal.forgetExecutorInstance(binding.executorInstanceId);
    } catch (error) {
      this.options.reportError?.(error, {
        "poracode.feature_area": "supervisor",
      });
      return;
    }
    this.executorBinding = undefined;
    this.reconciledExecutorChildren.delete(child);
    this.executorAdmissionPoisoned = undefined;
    const prior =
      this.executorHandshake?.child === child ? this.executorHandshake.promise : Promise.resolve();
    const recovery = Promise.all([prior.catch(() => undefined), ...losses]).then(() => {
      if (this.child !== child || this.disposed || this.stopPromise) return undefined;
      if (this.executorHandshake?.promise === recovery) this.executorHandshake = undefined;
      return this.executorAuthority(child);
    });
    this.trackCustody(recovery);
    this.executorHandshake = { child, promise: recovery };
    void recovery.catch((error) =>
      this.options.reportError?.(error, {
        "poracode.feature_area": "supervisor",
      }),
    );
  }

  private readonly pendingCustody = new Set<Promise<unknown>>();

  private trackCustody(work: Promise<unknown>): void {
    this.pendingCustody.add(work);
    const clear = () => {
      this.pendingCustody.delete(work);
    };
    void work.then(clear, clear);
  }

  private reset(error: Error): void {
    if (this.executorBinding) {
      try {
        this.options.executionCustody?.forgetExecutorInstance(
          this.executorBinding.executorInstanceId,
        );
      } catch (custodyError) {
        this.options.reportError?.(custodyError, {
          "poracode.feature_area": "supervisor",
        });
      }
      this.executorBinding = undefined;
    }
    this.executorHandshake = undefined;
    this.executorAdmissionPoisoned = undefined;
    this.rejectPendingRequests(error);
    // Install the barrier before calling observers. A re-entrant start must
    // not dispatch a new generation while the old status sweep is pending.
    const barrier = Promise.withResolvers<void>();
    this.resetPromise = barrier.promise;
    const finish = () => {
      if (this.resetPromise === barrier.promise) this.resetPromise = null;
      barrier.resolve();
    };
    // A failed reset keeps the barrier rejected. Starting another generation
    // would mix its live state with unconfirmed writes from the prior owner.
    void barrier.promise.catch((failure: unknown) =>
      this.options.reportError?.(failure, { "poracode.feature_area": "supervisor" }),
    );
    try {
      // A cancelled inventory request can still be committing a fence.
      // Join recovery before the next generation or the database close.
      const finishRecovery = () => {
        const lost = this.retryLostControlledLaunches();
        return lost ? lost.then(() => this.options.onReset()) : this.options.onReset();
      };
      const reset = this.pendingCustody.size
        ? Promise.allSettled(this.pendingCustody).then(finishRecovery)
        : finishRecovery();
      if (reset) void reset.then(finish, barrier.reject);
      else finish();
    } catch (failure) {
      barrier.reject(failure);
    }
  }

  /**
   * Launch the supervisor child unless one is already running. Idempotent
   * (P1-3): a duplicate boot path calling this while the supervisor is
   * healthy is a no-op, so it can never kill a working child mid-stream.
   * Use {@link restart} for explicit force-restart semantics.
   */
  start(): Promise<void> {
    if (this.disposed) throw new Error("Supervisor client is disposed.");
    if (this.restartPromise) return this.restartPromise;
    if (this.stopPromise) {
      const generation = this.launchGeneration;
      return this.stopPromise.then(() => {
        return generation === this.launchGeneration ? this.start() : undefined;
      });
    }
    return this.ensureLaunched();
  }

  /** Kill any running supervisor and launch a fresh child. */
  restart(): Promise<void> {
    if (this.disposed) throw new Error("Supervisor client is disposed.");
    if (this.restartPromise) return this.restartPromise;
    const stopping = this.stop(new Error("Supervisor restarting"));
    const generation = this.launchGeneration;
    this.restartPromise = stopping
      .then(async () => {
        if (this.disposed) throw new Error("Supervisor client is disposed.");
        if (generation !== this.launchGeneration) return;
        await this.ensureLaunched();
      })
      .finally(() => {
        this.restartPromise = null;
      });
    return this.restartPromise;
  }

  /**
   * The single fork funnel: settle {@link SupervisorClientOptions.prepareLaunch}
   * before spawning so `resolveExtraEnv` reads ingress state that is actually
   * up. Concurrent starts share one preparation flight; a stop or disposal
   * that lands while it is pending invalidates it instead of forking late.
   */
  private ensureLaunched(): Promise<void> {
    if (this.child) return Promise.resolve();
    if (this.launchPromise) return this.launchPromise;
    const prepareLaunch = this.options.prepareLaunch;
    const resetting = this.resetPromise;
    const generation = this.launchGeneration;
    const launching = (async () => {
      if (resetting) {
        await resetting;
        if (this.disposed || generation !== this.launchGeneration || this.child) return;
      }
      if (prepareLaunch) await prepareLaunch();
      if (this.disposed || generation !== this.launchGeneration || this.child) return;
      return this.launch(generation);
    })();
    this.launchPromise = launching;
    const clear = () => {
      if (this.launchPromise === launching) this.launchPromise = null;
    };
    void launching.then(clear, clear);
    return launching;
  }

  private pendingSpawn: Promise<SupervisorHandle> | null = null;

  private async launch(generation: number): Promise<void> {
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    this.resetPeerFlowControl();
    const extraEnv = this.options.resolveExtraEnv?.() ?? {};
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PORACODE_APP_VERSION: this.options.appVersion,
      PORACODE_IS_DEV: this.options.isDev ? "1" : "0",
      PORACODE_DATA_DIR: this.options.baseDir,
      PORACODE_SECRET_STORAGE_KEY: this.options.secretStorageKey,
      PORACODE_WSL_HELPERS_DIR: this.options.wslHelpersDir,
      ...(this.options.bundledSkillsDir
        ? { PORACODE_BUNDLED_SKILLS_DIR: this.options.bundledSkillsDir }
        : {}),
      ...(this.options.bundledPluginsDir
        ? { PORACODE_BUNDLED_PLUGINS_DIR: this.options.bundledPluginsDir }
        : {}),
      ...extraEnv,
    };
    if (this.options.executorStateDir) {
      for (const key of Object.keys(env)) {
        if (key.toUpperCase() === "PORACODE_EXECD_STATE_DIR") delete env[key];
      }
      env.PORACODE_EXECD_STATE_DIR = this.options.executorStateDir;
    }
    const launched = launchNativeSupervisor(
      this.options.supervisorPath,
      env,
      this.options.baseDir,
      this.options.transportFactory,
    );
    let child: SupervisorHandle;
    if (launched instanceof Promise) {
      this.pendingSpawn = launched;
      try {
        child = await launched;
      } finally {
        if (this.pendingSpawn === launched) this.pendingSpawn = null;
      }
    } else {
      // Keep the synchronous test/fixture launcher synchronous so a started
      // handle is published before the first caller can issue a request.
      child = launched;
    }
    // Stop/dispose can invalidate a native launch while its host request is
    // still pending. Reap that late handle before it can become current.
    if (this.disposed || generation !== this.launchGeneration) {
      await child.stop();
      return;
    }

    // Controlled terminal custody is unconditional on supported hosts: there is
    // no rollout opt-in or opt-out. A host journals a controlled launch only
    // when poracode-execd resolves, because an unresolvable executor must not
    // journal a controlled launch the supervisor cannot run under custody.
    const executorEnabled =
      (process.platform === "win32" ||
        process.platform === "darwin" ||
        process.platform === "linux") &&
      Boolean(
        resolveSupervisorExecdPath({
          resourcesDirectory: dirname(this.options.wslHelpersDir),
        }),
      );
    if (executorEnabled) this.executorEnabledChildren.add(child);

    this.child = child;
    const transport = child.ipcChannel;
    this.transport = { child, channel: transport };
    // An injected socket transport can fail before the child process exits.
    // Reject in-flight requests and detach instead of leaving callers parked
    // until the request timeout.
    transport.onClose((error) => {
      // Let the child's own close/exit cleanup run first when both fire for the
      // same event; a transport-only close still settles requests next tick.
      queueMicrotask(() => {
        if (this.transport?.channel !== transport) return;
        this.rejectPendingRequests(
          error ?? new Error("Supervisor transport closed before the supervisor exited."),
        );
        this.releaseTransport(child);
      });
    });
    if (typeof child.pid === "number") {
      if (this.options.preferUiResponsiveness) {
        try {
          setPriority(child.pid, osConstants.priority.PRIORITY_BELOW_NORMAL);
        } catch (error) {
          console.warn(
            "[poracode] failed to lower supervisor process priority:",
            error instanceof Error ? error.message : String(error),
          );
          this.options.reportError?.(error, {
            "poracode.feature_area": "process-lifecycle",
          });
        }
      }
      void this.options.assignPid?.(child.pid).catch((error) => {
        if (this.child !== child) return;
        console.error(
          "[poracode] failed to assign supervisor to Windows Job Object:",
          error instanceof Error ? error.message : String(error),
        );
        this.options.reportError?.(error, {
          "poracode.feature_area": "supervisor",
        });
      });
    }

    transport.onMessage((message) => {
      // Retiring-child events remain valid until channel closure, while its database is
      // still open. No message from an exited/replaced generation is accepted.
      if (this.child !== child) return;
      if (isSupervisorOutputShedSignal(message)) {
        this.options.onOutputShed?.(message.threadIds);
        return;
      }
      if (execdControlLostSchema.safeParse(message).success) {
        this.recoverLostExecutorConnection(child);
        return;
      }
      if (isSupervisorFlowControlCapabilities(message)) {
        this.peerFlowControlVersions = [...message.versions];
        this.peerSupportsCanonicalCredit = message.supportsCanonicalCredit === true;
        this.peerSupportsCanonicalAdmission =
          Array.isArray(message.canonicalAdmissionVersions) &&
          message.canonicalAdmissionVersions.includes(CANONICAL_ADMISSION_VERSION) &&
          typeof message.canonicalFlowGeneration === "string" &&
          message.canonicalFlowGeneration.length > 0 &&
          message.canonicalFlowGeneration.length <= CANONICAL_ADMISSION_MAX_ID_CHARS;
        this.peerCanonicalFlowGeneration =
          typeof message.canonicalFlowGeneration === "string"
            ? message.canonicalFlowGeneration
            : null;
        this.peerPayloadOriginGeneration =
          Array.isArray(message.runtimePayloadOriginVersions) &&
          message.runtimePayloadOriginVersions.includes(RUNTIME_PAYLOAD_ORIGIN_FORMAT_VERSION) &&
          isRuntimePayloadOriginGeneration(message.canonicalFlowGeneration)
            ? message.canonicalFlowGeneration
            : null;
        if (this.peerPayloadOriginGeneration !== null)
          this.sendFlowControl({
            control: "enable-runtime-payload-origins",
            version: RUNTIME_PAYLOAD_ORIGIN_FORMAT_VERSION,
            generation: this.peerPayloadOriginGeneration,
          });
        this.peerMaxInFlightBytes =
          typeof message.maxInFlightBytes === "number" ? message.maxInFlightBytes : undefined;
        this.peerMaxEnvelopeBytes =
          typeof message.maxEnvelopeBytes === "number" ? message.maxEnvelopeBytes : undefined;
        // A fresh advertisement is a fresh generation: acks refer to the new
        // ledger only. Any in-flight ack scheduled for the previous child is
        // dropped by its captured child/generation check.
        this.pendingAckSeq = 0;
        this.sentAckSeq = 0;
        this.options.onFlowControlReady?.();
        return;
      }
      if (isSupervisorReply(message)) {
        const pending = this.pendingRequests.get(message.replyTo);
        if (!pending) {
          return;
        }
        this.pendingRequests.delete(message.replyTo);
        if (message.ok) {
          // A successful reply cannot expose a snapshot preceding events
          // already received from this supervisor.
          const ingress = this.options.pendingRuntimeIngress?.();
          if (ingress) void ingress.then(() => pending.resolve(message.data), pending.reject);
          else pending.resolve(message.data);
        } else {
          const error = createSupervisorFailureError(message);
          this.supervisorReplyFailures.add(error);
          pending.reject(error);
        }
        return;
      }

      if (isCanonicalAdmissionMessage(message)) {
        if (
          !this.peerSupportsCanonicalAdmission ||
          message.generation !== this.peerCanonicalFlowGeneration
        )
          return;
        try {
          this.options.onCanonicalAdmission?.(message);
        } catch (error) {
          this.options.reportError?.(error, {
            "poracode.feature_area": "supervisor",
          });
        }
        return;
      }
      // Malformed private messages must never fall through to public events.
      if (typeof message !== "object" || message === null) return;
      if ("kind" in message) return;
      const event = message as SupervisorEvent;

      // A consumer throw must never become an uncaught exception inside the
      // backend host's IPC handler (it would drop every later event).
      try {
        const custody = admitRuntimePayloadOriginEnvelope(event, this.peerPayloadOriginGeneration);
        const publicEvent = stripRuntimePayloadOriginMetadata(event);
        if (publicEvent.type === "thread-exited") {
          try {
            const journal = this.options.executionCustody;
            for (const [operationId, owner] of this.controlledLaunchChildren) {
              // The writer validates the exact operation and generation in the
              // exit transaction. Never probe unrelated claims on the event loop.
              if (!journal || owner.child !== child || owner.scopeKey !== publicEvent.threadId)
                continue;
              const receipt = this.changeExecution(journal, {
                action: "observeScopeExit",
                operationId,
                scopeKey: publicEvent.threadId,
              });
              if (receipt)
                void receipt.catch((error) =>
                  this.options.reportError?.(error, { "poracode.feature_area": "supervisor" }),
                );
            }
          } catch (custodyError) {
            this.options.reportError?.(custodyError, {
              "poracode.feature_area": "supervisor",
            });
          }
        }
        if (custody) this.options.onEvent(publicEvent, custody);
        else this.options.onEvent(publicEvent);
      } catch (error) {
        this.options.reportError?.(error, {
          "poracode.feature_area": "supervisor",
        });
      }
    });

    child.on("close", (code) => {
      if (this.child !== child) {
        return;
      }
      // A child can exit before the microtask that settles its launch.
      // A replacement must observe recovery instead of that stale promise.
      this.launchPromise = null;
      this.child = null;
      this.releaseTransport(child);
      this.reset(new Error("Supervisor exited"));
      if (!this.disposed && this.retiringChild !== child && code !== 0) {
        const error = new Error(`Supervisor exited with code ${code ?? "unknown"}`);
        console.error(`[poracode] ${error.message}, restarting…`);
        this.options.reportError?.(error, {
          "poracode.feature_area": "supervisor",
        });
        this.restartTimer = setTimeout(() => {
          this.restartTimer = null;
          if (!this.disposed && !this.child) {
            void this.start().catch((restartError) =>
              this.options.reportError?.(restartError, {
                "poracode.feature_area": "supervisor",
              }),
            );
          }
        }, 1000);
      }
    });
    child.on("error", (error) => {
      if (this.child !== child) return;
      this.rejectPendingRequests(error);
      this.options.reportError?.(error, {
        "poracode.feature_area": "supervisor",
      });
    });
    if (
      this.executorEnabledChildren.has(child) &&
      this.options.recoverExecutorSession &&
      this.options.executionCustody
    ) {
      setImmediate(() => {
        if (this.child !== child || this.disposed || this.stopPromise) return;
        void this.options.executionCustody
          ?.getRecoveryExecutorBinding()
          .then((binding) => {
            if (!binding || this.child !== child || this.disposed || this.stopPromise) return;
            return this.executorAuthority(child);
          })
          .catch((error) =>
            this.options.reportError?.(error, {
              "poracode.feature_area": "supervisor",
            }),
          );
      });
    }
    // W3b: WSL executions survive a host/supervisor restart in the detached
    // daemon. Recover them in the same scheduling turn as the Windows executor
    // to leave the full 30 s orphan lease available for re-adoption.
    if (
      this.wslRecoveryAvailable() &&
      this.options.recoverExecutorSession &&
      this.options.executionCustody
    ) {
      setImmediate(() => {
        if (this.child !== child || this.disposed || this.stopPromise) return;
        const wsl = this.recoverWslExecutions(child);
        this.trackCustody(wsl);
        void wsl.catch((error) =>
          this.options.reportError?.(error, {
            "poracode.feature_area": "supervisor",
          }),
        );
      });
    }
    this.options.onStarted?.();
  }

  stop(error: Error): Promise<void> {
    // A stop also cancels a launch still in its preparation phase: the
    // pending flight observes the generation change and never forks.
    this.launchGeneration += 1;
    this.launchPromise = null;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    if (this.stopPromise) return this.stopPromise;
    const child = this.child;
    if (!child && this.pendingSpawn) {
      const stopping = this.pendingSpawn.then(
        (pending) => pending.stop(),
        () => undefined,
      );
      this.stopPromise = stopping.finally(() => {
        this.stopPromise = null;
      });
      return this.stopPromise;
    }
    if (!child) return this.resetPromise ?? Promise.resolve();
    this.rejectPendingRequests(error);
    this.retiringChild = child;
    this.stopPromise = child
      .stop()
      .then(async () => {
        this.releaseTransport(child);
        if (this.child === child) {
          this.child = null;
          this.reset(error);
        }
        if (this.resetPromise) await this.resetPromise;
      })
      .finally(() => {
        if (this.retiringChild === child) this.retiringChild = null;
        this.stopPromise = null;
      });
    return this.stopPromise;
  }

  setOutputBackpressured(paused: boolean): void {
    this.sendFlowControl({ control: "set-output-backpressure", paused });
  }

  /**
   * B1 persistence backpressure. Only sent when the current child advertised
   * `SUPERVISOR_EVENT_BACKPRESSURE_VERSION`; a legacy peer is left untouched so
   * it can never misread the control as terminal-output pressure.
   *
   * `threadIds` scopes a stop to the refused threads. The host grants the
   * canonical credit window here too, echoed with the child's boot generation;
   * a legacy or restarted peer is never told about a window it does not honor.
   */
  setEventBackpressured(
    paused: boolean,
    reason?: "host-persistence-degraded" | "host-persistence-refusing",
    options: {
      threadIds?: readonly string[];
      canonicalCreditBytes?: number;
      canonicalAckSeq?: number;
    } = {},
  ): void {
    if (!this.peerFlowControlVersions.includes(SUPERVISOR_EVENT_BACKPRESSURE_VERSION)) return;
    const { canonicalCreditBytes, canonicalAckSeq, threadIds } = options;
    const creditFields =
      this.peerSupportsCanonicalCredit &&
      this.peerCanonicalFlowGeneration !== null &&
      typeof canonicalCreditBytes === "number"
        ? {
            canonicalCreditBytes,
            canonicalFlowGeneration: this.peerCanonicalFlowGeneration,
            ...(typeof canonicalAckSeq === "number" ? { canonicalAckSeq } : {}),
          }
        : {};
    this.sendFlowControl({
      control: "set-event-backpressure",
      paused,
      ...(reason !== undefined ? { reason } : {}),
      ...(threadIds && threadIds.length > 0 ? { threadIds: [...threadIds] } : {}),
      ...creditFields,
    });
  }

  /**
   * B1 admission acknowledgment: the host resolved every canonical `flowSeq` at
   * or below `flowSeq` (admitted or explicitly refused). The client coalesces
   * acks into one control message per macrotask and drops any ack whose child
   * or boot generation changed before the send, so a pre-restart sequence can
   * never free bytes in a new supervisor's ledger. Called only AFTER the host's
   * persist outcome for that envelope. Resolved envelopes still release credit
   * while that same child retires, so its held final events can reach the host.
   */
  acknowledgeCanonicalFlow(flowSeq: number): void {
    const child = this.child;
    if (!this.connected(child) || (this.disposed && this.retiringChild !== child)) return;
    if (!this.peerSupportsCanonicalCredit || this.peerCanonicalFlowGeneration === null) return;
    if (!Number.isInteger(flowSeq) || flowSeq <= 0) return;
    if (flowSeq <= this.sentAckSeq || flowSeq <= this.pendingAckSeq) return;
    this.pendingAckSeq = flowSeq;
    if (this.ackScheduled) return;
    const generation = this.peerCanonicalFlowGeneration;
    this.ackScheduled = setImmediate(() => {
      this.ackScheduled = null;
      const ackSeq = this.pendingAckSeq;
      if (ackSeq <= this.sentAckSeq) return;
      if (this.child !== child || this.peerCanonicalFlowGeneration !== generation) return;
      this.sentAckSeq = ackSeq;
      this.sendFlowControl({
        control: "ack-canonical-flow",
        ackSeq,
        generation,
      });
    });
    this.ackScheduled.unref?.();
  }

  /**
   * Forward one durable write-back acknowledgement toward the executor
   * (execd v4). Fire-and-forget control-plane traffic: loss permits
   * retransmission, never release, and acks must flow while output is
   * backpressured. Host-side ledger commits are monotone per generation, so
   * no coalescing is required for correctness.
   */
  sendExecdOutputAck(commit: {
    executionGenerationId: string;
    streamGenerationId: string;
    committedHighWaterByte: number;
  }): void {
    this.sendFlowControl({
      control: "execd-output-ack",
      executionGenerationId: commit.executionGenerationId,
      streamGenerationId: commit.streamGenerationId,
      committedHighWaterByte: commit.committedHighWaterByte,
    });
  }

  /** Flow-control vocabulary advertised by the current child (tests/diagnostics). */
  sendCanonicalAdmissionControl(control: CanonicalAdmissionControl): void {
    if (
      !this.peerSupportsCanonicalAdmission ||
      control.generation !== this.peerCanonicalFlowGeneration
    )
      return;
    this.sendFlowControl(control);
  }

  /** Flow-control vocabulary advertised by the current child (tests/diagnostics). */
  getPeerFlowControlVersions(): number[] {
    return [...this.peerFlowControlVersions];
  }

  /**
   * Positive lifecycle absence proof for destructive cleanup (H2). True only
   * when this client owns NO supervisor process and no lifecycle transition —
   * start, stop, restart, a retiring child, or a scheduled auto-restart — can
   * still produce one, so no runtime process in this host can still act.
   *
   * A merely disconnected child, a pending restart, or a generic
   * "supervisor unavailable" rejection is NOT proof; the caller treats only
   * `true` as confirmation that a runtime cannot exist. A supervisor can be
   * started lazily later, but this answer is about the instant of the check:
   * cleanup that observed absence is retried on the next boot for any rows
   * written after this point (a runtime cannot be running a row that has no
   * row yet).
   */
  isSupervisorProvenAbsent(): boolean {
    return (
      this.child === null &&
      this.retiringChild === null &&
      this.launchPromise === null &&
      this.stopPromise === null &&
      this.restartPromise === null &&
      this.restartTimer === null
    );
  }

  /** Canonical credit capability advertised by the current child (tests/diagnostics). */
  getPeerCanonicalCapabilities(): {
    supportsCanonicalCredit: boolean;
    generation: string | null;
    maxInFlightBytes?: number;
    maxEnvelopeBytes?: number;
    admissionVersion?: typeof CANONICAL_ADMISSION_VERSION;
  } {
    return {
      supportsCanonicalCredit: this.peerSupportsCanonicalCredit,
      generation: this.peerCanonicalFlowGeneration,
      ...(this.peerSupportsCanonicalAdmission
        ? { admissionVersion: CANONICAL_ADMISSION_VERSION }
        : {}),
      ...(this.peerMaxInFlightBytes !== undefined
        ? { maxInFlightBytes: this.peerMaxInFlightBytes }
        : {}),
      ...(this.peerMaxEnvelopeBytes !== undefined
        ? { maxEnvelopeBytes: this.peerMaxEnvelopeBytes }
        : {}),
    };
  }

  private resetPeerFlowControl(): void {
    this.peerPayloadOriginGeneration = null;
    this.peerFlowControlVersions = [];
    this.peerSupportsCanonicalCredit = false;
    this.peerSupportsCanonicalAdmission = false;
    this.peerCanonicalFlowGeneration = null;
    this.peerMaxInFlightBytes = undefined;
    this.peerMaxEnvelopeBytes = undefined;
    this.pendingAckSeq = 0;
    this.sentAckSeq = 0;
  }

  private sendFlowControl(message: SupervisorFlowControl): void {
    const child = this.child;
    if (!this.connected(child)) return;
    const transport = this.transport?.child === child ? this.transport.channel : null;
    if (!transport?.isConnected) return;
    if (
      (this.disposed || this.stopPromise) &&
      (message.control !== "ack-canonical-flow" || this.retiringChild !== child)
    )
      return;
    try {
      transport.send(message, (error) => {
        if (this.child !== child) return;
        if (error) {
          this.options.reportError?.(error, {
            "poracode.feature_area": "supervisor",
          });
        }
      });
    } catch (error) {
      this.options.reportError?.(error, {
        "poracode.feature_area": "supervisor",
      });
    }
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposed = true;
    for (const threadId of this.threadMutationTails.keys()) {
      this.cancelQueuedThreadMutations(threadId);
    }
    this.disposePromise = (async () => {
      try {
        await this.stop(new Error("Supervisor exited"));
      } finally {
        try {
          await this.drainThreadMutations();
        } finally {
          this.unsubscribeExecutionCustody?.();
        }
      }
    })();
    return this.disposePromise;
  }

  /** Join queued compound operations before their owning database can close. */
  private async drainThreadMutations(): Promise<void> {
    while (this.threadMutationTails.size > 0) {
      await Promise.all([...this.threadMutationTails.values()]);
    }
  }

  /** Hold the per-thread mutation lock across a multi-step backend operation. */
  runThreadMutation<Result>(threadId: string, operation: () => Promise<Result>): Promise<Result> {
    if (!threadId) throw new Error("A thread mutation requires a thread id.");
    if (this.disposed) return Promise.reject(new Error("Supervisor client is disposed."));
    const previous = this.threadMutationTails.get(threadId);
    const epoch = this.threadMutationEpochs.get(threadId) ?? 0;
    const invoke = (): Promise<Result> => {
      if ((this.threadMutationEpochs.get(threadId) ?? 0) !== epoch) {
        return Promise.reject(new Error("Thread mutation was cancelled by a control operation."));
      }
      try {
        return Promise.resolve(operation());
      } catch (error) {
        return Promise.reject(error);
      }
    };
    // Invoke the first operation synchronously so a control call in the same
    // turn cannot overtake its admission. Later operations wait for the tail.
    const current = previous ? previous.then(invoke, invoke) : invoke();
    const settled = current.then(
      () => undefined,
      () => undefined,
    );
    this.threadMutationTails.set(threadId, settled);
    void settled.then(() => {
      if (this.threadMutationTails.get(threadId) === settled) {
        this.threadMutationTails.delete(threadId);
      }
    });
    return current;
  }

  private cancelQueuedThreadMutations(threadId: string): void {
    this.threadMutationEpochs.set(threadId, (this.threadMutationEpochs.get(threadId) ?? 0) + 1);
  }

  /** Ignore only the expected control calls made by the compound operation itself. */
  captureThreadControlState(threadId: string, expectedControls = 0): () => boolean {
    const expectedEpoch = (this.threadMutationEpochs.get(threadId) ?? 0) + expectedControls;
    return () => !this.disposed && (this.threadMutationEpochs.get(threadId) ?? 0) === expectedEpoch;
  }

  async call<Name extends SupervisorProcedureName>(
    type: Name,
    payload: IpcProcedurePayload<Name>,
    options: SupervisorCallOptions = {},
  ): Promise<IpcProcedureResult<Name>> {
    const threadId = threadIdForProcedure(type, payload);
    if (
      !options.skipThreadMutation &&
      threadId !== undefined &&
      THREAD_CANCELLING_PROCEDURES.has(type)
    ) {
      this.cancelQueuedThreadMutations(threadId);
    }
    if (
      !options.skipThreadMutation &&
      threadId !== undefined &&
      THREAD_EXCLUSIVE_PROCEDURES.has(type)
    ) {
      return this.runThreadMutation(threadId, () =>
        this.callUncoordinated(type, payload, options),
      ) as Promise<IpcProcedureResult<Name>>;
    }
    const result = this.callUncoordinated(type, payload, options);
    if (type === "interruptThread" && threadId && this.options.confirmThreadStop) {
      const reply = await result;
      await this.options.confirmThreadStop(threadId);
      return reply;
    }
    return result;
  }

  /**
   * On-demand admission diagnostics that never spawns a supervisor to satisfy
   * the read and never parks behind a stop/restart transition. A stopped
   * supervisor reports `unavailable`, and so does an older supervisor that
   * does not know the procedure or a supervisor that misses the diagnostics
   * deadline, so callers (`/metrics`) can omit the field instead of
   * fabricating zeroes.
   *
   * Concurrent peeks coalesce into one supervisor request — the loopback
   * `/metrics` probe can be polled by several operators at once, and one
   * request per burst bounds IPC traffic. The shared promise retires as soon
   * as it settles, so the next peek is always a fresh read.
   */
  peekResourceAdmissionStatus(): Promise<ResourceAdmissionPeek> {
    const inFlight = this.peekInFlight;
    if (inFlight) return inFlight;
    const peek = this.readResourceAdmissionStatus().finally(() => {
      if (this.peekInFlight === peek) this.peekInFlight = null;
    });
    this.peekInFlight = peek;
    return peek;
  }

  private async readResourceAdmissionStatus(): Promise<ResourceAdmissionPeek> {
    try {
      const status = await this.call(
        "getResourceAdmissionStatus",
        {},
        {
          startIfNeeded: false,
          requestTimeoutMs: DIAGNOSTICS_REQUEST_TIMEOUT_MS,
        },
      );
      return { kind: "available", status };
    } catch (error) {
      return {
        kind: "unavailable",
        reason:
          error instanceof SupervisorUnavailableError
            ? "supervisor-not-running"
            : "supervisor-error",
      };
    }
  }

  /**
   * Host-visible WSL execution capability: a staged helper. The wire version
   * (v1 vs v2 continuity) is negotiated inside the supervisor, so staging is
   * the only witness this process can check before a launch; a v1 handshake
   * stays honest through the supervisor's protocol refusal.
   */
  private wslExecutionContinuityAvailable(): boolean {
    return hasStagedWslexecHelper(this.options.wslHelpersDir);
  }

  /** W3b recovery is only meaningful on a Windows host with a staged helper. */
  private wslRecoveryAvailable(): boolean {
    return process.platform === "win32" && this.wslExecutionContinuityAvailable();
  }

  private async requestWslRecovery(
    child: SupervisorHandle,
    request: WslExecutionAuthorityRequest,
  ): Promise<WslExecutionAuthorityReply> {
    const reply = await this.sendRequest<unknown>(
      child,
      WSL_EXECUTION_AUTHORITY_REQUEST,
      request,
      WSL_RECOVERY_REQUEST_TIMEOUT_MS,
    );
    const parsed = wslExecutionAuthorityReplySchema.safeParse(reply);
    if (!parsed.success) throw new Error("Invalid WSL recovery reply.");
    return parsed.data;
  }

  /** A corrupt terminal is unavailable for reattachment. Keep reconciling
   * independent executions while their orphan leases are still live. */
  private async recoverySnapshot(threadId: string, executionId: string, expectedRoot?: string) {
    try {
      const result = await this.options.recoverExecutorSession?.(threadId, executionId);
      if (
        result &&
        (result.session.threadId !== threadId ||
          (expectedRoot !== undefined && result.ledger && result.ledger.rootId !== expectedRoot))
      ) {
        throw new Error("Terminal recovery identity differs.");
      }
      return result;
    } catch (error) {
      this.options.reportError?.(error, { "poracode.feature_area": "supervisor" });
      return undefined;
    }
  }

  /**
   * W3b host-restart recovery pass. It mirrors the Windows sequence: the
   * journal was already taken over at boot (running -> reconciling), the
   * daemon inventory is the authoritative live set, and each claim is either
   * readopt+attached at the durable ledger high-water, collected from its
   * retired final record, or fenced unresolved. No step fabricates continuity
   * or retirement.
   */
  private async recoverWslExecutions(child: SupervisorHandle): Promise<void> {
    const journal = this.options.executionCustody;
    if (!journal || !this.options.recoverExecutorSession || this.child !== child) return;
    // Inventory first for classified claims. Keep at most one transcript in
    // this loop and never prefetch Windows transcripts in the WSL pass.
    const distros = new Set<string>();
    const recovery = await journal.wslRecoverySnapshot();
    for (const claim of recovery.claims) {
      if (this.child !== child || this.disposed || this.stopPromise) return;
      if (claim.wslDistro) {
        distros.add(claim.wslDistro);
        continue;
      }
      // Pre-classification journals need the persisted location to route
      // inventory. Read a fresh snapshot only if the execution is returned.
      const snapshot = await this.recoverySnapshot(claim.scopeKey, claim.executionGenerationId);
      if (this.child !== child || this.disposed || this.stopPromise) return;
      if (snapshot?.session.projectLocation.kind !== "wsl") continue;
      const distro = snapshot.session.projectLocation.distro;
      try {
        await journal.updateWslRecovery({
          action: "classifyWsl",
          executionGenerationId: claim.executionGenerationId,
          distro,
        });
        distros.add(distro);
      } catch (error) {
        this.options.reportError?.(error, { "poracode.feature_area": "supervisor" });
      }
    }
    for (const distro of recovery.distros) distros.add(distro);
    for (const distro of distros) {
      if (this.child !== child || this.disposed || this.stopPromise) return;
      let inventory: Extract<WslExecutionAuthorityReply, { ok: true; action: "inventory" }>;
      try {
        const reply = await this.requestWslRecovery(child, {
          version: WSL_RECOVERY_PROTOCOL_VERSION,
          action: "inventory",
          distro,
        });
        if (!reply.ok) {
          if (reply.code !== "EUNAVAIL" && reply.code !== "EPROTOCOL")
            this.options.reportError?.(
              new Error(`WSL recovery inventory for "${distro}" was refused: ${reply.detail}`),
              { "poracode.feature_area": "supervisor" },
            );
          // Without an authoritative inventory these claims cannot be
          // re-adopted or retired; fence them instead of leaving them
          // reconciling forever on a stale snapshot.
          await this.fenceWslRecoveryDistro(journal, distro);
          continue;
        }
        if (reply.action !== "inventory") {
          await this.fenceWslRecoveryDistro(journal, distro);
          continue;
        }
        inventory = reply;
      } catch (error) {
        this.options.reportError?.(error, {
          "poracode.feature_area": "supervisor",
        });
        if (this.child !== child || this.disposed || this.stopPromise) return;
        // A timed-out inventory must never fall through to readopt: the daemon
        // may already have retired these executions and attaching stale
        // claims would resurrect a dead pty.
        await this.fenceWslRecoveryDistro(journal, distro);
        continue;
      }
      let reconciled;
      try {
        reconciled = await journal.reconcileWslInventory({
          rootId: journal.authority.rootId,
          distro,
          daemonInstanceId: inventory.executorInstanceId,
          items: inventory.items,
        });
      } catch (error) {
        this.options.reportError?.(error, {
          "poracode.feature_area": "supervisor",
        });
        await this.fenceWslRecoveryDistro(journal, distro);
        continue;
      }
      for (const entry of reconciled.live) {
        if (this.child !== child || this.disposed || this.stopPromise) return;
        const executionId = entry.claim.executionGenerationId;
        const snapshot = await this.recoverySnapshot(
          entry.claim.scopeKey,
          executionId,
          inventory.executorInstanceId,
        );
        if (this.child !== child || this.disposed || this.stopPromise) return;
        const { session, ledger } = snapshot ?? {};
        const currentClaim = await journal.readRecoveryClaim(executionId);
        if (this.child !== child || this.disposed || this.stopPromise) return;
        if (
          !currentClaim ||
          currentClaim.desiredState !== "run" ||
          currentClaim.state !== entry.claim.state ||
          currentClaim.leaseId !== entry.claim.leaseId
        )
          continue;
        const item = inventory.items.find((value) => value.executionId === executionId);
        if (
          !session ||
          !item ||
          session.projectLocation.kind !== "wsl" ||
          session.projectLocation.distro !== distro
        ) {
          await journal.updateWslRecovery({
            action: "fenceWslClaim",
            executionGenerationId: executionId,
          });
          continue;
        }
        const highWater = ledger?.highWaterByte ?? 0;
        // A missing ledger row never means continuity: a random generation can
        // never match the daemon, so the readopt answers "replaced".
        const streamGenerationId = ledger?.streamGenerationId ?? randomUUID();
        let operationId: string;
        try {
          operationId = await journal.prepareWslReAdoption({
            executionGenerationId: executionId,
            distro,
            daemonInstanceId: inventory.executorInstanceId,
            highWater,
            streamGenerationId,
          });
          if (this.child !== child || this.disposed || this.stopPromise) {
            await journal.rejectWslReAdoption(operationId);
            return;
          }
          await journal.markWslReAdoptionDispatching(operationId);
          if (this.child !== child || this.disposed || this.stopPromise) {
            await journal.markWslReAdoptionAmbiguous(operationId);
            return;
          }
        } catch (error) {
          this.options.reportError?.(error, {
            "poracode.feature_area": "supervisor",
          });
          await journal.updateWslRecovery({
            action: "fenceWslClaim",
            executionGenerationId: executionId,
          });
          continue;
        }
        try {
          const readopted = await this.requestWslRecovery(child, {
            version: WSL_RECOVERY_PROTOCOL_VERSION,
            action: "readopt",
            distro,
            executionId,
            highWater,
            streamGenerationId,
          });
          if (!readopted.ok || readopted.action !== "readopt") {
            await journal.rejectWslReAdoption(operationId);
            await journal.updateWslRecovery({
              action: "fenceWslClaim",
              executionGenerationId: executionId,
            });
            continue;
          }
          if (
            readopted.executorInstanceId !== inventory.executorInstanceId ||
            readopted.pid !== item.pid ||
            (readopted.processStart !== undefined &&
              item.processStart !== undefined &&
              readopted.processStart !== item.processStart)
          ) {
            await journal.rejectWslReAdoption(operationId);
            await journal.updateWslRecovery({
              action: "fenceWslClaim",
              executionGenerationId: executionId,
            });
            continue;
          }
          if (readopted.state === "final") {
            // The execution retired after the inventory snapshot. The readopt
            // was served from the daemon's final record, so a live attach
            // would own a pty with no lifecycle. Reconcile the daemon's final
            // evidence through the inventory rules, then collect the record.
            await journal.rejectWslReAdoption(operationId);
            const finalItem = readopted.finalItem;
            if (!finalItem) {
              await journal.updateWslRecovery({
                action: "fenceWslClaim",
                executionGenerationId: executionId,
              });
              continue;
            }
            let settled: Awaited<ReturnType<ExecutionCustodyJournal["reconcileWslInventory"]>>;
            try {
              settled = await journal.reconcileWslInventory({
                rootId: journal.authority.rootId,
                distro,
                daemonInstanceId: inventory.executorInstanceId,
                items: inventory.items.map((value) =>
                  value.executionId === executionId ? finalItem : value,
                ),
              });
            } catch (error) {
              this.options.reportError?.(error, {
                "poracode.feature_area": "supervisor",
              });
              await journal.updateWslRecovery({
                action: "fenceWslClaim",
                executionGenerationId: executionId,
              });
              continue;
            }
            const finalEntry = settled.finals.find(
              (value) => value.claim.executionGenerationId === executionId,
            );
            if (!finalEntry) {
              await journal.updateWslRecovery({
                action: "fenceWslClaim",
                executionGenerationId: executionId,
              });
              continue;
            }
            await this.collectWslFinal(
              child,
              distro,
              finalEntry,
              session,
              highWater,
              readopted.streamGenerationId,
            );
            continue;
          }
          const attached = await this.requestWslRecovery(child, {
            version: WSL_RECOVERY_PROTOCOL_VERSION,
            action: "attach",
            distro,
            executionId,
            highWater,
            streamGenerationId: readopted.streamGenerationId,
            operationSeq: entry.operationSeq ?? 1,
            leaseId: entry.claim.leaseId ?? executionId,
            scopeKey: entry.claim.scopeKey,
            pid: readopted.pid,
            ...(readopted.processStart ? { processStart: readopted.processStart } : {}),
            cols: DEFAULT_TERMINAL_SIZE.cols,
            rows: DEFAULT_TERMINAL_SIZE.rows,
            session,
          });
          if (!attached.ok) {
            await journal.markWslReAdoptionAmbiguous(operationId);
            this.options.reportError?.(
              new Error(
                `WSL recovered session for "${entry.claim.scopeKey}" was not attached: ${attached.detail}`,
              ),
              { "poracode.feature_area": "supervisor" },
            );
            continue;
          }
          await journal.completeWslReAdoption(operationId, {
            daemonInstanceId: inventory.executorInstanceId,
            pid: readopted.pid,
            ...(readopted.processStart ? { processStart: readopted.processStart } : {}),
            verdict: readopted.verdict,
            streamGenerationId: readopted.streamGenerationId,
            highWater,
          });
        } catch (error) {
          await journal.markWslReAdoptionAmbiguous(operationId);
          this.options.reportError?.(error, {
            "poracode.feature_area": "supervisor",
          });
        }
      }
      for (const entry of reconciled.finals) {
        if (this.child !== child || this.disposed || this.stopPromise) return;
        const executionId = entry.claim.executionGenerationId;
        const snapshot = await this.recoverySnapshot(
          entry.claim.scopeKey,
          executionId,
          inventory.executorInstanceId,
        );
        if (this.child !== child || this.disposed || this.stopPromise) return;
        const { session, ledger } = snapshot ?? {};
        if (
          !session ||
          session.projectLocation.kind !== "wsl" ||
          session.projectLocation.distro !== distro
        )
          continue;
        const highWater = ledger?.highWaterByte ?? 0;
        const streamGenerationId = ledger?.streamGenerationId ?? randomUUID();
        await this.collectWslFinal(child, distro, entry, session, highWater, streamGenerationId);
      }
    }
  }

  /**
   * Fence every claim this recovery pass could have offered to the daemon for
   * one distro. Missing or timed-out inventory is not evidence of anything:
   * the claims become unresolved and can never be re-adopted from the stale
   * snapshot.
   */
  private async fenceWslRecoveryDistro(
    journal: ExecutionCustodyJournal,
    distro: string,
  ): Promise<void> {
    try {
      await journal.updateWslRecovery({ action: "fenceWslDistro", distro });
    } catch (error) {
      this.options.reportError?.(error, { "poracode.feature_area": "supervisor" });
    }
  }

  private async collectWslFinal(
    child: SupervisorHandle,
    distro: string,
    entry: WslRecoveryClaim,
    session: ExecdRecoverySession,
    highWater: number,
    streamGenerationId: string,
  ): Promise<void> {
    try {
      const collected = await this.requestWslRecovery(child, {
        version: WSL_RECOVERY_PROTOCOL_VERSION,
        action: "collect-final",
        distro,
        executionId: entry.claim.executionGenerationId,
        highWater,
        streamGenerationId,
        operationSeq: entry.operationSeq ?? 1,
        leaseId: entry.claim.leaseId ?? entry.claim.executionGenerationId,
        scopeKey: entry.claim.scopeKey,
        cols: DEFAULT_TERMINAL_SIZE.cols,
        rows: DEFAULT_TERMINAL_SIZE.rows,
        session,
      });
      // An already-released final record is idempotent success for the host:
      // the claim is retired by the inventory and nothing is lost.
      if (!collected.ok && collected.code !== "ENOEXECUTION")
        this.options.reportError?.(
          new Error(
            `WSL final record for "${entry.claim.scopeKey}" was not collected: ${collected.detail}`,
          ),
          { "poracode.feature_area": "supervisor" },
        );
    } catch (error) {
      this.options.reportError?.(error, {
        "poracode.feature_area": "supervisor",
      });
    }
  }

  private executorAuthority(child: SupervisorHandle): Promise<string | undefined> {
    if (!this.executorEnabledChildren.has(child)) return Promise.resolve(undefined);
    if (this.executorHandshake?.child === child) return this.executorHandshake.promise;
    const journal = this.options.executionCustody;
    if (!journal) return Promise.reject(new Error("Executor custody is unavailable."));
    const current = () => {
      if (this.child !== child || !this.connected(child) || this.stopPromise || this.restartPromise)
        throw new Error("Supervisor changed during executor authority negotiation.");
    };
    const request = async (payload: unknown) => {
      const result = await this.sendRequest(
        child,
        EXECD_AUTHORITY_REQUEST,
        payload,
        REQUEST_TIMEOUT_MS,
      );
      current();
      const parsed = execdControlReplySchema.safeParse(result);
      if (!parsed.success) throw new Error("Invalid executor authority reply.");
      return parsed.data;
    };
    const promise = (async () => {
      current();
      const initial = journal.authority;
      let authority: ExecdAuthority = {
        rootId: initial.rootId,
        rootEpoch: initial.rootEpoch,
        authorityInstanceId: initial.authorityInstanceId,
      };
      let previous = await journal.getRecoveryExecutorBinding();
      current();
      if (previous?.pid) {
        try {
          process.kill(previous.pid, 0);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ESRCH") previous = undefined;
          else
            throw new Error("Executor process availability could not be established.", {
              cause: error,
            });
        }
      }
      const executorInstanceId = previous?.executorInstanceId ?? randomUUID();
      const pipeEndpoint =
        previous?.pipeEndpoint ??
        (process.platform === "win32"
          ? `\\\\.\\pipe\\poracode-execd-${authority.rootId}-${executorInstanceId}`
          : posixExecdSocketPath(this.options.executorStateDir, executorInstanceId));
      const controlKey = previous?.controlKey ?? randomBytes(32).toString("hex");
      const incarnation = await journal.provisionExecutor({
        executorInstanceId,
        pipeEndpoint,
        controlKey,
      });
      current();
      const storeMode = (await journal.readExecutorWitness()) ? "open" : "create";
      current();
      const response = await request({
        version: EXECD_CONTROL_VERSION,
        action: "prepare",
        authority,
        provisioning: {
          rootId: authority.rootId,
          executorInstanceId,
          pipeEndpoint,
          controlKey,
          protocolVersion: EXECD_SERVICE_PROTOCOL_VERSION,
          storeMode,
        },
        incarnation,
        reconnect: previous !== undefined,
        ...(previous?.executorStoreId && previous.pid && previous.bootId && previous.creationTicks
          ? {
              expected: {
                executorStoreId: previous.executorStoreId,
                pid: previous.pid,
                bootId: previous.bootId,
                creationTicks: previous.creationTicks,
              },
            }
          : {}),
      });
      if ("unavailable" in response) {
        if (await journal.readExecutorWitness())
          throw new Error("Witnessed executor is unavailable.");
        return undefined;
      }
      if (!("ready" in response) || response.ready.type !== "service-ready")
        throw new Error("Executor service did not identify itself.");
      const ready = response.ready;
      if (ready.rootId !== authority.rootId || ready.executorInstanceId !== executorInstanceId)
        throw new Error("Executor root or instance identity differs.");
      const last = this.lastOfferedExecutor;
      const knownSameAuthority =
        last?.storeId === ready.executorStoreId &&
        last.authority.rootId === authority.rootId &&
        last.authority.rootEpoch === authority.rootEpoch &&
        last.authority.authorityInstanceId === authority.authorityInstanceId;
      if (
        ready.highestAcceptedEpoch > authority.rootEpoch ||
        (ready.highestAcceptedEpoch === authority.rootEpoch && !knownSameAuthority)
      ) {
        const next = await journal.advanceExecutorEpoch(ready.highestAcceptedEpoch);
        current();
        authority = {
          rootId: next.rootId,
          rootEpoch: next.rootEpoch,
          authorityInstanceId: next.authorityInstanceId,
        };
      }
      const offered = await request({
        version: EXECD_CONTROL_VERSION,
        action: "offer",
        authority,
      });
      if (!("barrier" in offered) || offered.barrier.type !== "barrier")
        throw new Error("Executor did not establish its inventory barrier.");
      const barrier = offered.barrier;
      await journal.registerExecutor({
        rootId: ready.rootId,
        executorInstanceId: ready.executorInstanceId,
        executorStoreId: ready.executorStoreId,
        highestAcceptedEpoch: ready.highestAcceptedEpoch,
        highestAdmittedOperationSeq: ready.highestAdmittedOperationSeq,
        pid: ready.pid,
        bootId: ready.bootId,
        creationTicks: ready.creationTicks,
      });
      current();
      this.executorBinding = {
        child,
        executorInstanceId: ready.executorInstanceId,
        ready,
      };
      if (barrier.items.some((item) => item.operationSeq > barrier.highestAdmittedOperationSeq))
        throw new Error("Invalid executor inventory item.");
      if (
        barrier.rootId !== authority.rootId ||
        barrier.rootEpoch !== authority.rootEpoch ||
        barrier.authorityInstanceId !== authority.authorityInstanceId ||
        barrier.executorStoreId !== ready.executorStoreId ||
        barrier.highestAcceptedEpoch > authority.rootEpoch
      ) {
        await journal.reportBarrierConflict(ready.executorInstanceId, {
          rootId: barrier.rootId,
          rootEpoch: barrier.rootEpoch,
          authorityInstanceId: barrier.authorityInstanceId,
          executorStoreId: barrier.executorStoreId,
          highestAcceptedEpoch: barrier.highestAcceptedEpoch,
          highestAdmittedOperationSeq: barrier.highestAdmittedOperationSeq,
        });
        current();
        throw new Error("Executor inventory identity differs.");
      }
      this.lastOfferedExecutor = { storeId: ready.executorStoreId, authority };
      await journal.reconcileExecutorInventory({
        rootId: authority.rootId,
        rootEpoch: authority.rootEpoch,
        authorityInstanceId: authority.authorityInstanceId,
        executorInstanceId: ready.executorInstanceId,
        executorStoreId: barrier.executorStoreId,
        highestAcceptedEpoch: barrier.highestAcceptedEpoch,
        highestAdmittedOperationSeq: barrier.highestAdmittedOperationSeq,
        items: barrier.items,
      });
      current();
      const opened = await request({
        version: EXECD_CONTROL_VERSION,
        action: "open",
        authority,
      });
      if (
        !("opened" in opened) ||
        opened.opened.type !== "opened" ||
        opened.opened.rootId !== authority.rootId ||
        opened.opened.rootEpoch !== authority.rootEpoch ||
        opened.opened.authorityInstanceId !== authority.authorityInstanceId
      )
        throw new Error("Executor epoch acknowledgement differs.");
      await journal.openExecutorEpoch({
        ...authority,
        executorInstanceId: ready.executorInstanceId,
        controllerIncarnation: incarnation,
      });
      current();
      for (const item of barrier.items) {
        // The executor completes exit-driven retirement internally but keeps
        // the unacknowledged tail under acknowledgement discipline, so the
        // final range — not an "exited" inventory state — identifies a
        // collectable record. A missing exit code cannot be fabricated into a
        // collect-final request and is reconciled through the inventory.
        if (item.finalFromByte !== null && item.finalToByte !== null && item.exitCode !== null) {
          const snapshot = await this.recoverySnapshot(
            item.scopeKey,
            item.executionGenerationId,
            authority.rootId,
          );
          current();
          if (!snapshot) continue;
          const { session, ledger: highWater } = snapshot;
          const committedHighWaterByte = Math.max(
            highWater?.highWaterByte ?? 0,
            item.finalFromByte,
          );
          if (committedHighWaterByte < item.finalToByte) {
            const collectRequest = {
              version: EXECD_CONTROL_VERSION,
              action: "collect-final" as const,
              executionGenerationId: item.executionGenerationId,
              operationId: item.operationId,
              operationSeq: item.operationSeq,
              leaseId: item.leaseId,
              // same_launch ignores lease and stream generation, so a missing
              // ledger row can safely mint a fresh stream generation here.
              streamGenerationId: highWater?.streamGenerationId ?? randomUUID(),
              committedHighWaterByte,
              finalToByte: item.finalToByte,
              exitCode: item.exitCode,
              session,
            };
            const collected = await request(collectRequest);
            if (!("collected" in collected))
              throw new Error("Executor final-record collection was not acknowledged.");
          }
          continue;
        }
        if (
          item.state !== "orphaned" ||
          !item.remainingLeaseMs ||
          item.pid === null ||
          item.creationTicks === null ||
          item.jobName === null
        )
          continue;
        let claim = await journal.readRecoveryClaim(item.executionGenerationId);
        current();
        const ambiguous = claim?.ambiguous;
        if (
          !claim ||
          claim.state !== "reconciling" ||
          claim.desiredState !== "run" ||
          claim.executorInstanceId !== ready.executorInstanceId ||
          claim.scopeKey !== item.scopeKey ||
          claim.pid !== item.pid ||
          claim.creationTicks !== item.creationTicks ||
          claim.jobName !== item.jobName
        )
          continue;
        if (
          ambiguous &&
          ambiguous.operationSeq !== null &&
          ambiguous.leaseId &&
          (item.leaseId === claim.leaseId || item.leaseId === ambiguous.leaseId)
        ) {
          await journal.resolveExecutorAdoption(ambiguous.operationId, {
            ...authority,
            executorInstanceId: ready.executorInstanceId,
            executorStoreId: ready.executorStoreId,
            executionGenerationId: item.executionGenerationId,
            operationSeq: ambiguous.operationSeq,
            leaseId: ambiguous.leaseId,
            controllerIncarnation: incarnation,
            pid: item.pid,
            creationTicks: item.creationTicks,
            jobName: item.jobName,
            rotationApplied: item.leaseId === ambiguous.leaseId,
            executorConfirmed: true,
          });
          current();
          claim = await journal.readRecoveryClaim(item.executionGenerationId);
          current();
        }
        if (!claim || claim.leaseId !== item.leaseId) continue;
        const snapshot = await this.recoverySnapshot(
          item.scopeKey,
          item.executionGenerationId,
          authority.rootId,
        );
        current();
        if (!snapshot) continue;
        const { session, ledger: highWater } = snapshot;
        claim = await journal.readRecoveryClaim(item.executionGenerationId);
        current();
        if (
          !claim ||
          claim.leaseId !== item.leaseId ||
          claim.state !== "reconciling" ||
          claim.desiredState !== "run"
        )
          continue;
        const operationId = randomUUID(),
          newLeaseId = randomUUID(),
          streamGenerationId = randomUUID();
        // Durable write-back truth drives the re-adoption contract: the
        // executor replays exactly [H, T) and preserves the stream generation
        // iff its retained range still covers H and the generation matches.
        // A missing ledger row never means continuity — the random fallback
        // can never match, forcing replacement with a full honest replay.
        const details = {
          executorInstanceId: ready.executorInstanceId,
          executorStoreId: ready.executorStoreId,
          pid: item.pid,
          creationTicks: item.creationTicks,
          incarnation,
          newLeaseId,
          streamGenerationId,
          committedHighWaterByte: highWater?.highWaterByte ?? 0,
          preservedStreamGenerationId: highWater?.streamGenerationId ?? randomUUID(),
        };
        await journal.prepareExecutorAdoption({
          operationId,
          executionGenerationId: item.executionGenerationId,
          scopeKey: item.scopeKey,
          launchDigest: claim.launchDigest,
          executorInstanceId: ready.executorInstanceId,
          executorStoreId: ready.executorStoreId,
          leaseId: newLeaseId,
          controllerIncarnation: incarnation,
          request: details,
        });
        current();
        const operationSeq = await journal.dispatchExecutorAdoption(operationId);
        try {
          current();
          const adoption = await request({
            version: EXECD_CONTROL_VERSION,
            action: "readopt",
            request: {
              v: EXECD_SERVICE_PROTOCOL_VERSION,
              ...authority,
              ...details,
              type: "readopt",
              operationId,
              operationSeq,
              executionGenerationId: item.executionGenerationId,
              leaseId: item.leaseId,
            },
          });
          if (
            !("readopted" in adoption) ||
            adoption.readopted.type !== "readopted" ||
            adoption.readopted.operationId !== operationId ||
            adoption.readopted.operationSeq !== operationSeq ||
            adoption.readopted.executionGenerationId !== item.executionGenerationId ||
            adoption.readopted.leaseId !== newLeaseId
          )
            throw new Error("Executor re-adoption acknowledgement differs.");
          // The generation in effect must agree with the continuity verdict:
          // preservation keeps the ledger generation, replacement uses the
          // freshly minted candidate from the request.
          const generationInEffectMatches =
            adoption.readopted.continuity === "preserved"
              ? adoption.readopted.streamGenerationId === details.preservedStreamGenerationId
              : adoption.readopted.streamGenerationId === streamGenerationId;
          if (!generationInEffectMatches)
            throw new Error("Executor re-adoption acknowledgement differs.");
          await journal.completeExecutorAdoption(operationId, {
            ...authority,
            executorInstanceId: ready.executorInstanceId,
            executorStoreId: ready.executorStoreId,
            executionGenerationId: item.executionGenerationId,
            operationSeq,
            leaseId: newLeaseId,
            controllerIncarnation: incarnation,
            pid: item.pid,
            creationTicks: item.creationTicks,
            jobName: item.jobName,
            executorConfirmed: true,
            wasOrphaned: true,
            leaseUnexpiredAtCommit: true,
          });
          current();
          const attached = await request({
            version: EXECD_CONTROL_VERSION,
            action: "attach",
            executionGenerationId: item.executionGenerationId,
            session,
          });
          if (!("attached" in attached)) throw new Error("Executor session was not reattached.");
          this.controlledLaunchChildren.set(item.operationId, { child, scopeKey: item.scopeKey });
        } catch (error) {
          const operation = await journal.getLaunchEvidence(operationId);
          if (operation?.state === "completed")
            await this.changeExecution(journal, {
              action: "markOwnerLost",
              operationId: item.operationId,
            });
          else if (operation && ["dispatching", "acknowledged"].includes(operation.state))
            await journal.markExecutorAdoptionAmbiguous(operationId);
          if (
            operation?.state !== "completed" &&
            error instanceof Error &&
            error.message === "Executor re-adoption was rejected."
          )
            continue;
          throw error;
        }
      }
      current();
      this.reconciledExecutorChildren.add(child);
      return ready.executorInstanceId;
    })();
    this.trackCustody(promise);
    this.executorHandshake = { child, promise };
    return promise;
  }

  private async callUncoordinated<Name extends SupervisorProcedureName>(
    type: Name,
    payload: IpcProcedurePayload<Name>,
    options: SupervisorCallOptions = {},
  ): Promise<IpcProcedureResult<Name>> {
    if (this.disposed) throw new Error("Supervisor client is disposed.");
    const controlled =
      type === "controlThreadExecution"
        ? controlThreadExecutionPayloadSchema.parse(payload)
        : undefined;
    const reservation =
      type === "reserveThreadExecution"
        ? threadExecutionReservationPayloadSchema.parse(payload)
        : undefined;
    if (controlled || reservation || type === "startThread" || type === "ensureThreadRunning") {
      const pendingLoss = this.retryLostControlledLaunches();
      if (pendingLoss) await pendingLoss;
    }
    const journal = this.options.executionCustody;
    const retirement =
      controlled?.action === "cancel"
        ? { operationId: controlled.operationId }
        : reservation?.action === "cancel"
          ? {
              operationId: reservation.operationId,
              threadId: reservation.threadId,
            }
          : undefined;
    if (journal && retirement) {
      const { operationId } = retirement;
      const pending = this.pendingControlledStarts.get(operationId);
      const fencedThread = this.cancelledReservations.get(operationId);
      if (
        retirement.threadId !== undefined &&
        ((pending && pending.threadId !== retirement.threadId) ||
          (fencedThread !== undefined && fencedThread !== retirement.threadId))
      )
        throw new Error("Controlled retirement does not match the execution scope.");
      const version = reservation
        ? THREAD_EXECUTION_RESERVATION_VERSION
        : THREAD_EXECUTION_CONTROL_VERSION;
      // Fence an unissued reservation before yielding to any asynchronous read.
      if (
        !journal.hasActiveLaunch(operationId) &&
        (pending || !retirement.threadId || !journal.hasScopeClaim(retirement.threadId))
      ) {
        this.cancelledReservations.set(
          operationId,
          retirement.threadId ?? pending?.threadId ?? fencedThread,
        );
      }
      const evidence = await journal.getLaunchEvidence(operationId);
      const retired = this.retiredExecutionResult(evidence, retirement, version);
      if (retired) return retired as IpcProcedureResult<Name>;
      if (!evidence) {
        if (retirement.threadId && journal.hasScopeClaim(retirement.threadId))
          throw new Error("Controlled retirement does not match the execution scope.");
        this.cancelledReservations.set(
          operationId,
          retirement.threadId ?? pending?.threadId ?? fencedThread,
        );
      }
    }
    const controlledStart = controlled?.action === "start" ? controlled : undefined;
    if (journal && controlledStart) {
      const { operationId } = controlledStart;
      if (this.cancelledReservations.has(operationId))
        throw new Error("Controlled launch was cancelled before dispatch.");
      const pending = this.pendingControlledStarts.get(operationId);
      if (pending && pending.threadId !== controlledStart.launch.threadId)
        throw new Error("Controlled launch operation identity conflicts with another thread.");
      const entry = pending ?? {
        threadId: controlledStart.launch.threadId,
        count: 0,
      };
      entry.count++;
      this.pendingControlledStarts.set(operationId, entry);
      try {
        return await this.performCall(type, payload, options, controlled, reservation);
      } finally {
        if (--entry.count === 0) this.pendingControlledStarts.delete(operationId);
      }
    }
    return this.performCall(type, payload, options, controlled, reservation);
  }

  private retiredExecutionResult(
    operation: LaunchEvidence | undefined,
    retirement: { operationId: string; threadId?: string },
    version: number,
  ):
    | {
        version: number;
        operationId: string;
        threadId: string;
        state: "cancelled";
        confirmed: true;
      }
    | undefined {
    if (!operation) return;
    if (
      operation.kind !== "launch" ||
      (retirement.threadId !== undefined && retirement.threadId !== operation.scopeKey)
    )
      throw new Error("Controlled retirement does not match the execution scope.");
    if (
      operation.claimScopeKind !== operation.scopeKind ||
      operation.claimScopeKey !== operation.scopeKey
    )
      throw new Error("Controlled retirement does not match the execution claim.");
    if (operation.claimState !== "retired" || operation.desiredState !== "retire") return;
    if (operation.quarantined)
      throw new Error("Controlled retirement is contradicted by blocked execution custody.");
    if (!operation.outcome) throw new Error("Controlled retirement has no exact durable evidence.");
    return {
      version,
      operationId: retirement.operationId,
      threadId: operation.scopeKey,
      state: "cancelled",
      confirmed: true,
    };
  }

  private async performCall<Name extends SupervisorProcedureName>(
    type: Name,
    payload: IpcProcedurePayload<Name>,
    options: SupervisorCallOptions,
    controlled: ReturnType<typeof controlThreadExecutionPayloadSchema.parse> | undefined,
    reservation: ReturnType<typeof threadExecutionReservationPayloadSchema.parse> | undefined,
  ): Promise<IpcProcedureResult<Name>> {
    const controlledStart = controlled?.action === "start" ? controlled : undefined;
    if (controlledStart?.executionIdentity)
      throw new Error("Executor identity is supplied only by the owning host.");
    const isLaunch =
      type === "startThread" || type === "ensureThreadRunning" || controlledStart !== undefined;
    if (isLaunch) options.assertLaunchCurrent?.();
    const launchPayload =
      controlledStart?.launch ?? (isLaunch ? (payload as StartThreadPayload) : undefined);
    // Capture before any transition/start await. A control during that wait
    // still owns cancellation of this accepted launch.
    const launchThreadId = launchPayload?.threadId;
    const launchEpoch = launchThreadId ? (this.threadMutationEpochs.get(launchThreadId) ?? 0) : 0;
    const transition = this.restartPromise ?? this.stopPromise;
    if (transition) {
      // A diagnostics read must not park behind an unbounded stop/restart
      // transition: the supervisor is not serving at the sampled instant, and
      // waiting would hold the probe (and its ingress slot) for the whole
      // transition. Mutating calls keep waiting it out, as before.
      if (options.startIfNeeded === false) throw new SupervisorUnavailableError();
      const generation = this.launchGeneration;
      await transition;
      if (!this.disposed && generation !== this.launchGeneration)
        throw new SupervisorUnavailableError();
    }
    if (this.disposed) throw new Error("Supervisor client is disposed.");
    if (!this.connected(this.child)) {
      if (options.startIfNeeded === false) throw new SupervisorUnavailableError();
      const starting = this.start();
      if (!this.connected(this.child)) await starting;
    }
    const child = this.child;
    if (!child || !this.connected(child)) {
      return Promise.reject(new Error("Supervisor is not running."));
    }

    if (isLaunch) options.assertLaunchCurrent?.();
    const touch = launchThreadId ? this.options.prepareRuntimeLaunch?.(launchThreadId) : undefined;
    const assertCurrent = () => {
      options.assertLaunchCurrent?.();
      if (
        this.child !== child ||
        !this.connected(child) ||
        this.disposed ||
        this.stopPromise ||
        this.restartPromise ||
        (launchThreadId && (this.threadMutationEpochs.get(launchThreadId) ?? 0) !== launchEpoch)
      )
        throw new Error("Supervisor launch was cancelled before dispatch.");
    };
    if (touch) {
      await touch;
      assertCurrent();
    }
    const preparing =
      launchPayload && this.options.prepareStartThread
        ? this.options.prepareStartThread(launchPayload, assertCurrent)
        : launchPayload;
    const preparedLaunch = preparing instanceof Promise ? await preparing : preparing;
    if (preparing instanceof Promise) assertCurrent();
    const controlledPreparedLaunch = controlledStart
      ? controlledThreadLaunchSchema.parse(preparedLaunch)
      : undefined;
    if (controlledStart && controlledPreparedLaunch?.threadId !== controlledStart.launch.threadId)
      throw new Error("Controlled launch thread identity changed during preparation.");
    if (launchThreadId && preparedLaunch?.threadId !== launchThreadId)
      throw new Error("Launch thread identity changed during preparation.");
    if (
      controlledStart &&
      this.options.executionCustody &&
      !controlledPreparedLaunch?.presentationMode
    )
      throw new Error("Controlled launch requires an explicit presentation mode.");
    const journalControlledLaunchInWsl =
      controlledPreparedLaunch !== undefined &&
      (controlledPreparedLaunch.projectLocation.kind === "wsl" ||
        controlledPreparedLaunch.config.executionEnvironment?.kind === "wsl");
    // POSIX controlled execd is enabled per-child at fork time (see launch):
    // a darwin/linux host where resolveSupervisorExecdPath() finds a binary.
    // Only then does the supervisor run the custody daemon, so only then is
    // the launch journaled.
    const posixControlledLaunch =
      controlledPreparedLaunch !== undefined &&
      process.platform !== "win32" &&
      controlledPreparedLaunch.projectLocation.kind === "posix" &&
      controlledPreparedLaunch.config.executionEnvironment?.kind !== "wsl" &&
      this.executorEnabledChildren.has(child);
    const journalControlledLaunch =
      controlledPreparedLaunch !== undefined &&
      ((process.platform === "win32" &&
        (journalControlledLaunchInWsl
          ? // The staged helper is the host-visible wslexec capability witness.
            // v2 continuity is negotiated supervisor-side (the launcher/daemon
            // split and attach handshake are invisible to the host), so a v1
            // handshake still journals the launch and stays honest through the
            // supervisor's protocol refusal rather than silently unjournaled.
            this.wslExecutionContinuityAvailable()
          : controlledPreparedLaunch.projectLocation.kind === "windows" &&
            controlledPreparedLaunch.config.executionEnvironment?.kind !== "wsl")) ||
        posixControlledLaunch) &&
      controlledPreparedLaunch.presentationMode === "terminal";
    if (
      controlledStart &&
      !journalControlledLaunch &&
      (await this.options.executionCustody?.readOperation(controlledStart.operationId))
    )
      throw new Error("Controlled launch operation identity conflicts with an existing claim.");
    const journal = this.options.executionCustody;
    const needsExecutorNegotiation =
      journal &&
      isLaunch &&
      ((await journal.readExecutorWitness()) ||
        (journalControlledLaunch &&
          !journalControlledLaunchInWsl &&
          this.executorEnabledChildren.has(child)));
    if (
      journal &&
      launchThreadId &&
      !journalControlledLaunch &&
      journal.isScopeBlocked(launchThreadId) &&
      (!needsExecutorNegotiation ||
        !this.executorEnabledChildren.has(child) ||
        this.reconciledExecutorChildren.has(child))
    )
      throw new Error("Execution scope is already claimed or quarantined by controlled custody.");
    const executorInstanceId = needsExecutorNegotiation
      ? await this.executorAuthority(child)
      : undefined;
    if (needsExecutorNegotiation && !executorInstanceId && (await journal?.readExecutorWitness()))
      throw new Error("Witnessed executor inventory reconciliation is unavailable.");
    const assertLaunchCurrent = () => {
      options.assertLaunchCurrent?.();
      if (isLaunch && journal?.isGloballyBlocked())
        throw new Error(
          "Execution launches are blocked by a global executor custody contradiction.",
        );
      if (controlledStart && this.cancelledReservations.has(controlledStart.operationId))
        throw new Error("Controlled launch was cancelled before dispatch.");
      if (
        this.disposed ||
        this.child !== child ||
        !this.connected(child) ||
        this.stopPromise ||
        this.restartPromise ||
        (launchThreadId && (this.threadMutationEpochs.get(launchThreadId) ?? 0) !== launchEpoch)
      )
        throw new Error("Supervisor launch was cancelled before dispatch.");
      if (
        executorInstanceId &&
        (this.executorBinding?.child !== child ||
          this.executorBinding.executorInstanceId !== executorInstanceId)
      )
        throw new Error("Executor instance changed before dispatch.");
    };
    if (isLaunch && journal?.isGloballyBlocked())
      throw new Error("Execution launches are blocked by a global executor custody contradiction.");
    if (isLaunch && journal) assertLaunchCurrent();
    const requestPayload = controlledStart
      ? { ...controlledStart, launch: controlledPreparedLaunch! }
      : (preparedLaunch ?? payload);
    let assertWorkspaceSelectionCurrent: (() => void | Promise<void>) | undefined;
    const reviewBeforeSend = () => {
      const workspace = assertWorkspaceSelectionCurrent?.();
      const source = isLaunch ? options.reviewLaunch?.() : undefined;
      if (workspace && source) return Promise.all([workspace, source]).then(() => {});
      return workspace ?? source;
    };
    if (isLaunch && this.options.prepareWorkspaceLaunch) {
      const launch = preparedLaunch!;
      const authority = this.options.prepareWorkspaceLaunch(launch);
      const selection = authority instanceof Promise ? await authority : authority;
      if (authority instanceof Promise) assertLaunchCurrent();
      const selected = JSON.stringify(selection);
      const verify = (current: WorkspaceLaunchSelection | undefined) => {
        if (JSON.stringify(current) !== selected)
          throw new WorkspaceLaunchUnavailableError(
            "Workspace launch authority changed before dispatch.",
          );
      };
      assertWorkspaceSelectionCurrent = () => {
        const current = this.options.prepareWorkspaceLaunch!(launch);
        if (current instanceof Promise) return current.then(verify);
        return verify(current);
      };
      if (selection) {
        if (!launchThreadId || launch.threadId !== launchThreadId) {
          throw new WorkspaceLaunchUnavailableError(
            "Scoped launch thread identity changed during preparation.",
          );
        }
        const isCurrent = () =>
          !this.disposed &&
          this.child === child &&
          this.connected(child) &&
          !this.stopPromise &&
          !this.restartPromise &&
          (this.threadMutationEpochs.get(launchThreadId) ?? 0) === launchEpoch;
        if (!isCurrent()) {
          throw new WorkspaceLaunchUnavailableError(
            "Workspace launch was cancelled before support negotiation.",
          );
        }
        const scopedPayload = await this.workspaceLaunchBridge.prepare({
          child,
          ...(controlledStart
            ? {
                procedure: "controlThreadExecution" as const,
                operationId: controlledStart.operationId,
              }
            : { procedure: type as "startThread" | "ensureThreadRunning" }),
          launch,
          selection,
          readSelection: () => this.options.prepareWorkspaceLaunch!(launch),
          isCurrent,
          requestSupport: (body) =>
            this.sendRequest(
              child,
              controlledStart
                ? CONTROLLED_WORKSPACE_RUNTIME_REQUEST
                : THREAD_WORKSPACE_RUNTIME_REQUEST,
              body,
              options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS,
            ),
        });
        // Recheck in the sending continuation too: a control or SQL mutation
        // can run between the bridge's resolution and this await resuming.
        options.assertLaunchCurrent?.();
        const checked = reviewBeforeSend();
        if (checked) {
          await checked;
          assertLaunchCurrent();
        }
        if (!isCurrent()) {
          throw new WorkspaceLaunchUnavailableError(
            "Workspace launch authority changed before dispatch.",
          );
        }
        return this.sendWithExecutionCustody<IpcProcedureResult<Name>>(
          child,
          controlledStart ? CONTROLLED_WORKSPACE_RUNTIME_REQUEST : THREAD_WORKSPACE_RUNTIME_REQUEST,
          scopedPayload,
          options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS,
          journalControlledLaunch && scopedPayload.action === "launch"
            ? {
                operationId: controlledStart!.operationId,
                launch: {
                  ...controlledThreadLaunchSchema.parse(scopedPayload.launch),
                  workspaceScope: scopedPayload.scope,
                },
              }
            : undefined,
          undefined,
          launch.threadId,
          executorInstanceId,
          () => {
            assertLaunchCurrent();
            if (!isCurrent())
              throw new WorkspaceLaunchUnavailableError(
                "Workspace launch authority changed before dispatch.",
              );
          },
          undefined,
          options.trustedUserPrompt,
          reviewBeforeSend,
        );
      }
    }
    if (isLaunch && options.reviewLaunch) {
      await reviewBeforeSend();
      assertLaunchCurrent();
    }
    return this.sendWithExecutionCustody<IpcProcedureResult<Name>>(
      child,
      type,
      requestPayload,
      options.requestTimeoutMs ??
        (type === "updateAgentBinary" ||
        type === "installAcpRegistryAgent" ||
        type === "updateAcpRegistryAgent" ||
        type === "removeAcpRegistryAgent" ||
        type === "authenticateAcpAgent"
          ? AGENT_UPDATE_REQUEST_TIMEOUT_MS
          : REQUEST_TIMEOUT_MS),
      journalControlledLaunch
        ? {
            operationId: controlledStart!.operationId,
            launch: controlledPreparedLaunch!,
          }
        : undefined,
      controlled?.action === "cancel"
        ? { operationId: controlled.operationId }
        : reservation?.action === "cancel"
          ? {
              operationId: reservation.operationId,
              threadId: reservation.threadId,
            }
          : undefined,
      preparedLaunch?.threadId,
      executorInstanceId,
      isLaunch ? assertLaunchCurrent : undefined,
      undefined,
      options.trustedUserPrompt,
      reviewBeforeSend,
    );
  }

  /** Reply only to the currently connected supervisor; never start a replacement. */
  confirmCrossHostThreadGrants(requestId: string, ok: boolean): Promise<void> {
    const child = this.child;
    if (!this.connected(child)) return Promise.reject(new SupervisorUnavailableError());
    return this.sendRequest(
      child,
      "cross-host-grants-confirm-v1",
      { requestId, ok },
      REQUEST_TIMEOUT_MS,
    );
  }

  private async sendWithExecutionCustody<Result>(
    child: SupervisorHandle,
    type: string,
    payload: unknown,
    timeoutMs: number,
    launch?: {
      operationId: string;
      launch: { threadId: string; workspaceScope?: unknown };
    },
    retirement?: { operationId: string; threadId?: string },
    launchThreadId?: string,
    executorInstanceId?: string,
    assertLaunchCurrent?: () => void,
    admission?: { dispatched: boolean; settled: boolean },
    trustedUserPrompt?: true,
    revalidateWorkspace?: () => void | Promise<void>,
  ): Promise<Result> {
    const journal = this.options.executionCustody;
    if (assertLaunchCurrent && journal?.isGloballyBlocked())
      throw new Error("Execution launches are blocked by a global executor custody contradiction.");
    if (launch && executorInstanceId && !admission) {
      const previous = this.executorAdmissionTail;
      const release = Promise.withResolvers<void>();
      this.executorAdmissionTail = previous.then(() => release.promise);
      await previous;
      const next = { dispatched: false, settled: false };
      try {
        assertLaunchCurrent?.();
        if (this.executorAdmissionPoisoned?.child === child) {
          await this.clearResolvedExecutorAdmission(child);
          assertLaunchCurrent?.();
        }
        if (this.executorAdmissionPoisoned?.child === child)
          throw new Error("Executor admission is blocked after an ambiguous launch.");
        // The queue can outlive the grant we negotiated. Validate again
        // before submitting the journal claim, including unscoped launches.
        const pending = revalidateWorkspace?.();
        if (pending) {
          await pending;
          assertLaunchCurrent?.();
        }
        return await this.sendWithExecutionCustody<Result>(
          child,
          type,
          payload,
          timeoutMs,
          launch,
          retirement,
          launchThreadId,
          executorInstanceId,
          assertLaunchCurrent,
          next,
          trustedUserPrompt,
        );
      } finally {
        try {
          if (next.dispatched && !next.settled) {
            this.executorAdmissionPoisoned = {
              child,
              operationId: launch.operationId,
            };
            await this.clearResolvedExecutorAdmission(child);
          }
        } finally {
          release.resolve();
        }
      }
    }
    let witnessed = false;
    if (journal && launchThreadId && !this.reconciledExecutorChildren.has(child)) {
      witnessed = !!(await journal.readExecutorWitness());
      assertLaunchCurrent?.();
      // The witness read yielded after workspace negotiation. Recheck in the
      // dispatch continuation so a revoked grant cannot escape the fence.
      const review = revalidateWorkspace?.();
      if (review) {
        await review;
        assertLaunchCurrent?.();
      }
    }
    if (journal && launchThreadId && !launch && journal.isScopeBlocked(launchThreadId))
      throw new Error("Execution scope is already claimed or quarantined by controlled custody.");
    if (witnessed && !this.reconciledExecutorChildren.has(child))
      throw new Error("Witnessed executor inventory reconciliation is unavailable.");
    if (!journal || (!launch && !retirement))
      return this.sendRequest<Result>(child, type, payload, timeoutMs, trustedUserPrompt);

    if (launch) {
      const { operationId } = launch;
      const request =
        type === CONTROLLED_WORKSPACE_RUNTIME_REQUEST
          ? controlledWorkspaceRuntimePayloadSchema.parse(payload)
          : controlThreadExecutionPayloadSchema.parse(payload);
      if (
        (request.action !== "start" && request.action !== "launch") ||
        request.operationId !== operationId ||
        request.launch.threadId !== launch.launch.threadId ||
        request.executionIdentity
      )
        throw new Error("Controlled launch does not match the execution claim.");
      assertLaunchCurrent?.();
      const launchConfig = request.launch.config;
      const launchLocation = request.launch.projectLocation;
      const wslDistro =
        launchLocation.kind === "wsl"
          ? launchLocation.distro
          : launchConfig.executionEnvironment?.kind === "wsl"
            ? launchConfig.executionEnvironment.distro
            : undefined;
      const receipt = journal.admitControlledLaunch(
        {
          ...launch,
          ...(wslDistro !== undefined ? { executorKind: "wslexec-v2" as const, wslDistro } : {}),
        },
        executorInstanceId,
      );
      this.trackCustody(receipt);
      const dispatched = await receipt;
      if (admission) admission.dispatched = true;
      this.controlledLaunchChildren.set(operationId, { child, scopeKey: dispatched.scopeKey });
      let result: Result;
      try {
        assertLaunchCurrent?.();
        if (this.child !== child || !this.connected(child) || this.stopPromise || this.disposed)
          throw new SupervisorUnavailableError();
        const { operationSeq, leaseId, executionGenerationId, scopeKey } = dispatched;
        result = await this.sendRequest<Result>(
          child,
          type,
          {
            ...request,
            executionIdentity: {
              operationSeq,
              executionGenerationId,
              leaseId,
              scopeKey,
            },
          },
          timeoutMs,
          trustedUserPrompt,
        );
      } catch (error) {
        if (
          error instanceof Error &&
          this.supervisorReplyFailures.has(error) &&
          executorInstanceId &&
          this.child === child &&
          this.connected(child) &&
          !this.stopPromise &&
          !this.restartPromise &&
          this.controlledLaunchChildren.get(operationId)?.child === child &&
          this.executorBinding?.child === child &&
          this.executorBinding.executorInstanceId === executorInstanceId
        ) {
          // Bypass the admission queue while joining any existing retirement.
          // Its journal and exact-owner checks determine whether cleanup is proof.
          await this.sendWithExecutionCustody(
            child,
            "controlThreadExecution",
            {
              version: THREAD_EXECUTION_CONTROL_VERSION,
              action: "cancel",
              operationId,
            },
            timeoutMs,
            undefined,
            { operationId },
          ).catch(() => undefined);
        }
        try {
          await this.recordControlledLaunchFailure(journal, operationId);
        } catch (journalError) {
          throw new AggregateError(
            [error, journalError],
            "Controlled launch outcome could not be recorded.",
            { cause: journalError },
          );
        }
        throw error;
      }
      const reply = controlThreadExecutionResultSchema.safeParse(result);
      const matching =
        reply.success &&
        reply.data.operationId === operationId &&
        reply.data.threadId === launch.launch.threadId;
      if (!matching) {
        await this.recordControlledLaunchFailure(journal, operationId);
        throw new Error("Controlled launch reply does not match the execution claim.");
      }
      let identityRecorded = false;
      if (executorInstanceId && matching && reply.data.state === "started") {
        const operation = await journal.getLaunchEvidence(operationId);
        if (!reply.data.executorEvidence) {
          if (operation?.state === "dispatching" && operation?.claimState === "dispatching")
            await this.changeExecution(journal, { action: "markLaunchAmbiguous", operationId });
          throw new Error("Executor process identity was not confirmed.");
        }
        const binding = this.executorBinding;
        if (
          !binding ||
          this.child !== child ||
          !this.connected(child) ||
          binding.child !== child ||
          binding.executorInstanceId !== executorInstanceId ||
          operation?.operationSeq === null ||
          operation?.operationSeq === undefined
        )
          throw new Error("Executor admission witness is unavailable.");
        if (operation?.claimState === "retired" && operation.state === "rejected") {
          await this.changeExecution(journal, {
            action: "recordExecutorOutcomeContradiction",
            operationId,
            identity: {
              executorInstanceId,
              operationSeq: operation.operationSeq,
              leaseId: operation.leaseId!,
            },
            reported: "started",
            evidence: reply.data.executorEvidence,
          });
          throw new Error(
            "Executor process identity contradicts its durable no-admission outcome.",
          );
        } else if (operation?.claimState && operation.claimState !== "retired") {
          await this.changeExecution(journal, {
            action: "recordExecutionIdentity",
            operationId,
            executorInstanceId,
            leaseId: operation.leaseId!,
            ...reply.data.executorEvidence,
          });
          identityRecorded = true;
        } else if (operation?.claimState === "retired" && operation.sequenceWitnessed) {
          identityRecorded = true;
        } else {
          throw new Error("Executor process identity cannot be recorded after retirement.");
        }
      }
      if (admission && matching && reply.data.state === "started" && identityRecorded)
        admission.settled = true;
      if (reply.success && reply.data.state === "cancelled" && reply.data.confirmed) {
        await this.controlledRetirements.get(operationId)?.catch(() => undefined);
        const current = await journal.getLaunchEvidence(operationId);
        if (
          executorInstanceId &&
          current?.claimState === "retired" &&
          reply.data.executorOutcome &&
          reply.data.executorOutcome !== current.outcome
        ) {
          if (
            current &&
            current.leaseId &&
            current.operationSeq !== null &&
            this.child === child &&
            this.connected(child) &&
            this.executorBinding?.child === child &&
            this.executorBinding.executorInstanceId === executorInstanceId
          )
            await this.changeExecution(journal, {
              action: "recordExecutorOutcomeContradiction",
              operationId,
              identity: {
                executorInstanceId,
                operationSeq: current.operationSeq,
                leaseId: current.leaseId,
              },
              reported: reply.data.executorOutcome,
              evidence: reply.data,
            });
          throw new Error("Controlled cancellation conflicts with its durable executor outcome.");
        }
        const retired = this.retiredExecutionResult(
          current,
          { operationId },
          THREAD_EXECUTION_CONTROL_VERSION,
        );
        if (!retired) {
          await this.recordControlledLaunchFailure(journal, operationId);
          throw new Error("Controlled cancellation was not durably recorded.");
        }
        if (admission)
          admission.settled = current?.state === "rejected" || current?.sequenceWitnessed === true;
      }
      // A concurrent cancellation owns the claim once it enters retirement.
      // Its joined reply settles that claim; a late start reply must not undo it.
      const currentOperation = await journal.getLaunchEvidence(operationId);
      if (
        currentOperation?.state === "dispatching" &&
        currentOperation.claimState === "dispatching"
      ) {
        if (matching && reply.data.state === "started")
          await this.changeExecution(journal, { action: "completeLaunch", operationId });
        else await this.changeExecution(journal, { action: "markLaunchAmbiguous", operationId });
      }
      return result;
    }

    const operationId = retirement!.operationId;
    const operation = await journal.getLaunchEvidence(operationId);
    // Prepare reservations have no process effect and therefore no claim.
    if (!operation) {
      if (retirement!.threadId && journal.hasScopeClaim(retirement!.threadId))
        throw new Error("Controlled retirement does not match the execution scope.");
      return this.sendRequest<Result>(child, type, payload, timeoutMs, trustedUserPrompt);
    }
    if (
      operation.kind !== "launch" ||
      (retirement!.threadId !== undefined && retirement!.threadId !== operation.scopeKey)
    )
      throw new Error("Controlled retirement does not match the execution scope.");
    const pending = this.controlledRetirements.get(operationId);
    const replyVersion =
      type === "reserveThreadExecution"
        ? THREAD_EXECUTION_RESERVATION_VERSION
        : THREAD_EXECUTION_CONTROL_VERSION;
    const retired = this.retiredExecutionResult(operation, retirement!, replyVersion);
    if (retired) return retired as Result;
    const replyForCaller = (result: unknown): Result => {
      const reply = result as {
        operationId: string;
        threadId: string;
        state: "cancelled";
        confirmed: boolean;
      };
      return (
        replyVersion === THREAD_EXECUTION_RESERVATION_VERSION
          ? {
              version: replyVersion,
              operationId: reply.operationId,
              threadId: reply.threadId,
              state: reply.state,
              confirmed: reply.confirmed,
            }
          : { ...reply, version: replyVersion }
      ) as Result;
    };
    if (pending) return pending.then(replyForCaller);

    const task = (async (): Promise<Result> => {
      const previous = await journal.readOperation(retirementOperationId(operationId));
      if (previous && previous.state !== "prepared")
        throw new Error(
          "Controlled retirement outcome is ambiguous; it cannot be dispatched again.",
        );
      if (this.controlledLaunchChildren.get(operationId)?.child !== child)
        throw new Error("Controlled retirement has no exact owning supervisor.");
      const owningExecutorId = operation.executorInstanceId;
      const executorOwned = owningExecutorId !== null && owningExecutorId !== undefined;
      if (
        executorOwned &&
        (this.child !== child ||
          !this.connected(child) ||
          this.executorBinding?.child !== child ||
          this.executorBinding.executorInstanceId !== owningExecutorId)
      )
        throw new Error("Controlled retirement has no exact owning executor.");
      const reservation = this.changeExecution(journal, {
        action: "dispatchRetirement",
        operationId,
      });
      if (reservation) await reservation;

      let result: Result;
      try {
        if (
          this.child !== child ||
          !this.connected(child) ||
          this.controlledLaunchChildren.get(operationId)?.child !== child ||
          (executorOwned &&
            (this.executorBinding?.child !== child ||
              this.executorBinding.executorInstanceId !== owningExecutorId))
        )
          throw new SupervisorUnavailableError();
        result = await this.sendRequest<Result>(
          child,
          executorOwned ? "controlThreadExecution" : type,
          executorOwned
            ? {
                version: THREAD_EXECUTION_CONTROL_VERSION,
                action: "cancel",
                operationId,
              }
            : payload,
          timeoutMs,
        );
      } catch (error) {
        try {
          await this.changeExecution(journal, { action: "markRetirementAmbiguous", operationId });
        } catch (journalError) {
          throw new AggregateError(
            [error, journalError],
            "Controlled retirement outcome could not be recorded.",
            { cause: journalError },
          );
        }
        throw error;
      }
      const reply = (
        !executorOwned && type === "reserveThreadExecution"
          ? threadExecutionReservationResultSchema
          : controlThreadExecutionResultSchema
      ).safeParse(result);
      if (
        reply.success &&
        reply.data.operationId === operationId &&
        reply.data.threadId === operation.scopeKey &&
        reply.data.state === "cancelled" &&
        reply.data.confirmed &&
        this.controlledLaunchChildren.get(operationId)?.child === child &&
        (!executorOwned ||
          (this.child === child &&
            this.connected(child) &&
            this.executorBinding?.child === child &&
            this.executorBinding.executorInstanceId === owningExecutorId))
      ) {
        const proof = {
          executorConfirmed: true,
          kernelEmpty: true,
          resourcesJoined: true,
          launchEffectsFenced: true,
        } as const;
        if (!executorOwned) {
          await this.changeExecution(journal, { action: "completeRetirement", operationId, proof });
        } else {
          const outcome = "executorOutcome" in reply.data ? reply.data.executorOutcome : undefined;
          const operationSeq = operation.operationSeq;
          const leaseId = operation.leaseId;
          if (!outcome || operationSeq === null || leaseId === null) {
            await this.changeExecution(journal, { action: "markRetirementAmbiguous", operationId });
            throw new Error("Executor retirement evidence is unavailable.");
          }
          const identity = {
            executorInstanceId: owningExecutorId,
            operationSeq,
            leaseId,
          };
          try {
            if (outcome === "not-attempted" || outcome === "not-admitted") {
              await this.changeExecution(journal, {
                action:
                  outcome === "not-attempted"
                    ? "recordSupervisorNotAttempted"
                    : "recordExecutorNotAdmitted",
                operationId,
                evidence: { ...identity, launchEffectsFenced: true },
              });
            } else {
              await this.changeExecution(journal, {
                action: "completeExecutorRetirement",
                operationId,
                evidence: { ...identity, ...proof },
              });
            }
          } catch (error) {
            if (
              (await journal.readOperation(retirementOperationId(operationId)))?.state ===
              "dispatching"
            )
              await this.changeExecution(journal, {
                action: "markRetirementAmbiguous",
                operationId,
              });
            throw error;
          } finally {
            if (this.executorAdmissionPoisoned?.child === child)
              await this.clearResolvedExecutorAdmission(child);
          }
        }
        this.controlledLaunchChildren.delete(operationId);
      } else {
        await this.changeExecution(journal, { action: "markRetirementAmbiguous", operationId });
        if (
          !reply.success ||
          reply.data.operationId !== operationId ||
          reply.data.threadId !== operation.scopeKey ||
          reply.data.state !== "cancelled" ||
          reply.data.confirmed
        )
          throw new Error("Controlled retirement could not be confirmed by its exact owner.");
      }
      return result;
    })();
    this.trackCustody(task);
    this.controlledRetirements.set(operationId, task);
    try {
      return replyForCaller(await task);
    } finally {
      if (this.controlledRetirements.get(operationId) === task)
        this.controlledRetirements.delete(operationId);
    }
  }

  private async clearResolvedExecutorAdmission(child: SupervisorHandle): Promise<void> {
    const blocked = this.executorAdmissionPoisoned;
    const journal = this.options.executionCustody;
    if (!blocked || blocked.child !== child || !journal || this.executorBinding?.child !== child)
      return;
    const evidence = await journal.getLaunchEvidence(blocked.operationId);
    if (
      this.executorAdmissionPoisoned !== blocked ||
      this.executorBinding?.child !== child ||
      evidence?.claimState !== "retired" ||
      evidence.executorInstanceId !== this.executorBinding.executorInstanceId
    )
      return;
    if (
      evidence.state === "rejected" ||
      evidence.state === "completed" ||
      (evidence.sequenceWitnessed && evidence.outcome === "retired")
    )
      this.executorAdmissionPoisoned = undefined;
  }

  private async recordControlledLaunchFailure(
    journal: ExecutionCustodyJournal,
    operationId: string,
  ): Promise<void> {
    const operation = await journal.getLaunchEvidence(operationId);
    if (operation?.state !== "dispatching" || operation.claimState !== "dispatching") return;
    await this.changeExecution(journal, { action: "markLaunchAmbiguous", operationId });
  }

  /** Shared request custody for public procedures and the separately versioned host-only bridge. */
  private sendRequest<Result>(
    child: SupervisorHandle,
    type: string,
    payload: unknown,
    timeoutMs: number,
    trustedUserPrompt?: true,
  ): Promise<Result> {
    const id = randomUUID();
    const request = { id, type, payload, ...(trustedUserPrompt ? { trustedUserPrompt } : {}) };

    return new Promise<Result>((resolve, reject) => {
      const timeout = setTimeout(() => {
        if (this.pendingRequests.delete(id)) {
          reject(new Error(`Supervisor request "${type}" timed out.`));
        }
      }, timeoutMs);
      // Avoid keeping the event loop (and the app) alive solely for this timer.
      timeout.unref?.();

      const settle = (settleFn: (value: unknown) => void, value: unknown): void => {
        clearTimeout(timeout);
        settleFn(value);
      };

      this.pendingRequests.set(id, {
        resolve: (value) => settle((v) => resolve(v as Result), value),
        reject: (reason) => settle(reject as (value: unknown) => void, reason),
      });

      // On a send failure the request will never get a reply, so we must
      // reject here — including the EPIPE case. The pending entry is already
      // removed from the map at that point, so the `exit` handler's
      // `rejectPendingRequests` can no longer reach it; returning silently
      // would orphan the caller's promise forever.
      const failSend = (error: unknown): void => {
        const pending = this.pendingRequests.get(id);
        if (!pending) {
          return;
        }
        this.pendingRequests.delete(id);
        pending.reject(error);
      };

      try {
        this.channelFor(child).send(request, (error) => {
          if (error) {
            failSend(error);
          }
        });
      } catch (error) {
        failSend(error);
      }
    });
  }
}
