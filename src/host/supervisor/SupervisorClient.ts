import { fork, type ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";
import { randomBytes, randomUUID } from "node:crypto";
import { AGENT_UPDATE_REQUEST_TIMEOUT_MS } from "@/shared/agents/updatePolicy";
import { constants as osConstants, setPriority, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { PoracodeDiagnosticTags } from "@/shared/diagnostics/sentryPrivacy";
import { stopSupervisorChild } from "./stopSupervisorChild";
import { WorkspaceLaunchBridge, type WorkspaceLaunchSelection } from "./WorkspaceLaunchBridge";
import {
  createNodeIpcTransport,
  type FramedIpcChannel,
} from "@/shared/ipc/transport/framedIpcTransport";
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
  type ExecutionClaim,
  type ExecutionCustodyChangedScopes,
  type ExecutionCustodyJournal,
  type JournalEntry,
  type RetirementProof,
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

// The journal must commit these outcomes together with its sequence bookkeeping.
// Until the journal supplies them, leave the claim unresolved rather than
// treating a no-effect cancellation as an admitted executor retirement.
interface ExecutorOutcomeJournal {
  recordSupervisorNotAttempted?(
    operationId: string,
    evidence: {
      executorInstanceId: string;
      operationSeq: number;
      leaseId: string;
      launchEffectsFenced: true;
    },
  ): JournalEntry;
  recordExecutorNotAdmitted?(
    operationId: string,
    evidence: {
      executorInstanceId: string;
      operationSeq: number;
      leaseId: string;
      launchEffectsFenced: true;
    },
  ): JournalEntry;
  completeExecutorRetirement?(
    operationId: string,
    proof: RetirementProof & {
      executorInstanceId: string;
      operationSeq: number;
      leaseId: string;
    },
  ): JournalEntry;
}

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

function pipeSupervisorStreamsToParent(child: ChildProcess): void {
  const pipeTo = (stream: Readable | null | undefined, out: NodeJS.WriteStream): void => {
    if (!stream) return;
    stream.on("data", (chunk: string | Buffer) => {
      out.write(chunk);
    });
  };
  pipeTo(child.stdout, process.stdout);
  pipeTo(child.stderr, process.stderr);
}

export interface SupervisorClientOptions {
  baseDir: string;
  executorStateDir?: string;
  executionCustody?: ExecutionCustodyJournal;
  appVersion: string;
  isDev: boolean;
  supervisorPath: string;
  /**
   * Directory containing the in-WSL helpers shipped with the app
   * (`watcher.node`, `bridge.mjs`). Forwarded to the supervisor via
   * `PORACODE_WSL_HELPERS_DIR` so the bridge server can stage assets
   * into running distros.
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
  prepareStartThread?(payload: StartThreadPayload): StartThreadPayload;
  /**
   * Override the host <-> supervisor channel for one launched child. Defaults
   * to Node fork IPC (`createNodeIpcTransport`); a framed socket transport can
   * be supplied when the supervisor runs behind a non-Node hostd.
   */
  transportFactory?(child: ChildProcess): FramedIpcChannel<unknown, unknown>;
  /** Host SQL authority only; client launch fields never supply workspace scope. */
  prepareWorkspaceLaunch?(payload: StartThreadPayload): WorkspaceLaunchSelection | undefined;
  /** Reconstruct only persisted, non-secret thread metadata for executor reattachment. */
  recoverExecutorSession?(threadId: string): ExecdRecoverySession | undefined;
  /**
   * Durable write-back truth for re-adoption (execd v4): the stream ledger's
   * latest committed high-water and generation for one execution. Undefined
   * means nothing durable is known — re-adoption must force replacement per
   * the decision matrix ("a missing row never means continuity").
   */
  readStreamHighWater?(
    executionGenerationId: string,
  ): { highWaterByte: number; streamGenerationId: string } | undefined;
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
  onReset(): void;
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
  private child: ChildProcess | null = null;
  /** Channel for the current child; replaced only by a launch of a new child. */
  private transport: { child: ChildProcess; channel: FramedIpcChannel<unknown, unknown> } | null =
    null;
  private disposed = false;
  private launchPromise: Promise<void> | null = null;
  /** Invalidated by stop/dispose so a pending preparation cannot fork afterwards. */
  private launchGeneration = 0;
  private stopPromise: Promise<void> | null = null;
  private restartPromise: Promise<void> | null = null;
  private disposePromise: Promise<void> | null = null;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private retiringChild: ChildProcess | null = null;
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
  private readonly controlledLaunchChildren = new Map<string, ChildProcess>();
  private readonly pendingControlledStarts = new Map<string, { threadId: string; count: number }>();
  // Reservation-only cancellations have no journal row; keep their IDs fenced
  // for this host lifetime, including when a cancellation reply is lost.
  private readonly cancelledReservations = new Map<string, string | undefined>();
  private readonly supervisorReplyFailures = new WeakSet<Error>();
  private readonly executorEnabledChildren = new WeakSet<ChildProcess>();
  private readonly reconciledExecutorChildren = new WeakSet<ChildProcess>();
  private executorBinding:
    | {
        child: ChildProcess;
        executorInstanceId: string;
        ready: Extract<ExecdServiceReply, { type: "service-ready" }>;
      }
    | undefined;
  private executorHandshake:
    | { child: ChildProcess; promise: Promise<string | undefined> }
    | undefined;
  private lastOfferedExecutor: { storeId: string; authority: ExecdAuthority } | undefined;
  private executorAdmissionTail: Promise<void> = Promise.resolve();
  private executorAdmissionPoisoned: { child: ChildProcess; operationId: string } | undefined;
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

  /** Detach the channel owned by `child` (fork IPC adapter or an injected transport). */
  private releaseTransport(child: ChildProcess): void {
    const transport = this.transport;
    if (transport?.child !== child) return;
    this.transport = null;
    transport.channel.close();
  }

  private channelFor(child: ChildProcess): FramedIpcChannel<unknown, unknown> {
    const transport = this.transport;
    if (transport?.child === child) return transport.channel;
    // A child captured outside a launch window (or one whose transport is
    // already released) still has Node's fork IPC channel. This preserves the
    // pre-transport behavior for those exceptional call paths.
    return createNodeIpcTransport(child);
  }

  private retryLostControlledLaunches(): void {
    for (const [operationId, owner] of this.controlledLaunchChildren) {
      if (owner === this.child) continue;
      try {
        this.options.executionCustody?.markOwnerLost(operationId);
        this.controlledLaunchChildren.delete(operationId);
      } catch (custodyError) {
        this.options.reportError?.(custodyError, {
          "poracode.feature_area": "supervisor",
        });
      }
    }
  }

  private recoverLostExecutorConnection(child: ChildProcess): void {
    const journal = this.options.executionCustody;
    const binding = this.executorBinding;
    if (!journal || !binding || binding.child !== child || this.disposed || this.stopPromise)
      return;
    try {
      for (const [operationId, owner] of this.controlledLaunchChildren) {
        if (owner !== child) continue;
        journal.markOwnerLost(operationId);
        this.controlledLaunchChildren.delete(operationId);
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
    const recovery = prior
      .catch(() => undefined)
      .then(() => {
        if (this.executorHandshake?.promise === recovery) this.executorHandshake = undefined;
        return this.executorAuthority(child);
      });
    this.executorHandshake = { child, promise: recovery };
    void recovery.catch((error) =>
      this.options.reportError?.(error, {
        "poracode.feature_area": "supervisor",
      }),
    );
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
    this.retryLostControlledLaunches();
    this.options.onReset();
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
    if (this.stopPromise) return this.stopPromise.then(() => this.start());
    return this.ensureLaunched();
  }

  /** Kill any running supervisor and launch a fresh child. */
  restart(): Promise<void> {
    if (this.disposed) throw new Error("Supervisor client is disposed.");
    if (this.restartPromise) return this.restartPromise;
    this.restartPromise = this.stop(new Error("Supervisor restarting"))
      .then(async () => {
        if (this.disposed) throw new Error("Supervisor client is disposed.");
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
    if (!prepareLaunch) {
      this.launch();
      return Promise.resolve();
    }
    const generation = this.launchGeneration;
    const launching = (async () => {
      await prepareLaunch();
      if (this.disposed || generation !== this.launchGeneration || this.child) return;
      this.launch();
    })();
    this.launchPromise = launching;
    const clear = () => {
      if (this.launchPromise === launching) this.launchPromise = null;
    };
    void launching.then(clear, clear);
    return launching;
  }

  private launch(): void {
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
      // Back-compat for one release; older supervisor builds still read
      // the legacy var. Safe to drop once min supported supervisor knows
      // about PORACODE_WSL_HELPERS_DIR.
      PORACODE_WSL_WATCHER_DIR: this.options.wslHelpersDir,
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
    const child = fork(this.options.supervisorPath, [], {
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      env,
    });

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

    pipeSupervisorStreamsToParent(child);

    this.child = child;
    const transport = (this.options.transportFactory ?? createNodeIpcTransport)(child);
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
          pending.resolve(message.data);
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
              if (!journal || owner !== child) continue;
              const operation = journal.getOperation(operationId);
              if (!operation || operation.scopeKey !== publicEvent.threadId) continue;
              const claim = journal.getClaim(operation.executionGenerationId);
              const current = journal.getScopeClaim(publicEvent.threadId);
              if (
                claim?.scopeKey !== publicEvent.threadId ||
                current?.executionGenerationId !== operation.executionGenerationId
              )
                continue;
              if (claim.state === "dispatching" && operation.state === "dispatching")
                journal.markLaunchAmbiguous(operationId);
              else journal.observeScopeExit(publicEvent.threadId);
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
      this.options.executionCustody?.getRecoveryExecutorBinding()
    ) {
      setImmediate(() => {
        if (this.child !== child || this.disposed || this.stopPromise) return;
        void this.executorAuthority(child).catch((error) =>
          this.options.reportError?.(error, {
            "poracode.feature_area": "supervisor",
          }),
        );
      });
    }
    // W3b: WSL executions survive a host/supervisor restart in the detached
    // daemon. Recover them in the same scheduling turn as the Windows executor
    // so the 30 s orphan lease is spend on re-adoption, not a timer.
    if (
      this.wslRecoveryAvailable() &&
      this.options.recoverExecutorSession &&
      this.options.executionCustody
    ) {
      setImmediate(() => {
        if (this.child !== child || this.disposed || this.stopPromise) return;
        void this.recoverWslExecutions(child).catch((error) =>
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
    if (!child) return Promise.resolve();
    this.rejectPendingRequests(error);
    this.retiringChild = child;
    this.stopPromise = stopSupervisorChild(child).then(() => {
      this.releaseTransport(child);
      if (this.child === child) {
        this.child = null;
        this.reset(error);
      }
      this.retiringChild = null;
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
    if (!child?.connected || (this.disposed && this.retiringChild !== child)) return;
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
    if (!child?.connected) return;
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
    return this.callUncoordinated(type, payload, options);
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
    child: ChildProcess,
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

  /**
   * W3b host-restart recovery pass. It mirrors the Windows sequence: the
   * journal was already taken over at boot (running -> reconciling), the
   * daemon inventory is the authoritative live set, and each claim is either
   * readopt+attached at the durable ledger high-water, collected from its
   * retired final record, or fenced unresolved. No step fabricates continuity
   * or retirement.
   */
  private async recoverWslExecutions(child: ChildProcess): Promise<void> {
    const journal = this.options.executionCustody;
    const resolveSession = this.options.recoverExecutorSession;
    if (!journal || !resolveSession || this.child !== child) return;
    const candidates = new Map<
      string,
      { claim: ExecutionClaim; distro: string; session: ExecdRecoverySession }
    >();
    for (const entry of journal.listRecoveryClaims()) {
      const session = resolveSession(entry.claim.scopeKey);
      if (!session || session.projectLocation.kind !== "wsl") continue;
      let claim = entry.claim;
      const distro = claim.wslDistro ?? session.projectLocation.distro;
      if (claim.executorKind !== "wslexec-v2" || claim.wslDistro !== distro) {
        try {
          claim = journal.classifyWslClaim(claim.executionGenerationId, distro);
        } catch (error) {
          this.options.reportError?.(error, {
            "poracode.feature_area": "supervisor",
          });
          // A claim already attributed to WSL whose recorded distro contradicts
          // the persisted thread location is an identity contradiction: fence
          // it rather than guessing which executor owns it.
          if (entry.claim.executorKind === "wslexec-v2")
            journal.markWslUnresolved(entry.claim.executionGenerationId);
          continue;
        }
      }
      candidates.set(claim.executionGenerationId, { claim, distro, session });
    }
    const distros = new Set<string>([...candidates.values()].map((entry) => entry.distro));
    for (const distro of journal.getWslRecoveryDistros()) distros.add(distro);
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
          this.fenceWslRecoveryDistro(journal, candidates, distro);
          continue;
        }
        if (reply.action !== "inventory") {
          this.fenceWslRecoveryDistro(journal, candidates, distro);
          continue;
        }
        inventory = reply;
      } catch (error) {
        this.options.reportError?.(error, {
          "poracode.feature_area": "supervisor",
        });
        // A timed-out inventory must never fall through to readopt: the daemon
        // may already have retired these executions and attaching stale
        // claims would resurrect a dead pty.
        this.fenceWslRecoveryDistro(journal, candidates, distro);
        continue;
      }
      let reconciled;
      try {
        reconciled = journal.reconcileWslInventory({
          rootId: journal.authority.rootId,
          distro,
          daemonInstanceId: inventory.executorInstanceId,
          items: inventory.items,
        });
      } catch (error) {
        this.options.reportError?.(error, {
          "poracode.feature_area": "supervisor",
        });
        this.fenceWslRecoveryDistro(journal, candidates, distro);
        continue;
      }
      for (const entry of reconciled.live) {
        if (this.child !== child || this.disposed || this.stopPromise) return;
        const executionId = entry.claim.executionGenerationId;
        const session =
          candidates.get(executionId)?.session ?? resolveSession(entry.claim.scopeKey);
        const item = inventory.items.find((value) => value.executionId === executionId);
        if (!session || !item) {
          journal.markWslUnresolved(executionId);
          continue;
        }
        const ledger = this.options.readStreamHighWater?.(executionId);
        const highWater = ledger?.highWaterByte ?? 0;
        // A missing ledger row never means continuity: a random generation can
        // never match the daemon, so the readopt answers "replaced".
        const streamGenerationId = ledger?.streamGenerationId ?? randomUUID();
        let operationId: string;
        try {
          const prepared = journal.prepareWslReAdoption({
            executionGenerationId: executionId,
            distro,
            daemonInstanceId: inventory.executorInstanceId,
            highWater,
            streamGenerationId,
          });
          operationId = prepared.operation.operationId;
          journal.markWslReAdoptionDispatching(operationId);
        } catch (error) {
          this.options.reportError?.(error, {
            "poracode.feature_area": "supervisor",
          });
          journal.markWslUnresolved(executionId);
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
            journal.rejectWslReAdoption(operationId);
            journal.markWslUnresolved(executionId);
            continue;
          }
          if (
            readopted.executorInstanceId !== inventory.executorInstanceId ||
            readopted.pid !== item.pid ||
            (readopted.processStart !== undefined &&
              item.processStart !== undefined &&
              readopted.processStart !== item.processStart)
          ) {
            journal.rejectWslReAdoption(operationId);
            journal.markWslUnresolved(executionId);
            continue;
          }
          if (readopted.state === "final") {
            // The execution retired after the inventory snapshot. The readopt
            // was served from the daemon's final record, so a live attach
            // would own a pty with no lifecycle. Reconcile the daemon's final
            // evidence through the inventory rules, then collect the record.
            journal.rejectWslReAdoption(operationId);
            const finalItem = readopted.finalItem;
            if (!finalItem) {
              journal.markWslUnresolved(executionId);
              continue;
            }
            let settled: ReturnType<ExecutionCustodyJournal["reconcileWslInventory"]>;
            try {
              settled = journal.reconcileWslInventory({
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
              journal.markWslUnresolved(executionId);
              continue;
            }
            const finalEntry = settled.finals.find(
              (value) => value.claim.executionGenerationId === executionId,
            );
            if (!finalEntry) {
              journal.markWslUnresolved(executionId);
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
            journal.markWslReAdoptionAmbiguous(operationId);
            this.options.reportError?.(
              new Error(
                `WSL recovered session for "${entry.claim.scopeKey}" was not attached: ${attached.detail}`,
              ),
              { "poracode.feature_area": "supervisor" },
            );
            continue;
          }
          journal.completeWslReAdoption(operationId, {
            daemonInstanceId: inventory.executorInstanceId,
            pid: readopted.pid,
            ...(readopted.processStart ? { processStart: readopted.processStart } : {}),
            verdict: readopted.verdict,
            streamGenerationId: readopted.streamGenerationId,
            highWater,
          });
        } catch (error) {
          journal.markWslReAdoptionAmbiguous(operationId);
          this.options.reportError?.(error, {
            "poracode.feature_area": "supervisor",
          });
        }
      }
      for (const entry of reconciled.finals) {
        if (this.child !== child || this.disposed || this.stopPromise) return;
        const executionId = entry.claim.executionGenerationId;
        const session =
          candidates.get(executionId)?.session ?? resolveSession(entry.claim.scopeKey);
        if (!session) continue;
        const ledger = this.options.readStreamHighWater?.(executionId);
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
  private fenceWslRecoveryDistro(
    journal: ExecutionCustodyJournal,
    candidates: ReadonlyMap<string, { distro: string }>,
    distro: string,
  ): void {
    const executionIds = new Set<string>();
    try {
      for (const entry of journal.listRecoveryClaims()) {
        const executionId = entry.claim.executionGenerationId;
        if (entry.claim.wslDistro === distro || candidates.get(executionId)?.distro === distro)
          executionIds.add(executionId);
      }
    } catch (error) {
      this.options.reportError?.(error, {
        "poracode.feature_area": "supervisor",
      });
    }
    for (const executionId of executionIds) {
      try {
        journal.markWslUnresolved(executionId);
      } catch (error) {
        this.options.reportError?.(error, {
          "poracode.feature_area": "supervisor",
        });
      }
    }
  }

  private async collectWslFinal(
    child: ChildProcess,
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

  private executorAuthority(child: ChildProcess): Promise<string | undefined> {
    if (!this.executorEnabledChildren.has(child)) return Promise.resolve(undefined);
    if (this.executorHandshake?.child === child) return this.executorHandshake.promise;
    const journal = this.options.executionCustody;
    if (!journal) return Promise.reject(new Error("Executor custody is unavailable."));
    const current = () => {
      if (this.child !== child || !child.connected || this.stopPromise || this.restartPromise)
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
      const initial = journal.authority;
      let authority: ExecdAuthority = {
        rootId: initial.rootId,
        rootEpoch: initial.rootEpoch,
        authorityInstanceId: initial.authorityInstanceId,
      };
      let previous = journal.getRecoveryExecutorBinding();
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
      journal.recordExecutorBinding({
        executorInstanceId,
        pipeEndpoint,
        controlKey,
      });
      const incarnation = journal.mintControllerIncarnation(executorInstanceId);
      const storeMode = journal.getExecutorWitness() ? "open" : "create";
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
        if (journal.getExecutorWitness()) throw new Error("Witnessed executor is unavailable.");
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
        const next = journal.reserveEpochAbove(ready.highestAcceptedEpoch);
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
      journal.recordExecutorInstance({
        rootId: ready.rootId,
        executorInstanceId: ready.executorInstanceId,
        executorStoreId: ready.executorStoreId,
        highestAcceptedEpoch: ready.highestAcceptedEpoch,
        highestAdmittedOperationSeq: ready.highestAdmittedOperationSeq,
        pid: ready.pid,
        bootId: ready.bootId,
        creationTicks: ready.creationTicks,
      });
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
        journal.recordExecutorBarrierIdentityContradiction(ready.executorInstanceId, {
          rootId: barrier.rootId,
          rootEpoch: barrier.rootEpoch,
          authorityInstanceId: barrier.authorityInstanceId,
          executorStoreId: barrier.executorStoreId,
          highestAcceptedEpoch: barrier.highestAcceptedEpoch,
          highestAdmittedOperationSeq: barrier.highestAdmittedOperationSeq,
        });
        throw new Error("Executor inventory identity differs.");
      }
      this.lastOfferedExecutor = { storeId: ready.executorStoreId, authority };
      journal.reconcileInventory({
        rootId: authority.rootId,
        rootEpoch: authority.rootEpoch,
        authorityInstanceId: authority.authorityInstanceId,
        executorInstanceId: ready.executorInstanceId,
        executorStoreId: barrier.executorStoreId,
        highestAcceptedEpoch: barrier.highestAcceptedEpoch,
        highestAdmittedOperationSeq: barrier.highestAdmittedOperationSeq,
        items: barrier.items,
      });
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
      journal.confirmExecutorEpochOpened({
        ...authority,
        executorInstanceId: ready.executorInstanceId,
        controllerIncarnation: incarnation,
      });
      for (const item of barrier.items) {
        // The executor completes exit-driven retirement internally but keeps
        // the unacknowledged tail under acknowledgement discipline, so the
        // final range — not an "exited" inventory state — identifies a
        // collectable record. A missing exit code cannot be fabricated into a
        // collect-final request and is reconciled through the inventory.
        if (item.finalFromByte !== null && item.finalToByte !== null && item.exitCode !== null) {
          const highWater = this.options.readStreamHighWater?.(item.executionGenerationId);
          const committedHighWaterByte = Math.max(
            highWater?.highWaterByte ?? 0,
            item.finalFromByte,
          );
          if (committedHighWaterByte < item.finalToByte) {
            const session = this.options.recoverExecutorSession?.(item.scopeKey);
            if (session) {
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
        let claim = journal.getClaim(item.executionGenerationId);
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
        const ambiguous = journal.getAmbiguousReAdoption(item.executionGenerationId);
        if (
          ambiguous &&
          ambiguous.operationSeq !== null &&
          ambiguous.leaseId &&
          (item.leaseId === claim.leaseId || item.leaseId === ambiguous.leaseId)
        ) {
          journal.resolveAmbiguousReAdoption(ambiguous.operationId, {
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
          claim = journal.getClaim(item.executionGenerationId);
        }
        const session = this.options.recoverExecutorSession?.(item.scopeKey);
        if (!claim || claim.leaseId !== item.leaseId || !session) continue;
        const operationId = randomUUID(),
          newLeaseId = randomUUID(),
          streamGenerationId = randomUUID();
        // Durable write-back truth drives the re-adoption contract: the
        // executor replays exactly [H, T) and preserves the stream generation
        // iff its retained range still covers H and the generation matches.
        // A missing ledger row never means continuity — the random fallback
        // can never match, forcing replacement with a full honest replay.
        const highWater = this.options.readStreamHighWater?.(item.executionGenerationId);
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
        journal.prepareReAdoption({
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
        const dispatched = journal.markReAdoptionDispatching(operationId);
        if (dispatched.operation.operationSeq === null)
          throw new Error("Re-adoption sequence is unavailable.");
        try {
          const adoption = await request({
            version: EXECD_CONTROL_VERSION,
            action: "readopt",
            request: {
              v: EXECD_SERVICE_PROTOCOL_VERSION,
              ...authority,
              ...details,
              type: "readopt",
              operationId,
              operationSeq: dispatched.operation.operationSeq,
              executionGenerationId: item.executionGenerationId,
              leaseId: item.leaseId,
            },
          });
          if (
            !("readopted" in adoption) ||
            adoption.readopted.type !== "readopted" ||
            adoption.readopted.operationId !== operationId ||
            adoption.readopted.operationSeq !== dispatched.operation.operationSeq ||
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
          journal.completeReAdoption(operationId, {
            ...authority,
            executorInstanceId: ready.executorInstanceId,
            executorStoreId: ready.executorStoreId,
            executionGenerationId: item.executionGenerationId,
            operationSeq: dispatched.operation.operationSeq,
            leaseId: newLeaseId,
            controllerIncarnation: incarnation,
            pid: item.pid,
            creationTicks: item.creationTicks,
            jobName: item.jobName,
            executorConfirmed: true,
            wasOrphaned: true,
            leaseUnexpiredAtCommit: true,
          });
          const attached = await request({
            version: EXECD_CONTROL_VERSION,
            action: "attach",
            executionGenerationId: item.executionGenerationId,
            session,
          });
          if (!("attached" in attached)) throw new Error("Executor session was not reattached.");
          this.controlledLaunchChildren.set(item.operationId, child);
        } catch (error) {
          const operation = journal.getOperation(operationId);
          if (operation?.state === "completed") journal.markOwnerLost(item.operationId);
          else if (operation && ["dispatching", "acknowledged"].includes(operation.state))
            journal.markReAdoptionAmbiguous(operationId);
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
    if (controlled || reservation || type === "startThread" || type === "ensureThreadRunning")
      this.retryLostControlledLaunches();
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
      const retired = this.retiredExecutionResult(journal, retirement, version);
      if (retired) return retired as IpcProcedureResult<Name>;
      if (!journal.getOperation(operationId)) {
        if (retirement.threadId && journal.getScopeClaim(retirement.threadId))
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
    journal: ExecutionCustodyJournal,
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
    const operation = journal.getOperation(retirement.operationId);
    if (!operation) return;
    if (
      operation.kind !== "launch" ||
      (retirement.threadId !== undefined && retirement.threadId !== operation.scopeKey)
    )
      throw new Error("Controlled retirement does not match the execution scope.");
    const claim = journal.getClaim(operation.executionGenerationId);
    if (!claim || claim.scopeKind !== operation.scopeKind || claim.scopeKey !== operation.scopeKey)
      throw new Error("Controlled retirement does not match the execution claim.");
    if (claim.state !== "retired" || claim.desiredState !== "retire") return;
    if (journal.hasUnresolvedScopeEvidence(claim.scopeKey))
      throw new Error("Controlled retirement is contradicted by blocked execution custody.");
    if (!journal.hasExactRetirementEvidence(operation.operationId))
      throw new Error("Controlled retirement has no exact durable evidence.");
    return {
      version,
      operationId: operation.operationId,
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
      await transition;
    }
    if (this.disposed) throw new Error("Supervisor client is disposed.");
    if (!this.child?.connected) {
      if (options.startIfNeeded === false) throw new SupervisorUnavailableError();
      const starting = this.start();
      if (!this.child?.connected) await starting;
    }
    const child = this.child;
    if (!child || !child.connected) {
      return Promise.reject(new Error("Supervisor is not running."));
    }

    if (isLaunch) options.assertLaunchCurrent?.();
    const preparedLaunch =
      launchPayload && this.options.prepareStartThread
        ? this.options.prepareStartThread(launchPayload)
        : launchPayload;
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
      this.options.executionCustody?.getOperation(controlledStart.operationId)
    )
      throw new Error("Controlled launch operation identity conflicts with an existing claim.");
    const journal = this.options.executionCustody;
    const needsExecutorNegotiation =
      journal &&
      (journal.getExecutorWitness() ||
        (journalControlledLaunch &&
          !journalControlledLaunchInWsl &&
          this.executorEnabledChildren.has(child))) &&
      isLaunch;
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
    if (needsExecutorNegotiation && journal?.getExecutorWitness() && !executorInstanceId)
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
        this.child !== child ||
        !child.connected ||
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
    if (needsExecutorNegotiation) assertLaunchCurrent();
    const requestPayload = controlledStart
      ? { ...controlledStart, launch: controlledPreparedLaunch! }
      : (preparedLaunch ?? payload);
    let assertWorkspaceSelectionCurrent: (() => void) | undefined;
    if (isLaunch && this.options.prepareWorkspaceLaunch) {
      const launch = preparedLaunch!;
      const selection = this.options.prepareWorkspaceLaunch(launch);
      const selected = JSON.stringify(selection);
      assertWorkspaceSelectionCurrent = () => {
        const current = this.options.prepareWorkspaceLaunch!(launch);
        if (JSON.stringify(current) !== selected)
          throw new WorkspaceLaunchUnavailableError(
            "Workspace launch authority changed before dispatch.",
          );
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
          child.connected &&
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
        assertWorkspaceSelectionCurrent();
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
            assertWorkspaceSelectionCurrent!();
            if (!isCurrent())
              throw new WorkspaceLaunchUnavailableError(
                "Workspace launch authority changed before dispatch.",
              );
          },
          undefined,
          options.trustedUserPrompt,
        );
      }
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
      isLaunch
        ? () => {
            assertLaunchCurrent();
            assertWorkspaceSelectionCurrent?.();
          }
        : undefined,
      undefined,
      options.trustedUserPrompt,
    );
  }

  /** Reply only to the currently connected supervisor; never start a replacement. */
  confirmCrossHostThreadGrants(requestId: string, ok: boolean): Promise<void> {
    const child = this.child;
    if (!child?.connected) return Promise.reject(new SupervisorUnavailableError());
    return this.sendRequest(
      child,
      "cross-host-grants-confirm-v1",
      { requestId, ok },
      REQUEST_TIMEOUT_MS,
    );
  }

  private async sendWithExecutionCustody<Result>(
    child: ChildProcess,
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
        this.clearResolvedExecutorAdmission(child);
        if (this.executorAdmissionPoisoned?.child === child)
          throw new Error("Executor admission is blocked after an ambiguous launch.");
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
            this.clearResolvedExecutorAdmission(child);
          }
        } finally {
          release.resolve();
        }
      }
    }
    if (journal && launchThreadId && !launch && journal.isScopeBlocked(launchThreadId))
      throw new Error("Execution scope is already claimed or quarantined by controlled custody.");
    if (
      journal &&
      launchThreadId &&
      journal.getExecutorWitness() &&
      !this.reconciledExecutorChildren.has(child)
    )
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
      const entry = journal.prepareControlledLaunch({
        ...launch,
        executionGenerationId: operationId,
        ...(wslDistro !== undefined ? { executorKind: "wslexec-v2" as const, wslDistro } : {}),
      });
      if (!entry.canDispatch)
        throw new Error("Controlled launch was already dispatched or retired.");
      let dispatched: ReturnType<ExecutionCustodyJournal["markLaunchDispatching"]>;
      try {
        dispatched = journal.markLaunchDispatching(operationId, executorInstanceId);
      } catch (error) {
        try {
          const current = journal.getOperation(operationId);
          if (current?.state === "prepared") journal.rejectLaunchBeforeEffect(operationId);
          else this.recordControlledLaunchFailure(journal, operationId);
        } catch (custodyError) {
          throw new AggregateError(
            [error, custodyError],
            "Controlled launch admission could not be recorded.",
            { cause: custodyError },
          );
        }
        throw error;
      }
      if (admission) admission.dispatched = true;
      this.controlledLaunchChildren.set(operationId, child);
      let result: Result;
      try {
        const { operationSeq } = dispatched.operation;
        const { leaseId, executionGenerationId, scopeKey } = dispatched.claim;
        if (operationSeq === null || leaseId === null)
          throw new Error("Controlled launch has no durable executor identity.");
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
          child.connected &&
          !this.stopPromise &&
          !this.restartPromise &&
          this.controlledLaunchChildren.get(operationId) === child &&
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
          this.recordControlledLaunchFailure(journal, operationId);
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
      const operation = journal.getOperation(operationId);
      const claim = operation && journal.getClaim(operation.executionGenerationId);
      const matching =
        reply.success &&
        reply.data.operationId === operationId &&
        reply.data.threadId === launch.launch.threadId;
      if (!matching) {
        this.recordControlledLaunchFailure(journal, operationId);
        throw new Error("Controlled launch reply does not match the execution claim.");
      }
      let identityRecorded = false;
      if (executorInstanceId && matching && reply.data.state === "started") {
        if (!reply.data.executorEvidence) {
          if (operation?.state === "dispatching" && claim?.state === "dispatching")
            journal.markLaunchAmbiguous(operationId);
          throw new Error("Executor process identity was not confirmed.");
        }
        const binding = this.executorBinding;
        if (
          !binding ||
          this.child !== child ||
          !child.connected ||
          binding.child !== child ||
          binding.executorInstanceId !== executorInstanceId ||
          operation?.operationSeq === null ||
          operation?.operationSeq === undefined
        )
          throw new Error("Executor admission witness is unavailable.");
        if (claim?.state === "retired" && operation.state === "rejected") {
          journal.recordExecutorOutcomeContradiction(
            operationId,
            {
              executorInstanceId,
              operationSeq: operation.operationSeq,
              leaseId: claim.leaseId!,
            },
            "started",
            reply.data.executorEvidence,
          );
          throw new Error(
            "Executor process identity contradicts its durable no-admission outcome.",
          );
        } else if (claim && claim.state !== "retired") {
          journal.recordExecutionIdentity({
            operationId,
            executorInstanceId,
            leaseId: claim.leaseId!,
            ...reply.data.executorEvidence,
          });
          identityRecorded = true;
        } else if (
          claim?.state === "retired" &&
          (journal.getExecutorWitness()?.highestAdmittedOperationSeq ?? 0) >= operation.operationSeq
        ) {
          identityRecorded = true;
        } else {
          throw new Error("Executor process identity cannot be recorded after retirement.");
        }
      }
      if (admission && matching && reply.data.state === "started" && identityRecorded)
        admission.settled = true;
      if (reply.success && reply.data.state === "cancelled" && reply.data.confirmed) {
        await this.controlledRetirements.get(operationId)?.catch(() => undefined);
        const current = journal.getOperation(operationId);
        const currentClaim = current && journal.getClaim(current.executionGenerationId);
        if (
          executorInstanceId &&
          currentClaim?.state === "retired" &&
          reply.data.executorOutcome &&
          reply.data.executorOutcome !== journal.getExactExecutorOutcome(operationId)
        ) {
          if (
            current &&
            currentClaim?.leaseId &&
            current.operationSeq !== null &&
            this.child === child &&
            child.connected &&
            this.executorBinding?.child === child &&
            this.executorBinding.executorInstanceId === executorInstanceId
          )
            journal.recordExecutorOutcomeContradiction(
              operationId,
              {
                executorInstanceId,
                operationSeq: current.operationSeq,
                leaseId: currentClaim.leaseId,
              },
              reply.data.executorOutcome,
              reply.data,
            );
          throw new Error("Controlled cancellation conflicts with its durable executor outcome.");
        }
        const retired = this.retiredExecutionResult(
          journal,
          { operationId },
          THREAD_EXECUTION_CONTROL_VERSION,
        );
        if (!retired) {
          this.recordControlledLaunchFailure(journal, operationId);
          throw new Error("Controlled cancellation was not durably recorded.");
        }
        if (admission)
          admission.settled =
            current?.state === "rejected" ||
            (journal.getExecutorWitness()?.highestAdmittedOperationSeq ?? 0) >=
              (current?.operationSeq ?? Number.MAX_SAFE_INTEGER);
      }
      // A concurrent cancellation owns the claim once it enters retirement.
      // Its joined reply settles that claim; a late start reply must not undo it.
      const currentOperation = journal.getOperation(operationId);
      const currentClaim =
        currentOperation && journal.getClaim(currentOperation.executionGenerationId);
      if (currentOperation?.state === "dispatching" && currentClaim?.state === "dispatching") {
        if (matching && reply.data.state === "started") journal.completeLaunch(operationId);
        else journal.markLaunchAmbiguous(operationId);
      }
      return result;
    }

    const operationId = retirement!.operationId;
    const operation = journal.getOperation(operationId);
    // Prepare reservations have no process effect and therefore no claim.
    if (!operation) {
      if (retirement!.threadId && journal.getScopeClaim(retirement!.threadId))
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
    const retired = this.retiredExecutionResult(journal, retirement!, replyVersion);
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
      const previous = journal.getOperation(retirementOperationId(operationId));
      if (previous && previous.state !== "prepared")
        throw new Error(
          "Controlled retirement outcome is ambiguous; it cannot be dispatched again.",
        );
      if (this.controlledLaunchChildren.get(operationId) !== child)
        throw new Error("Controlled retirement has no exact owning supervisor.");
      const launchClaim = journal.getClaim(operation.executionGenerationId);
      const owningExecutorId = launchClaim?.executorInstanceId;
      const executorOwned = owningExecutorId !== null && owningExecutorId !== undefined;
      if (
        executorOwned &&
        (this.child !== child ||
          !child.connected ||
          this.executorBinding?.child !== child ||
          this.executorBinding.executorInstanceId !== owningExecutorId)
      )
        throw new Error("Controlled retirement has no exact owning executor.");
      const entry = journal.prepareRetirement(operationId);
      if (!entry.canDispatch) throw new Error("Controlled retirement cannot be dispatched.");
      journal.markRetirementDispatching(operationId);

      let result: Result;
      try {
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
          journal.markRetirementAmbiguous(operationId);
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
        this.controlledLaunchChildren.get(operationId) === child &&
        (!executorOwned ||
          (this.child === child &&
            child.connected &&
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
          journal.completeRetirement(operationId, proof);
        } else {
          const outcome = "executorOutcome" in reply.data ? reply.data.executorOutcome : undefined;
          const operationSeq = operation.operationSeq;
          const leaseId = entry.claim.leaseId;
          const outcomeJournal = journal as ExecutionCustodyJournal & ExecutorOutcomeJournal;
          if (!outcome || operationSeq === null || leaseId === null) {
            journal.markRetirementAmbiguous(operationId);
            throw new Error("Executor retirement evidence is unavailable.");
          }
          const identity = {
            executorInstanceId: owningExecutorId,
            operationSeq,
            leaseId,
          };
          try {
            if (outcome === "not-attempted") {
              if (!outcomeJournal.recordSupervisorNotAttempted)
                throw new Error("Supervisor no-effect journal integration is unavailable.");
              outcomeJournal.recordSupervisorNotAttempted(operationId, {
                ...identity,
                launchEffectsFenced: true,
              });
            } else if (outcome === "not-admitted") {
              if (!outcomeJournal.recordExecutorNotAdmitted)
                throw new Error("Executor no-effect journal integration is unavailable.");
              outcomeJournal.recordExecutorNotAdmitted(operationId, {
                ...identity,
                launchEffectsFenced: true,
              });
            } else if (outcomeJournal.completeExecutorRetirement) {
              outcomeJournal.completeExecutorRetirement(operationId, {
                ...proof,
                ...identity,
              });
            } else {
              throw new Error("Executor retirement witness journal integration is unavailable.");
            }
          } catch (error) {
            if (journal.getOperation(retirementOperationId(operationId))?.state === "dispatching")
              journal.markRetirementAmbiguous(operationId);
            throw error;
          } finally {
            this.clearResolvedExecutorAdmission(child);
          }
        }
        this.controlledLaunchChildren.delete(operationId);
      } else {
        journal.markRetirementAmbiguous(operationId);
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
    this.controlledRetirements.set(operationId, task);
    try {
      return replyForCaller(await task);
    } finally {
      if (this.controlledRetirements.get(operationId) === task)
        this.controlledRetirements.delete(operationId);
    }
  }

  private clearResolvedExecutorAdmission(child: ChildProcess): void {
    const blocked = this.executorAdmissionPoisoned;
    const journal = this.options.executionCustody;
    if (!blocked || blocked.child !== child || !journal || this.executorBinding?.child !== child)
      return;
    const operation = journal.getOperation(blocked.operationId);
    const claim = operation && journal.getClaim(operation.executionGenerationId);
    if (
      !operation ||
      claim?.state !== "retired" ||
      claim.executorInstanceId !== this.executorBinding.executorInstanceId
    )
      return;
    const retirement = journal.getOperation(retirementOperationId(blocked.operationId));
    if (
      operation.state === "rejected" ||
      operation.state === "completed" ||
      (retirement?.state === "completed" &&
        operation.operationSeq !== null &&
        (journal.getExecutorWitness()?.highestAdmittedOperationSeq ?? 0) >= operation.operationSeq)
    )
      this.executorAdmissionPoisoned = undefined;
  }

  private recordControlledLaunchFailure(
    journal: ExecutionCustodyJournal,
    operationId: string,
  ): void {
    const operation = journal.getOperation(operationId);
    const claim = operation && journal.getClaim(operation.executionGenerationId);
    if (operation?.state !== "dispatching" || claim?.state !== "dispatching") return;
    journal.markLaunchAmbiguous(operationId);
  }

  /** Shared request custody for public procedures and the separately versioned host-only bridge. */
  private sendRequest<Result>(
    child: ChildProcess,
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
