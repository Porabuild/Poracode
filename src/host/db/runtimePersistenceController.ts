import type { NativeRuntimeEpoch } from "./nativeRuntimeEpoch";
import type { RuntimeEvent } from "@/shared/contracts";
import type { RuntimePersistenceSample } from "@/shared/diagnostics/runtimePersistenceSample";
import type {
  RuntimeHistoryGapAcknowledgeResult,
  RuntimeHistoryGapDescriptor,
  RuntimeHistoryNotice,
} from "@/shared/runtimeHistoryNotice";
import {
  RuntimeWriteQueue,
  DEFAULT_RUNTIME_FLUSH_CHUNK,
  type RuntimeAsyncAtomicBatchWriter,
  type RuntimeAsyncWriteFlush,
  type RuntimeBudgetedFlushResult,
  type RuntimeFlushChunkBounds,
  type RuntimeQueueBounds,
  type RuntimeWriteFlush,
  type RuntimeAtomicBatchWriter,
} from "./runtimeWriteQueue";
import type { RuntimeControlOperation } from "./runtimeControlOperationQueue";
import type {
  RuntimeQueueCapacityChange,
  RuntimeQueueCapacitySnapshot,
} from "./runtimeQueueCapacity";
import {
  RuntimePersistenceAdmission,
  type RuntimeAdmissionReservationResult,
  type RuntimeReservedAdmission,
  type RuntimeContaminationInfo,
} from "./runtimePersistenceAdmission";
import type { RuntimeAdmissionCost } from "./runtimeAdmissionReservations";
import { RuntimeFenceControl, contaminationError } from "./runtimePersistenceFenceControl";
import { classifyStorageError } from "./runtimePersistenceClassification";
import { RuntimeDurableGapCoordinator } from "./runtimeDurableGapCoordinator";
import type { RuntimeHistoryNoticeLookup, PostGapAcknowledgement } from "./runtimeHistoryNotice";
import type { RuntimeDurableGapDatabase } from "./runtimeDurableGap";
import type { EvidenceReads } from "./runtimeGapBinding";
import { RuntimePersistenceHealth } from "./runtimePersistenceHealth";
import { RuntimeScratchReadError } from "./runtimeWriteQueueSpill";
import {
  RuntimePersistenceBusyError,
  RuntimePersistenceContaminatedError,
  RuntimePersistenceDegradedError,
  RuntimePersistenceDrainIncompleteError,
  type RuntimeAdmission,
  type RuntimeBarrierResult,
  type RuntimeFenceResult,
  type RuntimeFenceToken,
  type RuntimePersistenceState,
  type RuntimePersistenceStateInfo,
  type RuntimeProducerSignal,
  type RuntimeRefusalReason,
  type RuntimeRefusalScope,
  type RuntimeShutdownReport,
  type RuntimeStorageErrorClass,
} from "./runtimePersistenceTypes";

export { classifyStorageError } from "./runtimePersistenceClassification";
export type { RuntimeContaminationInfo } from "./runtimePersistenceAdmission";
export {
  RUNTIME_PERSISTENCE_CONSERVATIVE_IN_FLIGHT_BYTES,
  RUNTIME_PERSISTENCE_LOW_WATERMARK_RATIO,
  RUNTIME_PERSISTENCE_SOFT_WATERMARK_RATIO,
} from "./runtimePersistenceHealth";

/**
 * B1 persistence controller: owns the bounded write queue, admission gating,
 * per-thread contamination, the shutdown drain report, and the diagnostics
 * sample. Two cohesive collaborators own the mechanics:
 * {@link RuntimePersistenceHealth} (state machine, watermarks, backoff, and
 * counters) and {@link RuntimeFenceControl} (async committed-prefix fences,
 * the mutation gate, and the retrying control-op queue). The controller stays
 * the one authority: both collaborators read queue/contamination state and
 * write storage exclusively through it, and every SQLite interaction is
 * synchronous and chunk-bounded.
 *
 * A per-thread refusal stays per-thread: the global state does not escalate
 * and healthy threads keep admitting, so one overloaded producer cannot wedge
 * the host. A global refusal closes bulk admission (explicit and recoverable);
 * control writes stay serviceable through their reserved path.
 */
const DEFAULT_FLUSH_INTERVAL_MS = 250;
/**
 * The close drain has no deadline of its own: it stops when the queue is empty
 * or storage fails. Every chunk commits independently, so the owning process's
 * outer shutdown/kill deadline only ever cuts off the uncommitted remainder;
 * a fixed local deadline would abandon events the process still had time for.
 */
const DEFAULT_SHUTDOWN_DRAIN_MS = Number.POSITIVE_INFINITY;
const DEFAULT_FENCE_DEADLINE_MS = 2_000;
const DEFAULT_FENCE_MAX_HOLD_MS = 5_000;
const DEFAULT_MUTATION_DEADLINE_MS = 5_000;
const FLUSH_MAX_THREADS = 4;
const FLUSH_MAX_BYTES = 256 * 1024;
const FLUSH_MAX_MS = 2;
/** Wall-clock budget for one aged-backlog relief; the scheduler continues it. */
const AGED_RELIEF_MAX_MS = FLUSH_MAX_MS;

export interface RuntimePersistenceControllerOptions {
  write: RuntimeWriteFlush;
  /** Optional outer-commit capability for bounded scheduled groups; fences stay single-thread. */
  atomicBatchWriter?: RuntimeAtomicBatchWriter;
  /**
   * Optional worker-offloaded async writer provider. When it returns active
   * writers, scheduled flushes and async fences/mutations commit on the
   * dedicated SQLite writer worker thread so `backendHost`'s event loop stays
   * completely unblocked during multi-agent bursts.
   */
  resolveAsyncWriters?: () => {
    readonly writeAsync: RuntimeAsyncWriteFlush;
    readonly atomicBatchWriterAsync: RuntimeAsyncAtomicBatchWriter;
  } | null;
  bounds?: Partial<RuntimeQueueBounds>;
  /**
   * Commit pending events synchronously before a count/byte bound refuses
   * (default true). Tests disable it to model storage that cannot keep up.
   */
  capacityRelief?: boolean;
  flushIntervalMs?: number;
  recoverAfterMs?: number;
  retryableFailureThreshold?: number;
  retryableFailureWindowMs?: number;
  retryBackoffMs?: readonly number[];
  storageBackoffMs?: readonly number[];
  shutdownDrainMs?: number;
  now?: () => number;
  onSignal?(signal: RuntimeProducerSignal): void;
  onStateChange?(info: RuntimePersistenceStateInfo): void;
  /** Metadata-only queue changes; callbacks must not reenter queue mutations. */
  onCapacityChange?(change: RuntimeQueueCapacityChange): void;
  onThreadAccessAvailable?(threadId: string): void;
  /** Metadata observer after a checked, applied truncate/rebase/delete/acknowledgement. */
  onAuthoritativeHistoryChanged?(threadId: string): void;
  onRefusal?(
    reason: RuntimeRefusalReason,
    scope: RuntimeRefusalScope,
    info: {
      pendingEvents: number;
      pendingBytes: number;
      refusedEvents: number;
      refusedBytes: number;
    },
  ): void;
  onFailure?(error: unknown, errorClass: RuntimeStorageErrorClass, threadId?: string): void;
  /**
   * Supervisor bytes that may already be retained/in transit outside the host
   * queue (IPC sender queue + kernel/receiver buffers + one envelope). Used to
   * compute the pause threshold; never mutates the configured global bound.
   * `null` (default) means the peer advertised nothing: the conservative
   * constant is used instead of a ratio that could leave less headroom than
   * the supervisor's own queue can retain.
   */
  inFlightWindowBytes?: number | null;
  safetyBytes?: number;
  minimumWorkingSetBytes?: number;
  fenceFlushChunk?: RuntimeFlushChunkBounds;
  fenceDeadlineMs?: number;
  fenceMaxHoldMs?: number;
  mutationDeadlineMs?: number;
  maxControlOperations?: number;
  schedulerOptions?: {
    maxFenceWaitersPerThread?: number;
    maxMutationWaitersPerThread?: number;
    maxWaitersTotal?: number;
  };
}

export interface RuntimeControlWriteResult {
  ok: boolean;
  errorClass?: RuntimeStorageErrorClass;
  error?: unknown;
}

export interface NativeRebaseEvidence {
  currentEpoch: number | null;
  gap: { episodeId: string | null; refusedEvents: number; refusedBytes: number } | null;
}

/**
 * Synchronous mutation-callback contract. `NotPromise` collapses a
 * promise-returning callback to `never`, so an `async` callback (or any
 * callback whose inferred result is a promise) is rejected at compile time;
 * `executeMutation`'s runtime check enforces the same rule for untyped or
 * JavaScript callers. Awaiting such a callback would let events admitted
 * during the await be superseded by the rebase with no record of the gap.
 */
export type SynchronousMutationCallback<T> = () => T & NotPromise<T>;
type NotPromise<T> = T extends PromiseLike<unknown> ? never : T;

export class RuntimePersistenceController {
  private readonly queue: RuntimeWriteQueue;
  private readonly options: Required<
    Pick<
      RuntimePersistenceControllerOptions,
      | "flushIntervalMs"
      | "shutdownDrainMs"
      | "now"
      | "fenceFlushChunk"
      | "fenceDeadlineMs"
      | "fenceMaxHoldMs"
      | "mutationDeadlineMs"
      | "maxControlOperations"
    >
  > &
    RuntimePersistenceControllerOptions;
  private readonly health: RuntimePersistenceHealth;
  private readonly fenceControl: RuntimeFenceControl;

  private timer: ReturnType<typeof setTimeout> | undefined;
  private immediate: ReturnType<typeof setImmediate> | undefined;
  private asyncFlushInFlight = false;
  private readonly nativeMutations = new Set<Promise<unknown>>();
  private readonly asyncChunkThreadsInFlight = new Set<string>();
  private readonly admission: RuntimePersistenceAdmission;
  private readonly durableGap: RuntimeDurableGapCoordinator;
  private durableGapReserveLatchReported = false;
  private shutdownReport: RuntimeShutdownReport | null = null;

  constructor(options: RuntimePersistenceControllerOptions) {
    this.options = {
      flushIntervalMs: DEFAULT_FLUSH_INTERVAL_MS,
      shutdownDrainMs: DEFAULT_SHUTDOWN_DRAIN_MS,
      fenceFlushChunk: DEFAULT_RUNTIME_FLUSH_CHUNK,
      fenceDeadlineMs: DEFAULT_FENCE_DEADLINE_MS,
      fenceMaxHoldMs: DEFAULT_FENCE_MAX_HOLD_MS,
      mutationDeadlineMs: DEFAULT_MUTATION_DEADLINE_MS,
      maxControlOperations: 256,
      // Indirection so a replaced/faked clock (tests) is observed.
      now: () => Date.now(),
      ...options,
    };
    this.queue = new RuntimeWriteQueue(
      options.write,
      options.bounds,
      this.options.now,
      options.atomicBatchWriter,
      options.onCapacityChange,
      (threadId, scope, byteDeficit) => this.relieveCapacity(scope, threadId, byteDeficit),
    );
    this.health = new RuntimePersistenceHealth({
      observe: () => this.observation(),
      now: this.options.now,
      ...(options.flushIntervalMs !== undefined
        ? { flushIntervalMs: options.flushIntervalMs }
        : {}),
      ...(options.recoverAfterMs !== undefined ? { recoverAfterMs: options.recoverAfterMs } : {}),
      ...(options.retryableFailureThreshold !== undefined
        ? { retryableFailureThreshold: options.retryableFailureThreshold }
        : {}),
      ...(options.retryableFailureWindowMs !== undefined
        ? { retryableFailureWindowMs: options.retryableFailureWindowMs }
        : {}),
      ...(options.retryBackoffMs !== undefined ? { retryBackoffMs: options.retryBackoffMs } : {}),
      ...(options.storageBackoffMs !== undefined
        ? { storageBackoffMs: options.storageBackoffMs }
        : {}),
      ...(options.safetyBytes !== undefined ? { safetyBytes: options.safetyBytes } : {}),
      ...(options.minimumWorkingSetBytes !== undefined
        ? { minimumWorkingSetBytes: options.minimumWorkingSetBytes }
        : {}),
      inFlightWindowBytes: options.inFlightWindowBytes ?? null,
      ...(options.onSignal ? { onSignal: options.onSignal } : {}),
      ...(options.onStateChange ? { onStateChange: options.onStateChange } : {}),
      ...(options.onRefusal ? { onRefusal: options.onRefusal } : {}),
      ...(options.onFailure ? { onFailure: options.onFailure } : {}),
    });
    this.fenceControl = new RuntimeFenceControl({
      host: {
        now: this.options.now,
        queueGeneration: () => this.queue.generation,
        pinnedThrough: (threadId) => this.queue.pinnedThrough(threadId),
        lastPersistSeqForThread: (threadId) => this.queue.lastPersistSeqForThread(threadId),
        committedThrough: (threadId) => this.queue.committedThrough(threadId),
        pendingEvents: (threadId) => this.queue.pendingEvents(threadId),
        pendingBytes: (threadId) => this.queue.pendingLogicalBytes(threadId),
        setPin: (threadId, through) => this.queue.setPin(threadId, through),
        flushChunk: (threadId, through) => {
          if (this.durableGap.managed && this.queue.hasPending(threadId))
            throw new RuntimePersistenceBusyError(threadId, "fence", 100);
          return this.queue.flushThreadThrough(threadId, through, this.options.fenceFlushChunk);
        },
        flushChunkAsync: async (threadId, through) => {
          const asyncWriters = this.options.resolveAsyncWriters?.();
          if (!asyncWriters) {
            if (this.durableGap.managed) throw new Error("Native runtime writer unavailable.");
            while (this.queue.hasAsyncWriteInFlight(threadId)) {
              await this.queue.waitForAsyncWriteInFlight(threadId);
            }
            return this.queue.flushThreadThrough(threadId, through, this.options.fenceFlushChunk);
          }
          this.asyncChunkThreadsInFlight.add(threadId);
          try {
            return await this.queue.flushThreadThroughAsync(
              threadId,
              through,
              asyncWriters.writeAsync,
              this.options.fenceFlushChunk,
            );
          } finally {
            this.asyncChunkThreadsInFlight.delete(threadId);
          }
        },
        contamination: (threadId) => this.admission.getContamination(threadId),
        onChunkCommitted: (elapsedMs) => this.health.recordDuration(elapsedMs),
        onFlushFailure: (error, threadId) => this.applyFlushFailure(error, threadId),
        onPrefixCommitted: () => this.health.noteQueueSuccess(),
        retryAfterMs: (errorClass) => this.health.currentRetryDelayMs(errorClass),
        executeControlOperation: (operation) => this.executeControlOperation(operation),
        onControlDropped: (operation, result) => {
          console.error(
            `[db] runtime control write dropped after bounded retries (${operation.describe}):`,
            result.error ?? "unknown",
          );
        },
        yieldToEventLoop,
      },
      fenceFlushChunk: this.options.fenceFlushChunk,
      fenceDeadlineMs: this.options.fenceDeadlineMs,
      fenceMaxHoldMs: this.options.fenceMaxHoldMs,
      mutationDeadlineMs: this.options.mutationDeadlineMs,
      maxControlOperations: this.options.maxControlOperations,
      ...(this.options.onThreadAccessAvailable
        ? { onThreadAccessAvailable: this.options.onThreadAccessAvailable }
        : {}),
      ...(this.options.schedulerOptions !== undefined
        ? { schedulerOptions: this.options.schedulerOptions }
        : {}),
    });
    this.durableGap = new RuntimeDurableGapCoordinator({
      now: this.options.now,
      onStorageFailure: (error) => this.applyFailure(error, classifyStorageError(error)),
      onStorageSuccess: () => this.health.noteSuccessWithoutQueue(),
      onReserveOverflow: () => this.applyDurableGapReserveLatch(),
    });
    this.admission = new RuntimePersistenceAdmission({
      queue: this.queue,
      health: this.health,
      now: this.options.now,
      durableGap: this.durableGap.port,
    });
  }

  private observation() {
    const stats = this.queue.stats();
    return {
      pendingEvents: stats.pendingEvents,
      pendingBytes: stats.pendingEstimatedBytes,
      oldestPendingAgeMs: stats.oldestPendingAgeMs,
      bounds: this.queue.getBounds(),
      contaminatedThreads: this.admission.contaminatedThreadCount(),
    };
  }

  getState(): RuntimePersistenceState {
    return this.health.getState();
  }

  isAdmissionClosed(): boolean {
    return this.health.isAdmissionClosed();
  }

  getProducerSignal(): "none" | "pause" | "stop" {
    return this.health.getProducerSignal();
  }

  getLastErrorClass(): RuntimeStorageErrorClass | null {
    return this.health.getLastErrorClass();
  }

  getBounds(): RuntimeQueueBounds {
    return this.queue.getBounds();
  }

  /**
   * Runtime-owned durable-gap open. The runtime layer calls this when the
   * SQLite handle changes: it is a read-only bind (singleton epoch row), never
   * an arm, so pure reads keep zero schema side effects.
   */
  bindDurableGapForConnection(sqlite: RuntimeDurableGapDatabase, evidence?: EvidenceReads): void {
    this.durableGap.bindForConnection(sqlite, evidence);
  }

  /**
   * Eager runtime-owned open for a production composition: bind (if needed)
   * and commit this boot's root arm. A storage failure is classified into the
   * typed degraded state and leaves the boot unarmed; it never throws, and
   * every canonical batch is then refused `degraded` until a later retry arms.
   */
  attachDurableGapForConnection(
    sqlite: RuntimeDurableGapDatabase,
    native?: NativeRuntimeEpoch,
  ): void {
    this.durableGap.attachAndArm(sqlite, native);
  }

  /**
   * Pre-launch bridge (`SupervisorClient.prepareStartThread`): arm the boot if
   * needed and commit `touch(T)` before the launch request is sent. Throws
   * typed on an unknown thread or on storage failure; the caller rejects the
   * launch before any provider process exists.
   */
  armThreadForLaunch(threadId: string): void {
    this.durableGap.armThreadForLaunch(threadId);
  }

  /**
   * Clean-close finalize: retry every pending evidence obligation, then delete
   * this boot's touches and disarm in one transaction. Throws (keeping
   * `closeDatabase` custody) when evidence is unwritten or the reserve
   * overflowed, so no false clean close is possible.
   */
  finalizeNativeGapClose(): Promise<void> {
    return this.durableGap.closeNative();
  }

  finalizeDurableGapClose(): void {
    this.durableGap.flushPendingGaps();
    this.durableGap.disarmAfterCleanClose();
  }

  /** After a thread delete (FK cascade already removed the durable rows). */
  forgetDurableGapThread(threadId: string): void {
    // A reused thread id must not inherit the deleted thread's in-memory
    // contamination or durable resolution cache.
    this.durableGap.forgetTouch(threadId);
    this.admission.clearContaminationForRebase(threadId, 0);
    this.durableGap.forgetThread(threadId);
  }

  /** Armed boot epoch an authoritative rebase must preserve, or null. */
  durableGapRebaseEpoch(): number | null {
    return this.durableGap.currentBootEpochForRebase();
  }

  /** Diagnostics/tests: threads whose exact gap evidence is not yet durable. */
  durableGapPendingThreadIds(): readonly string[] {
    return this.durableGap.pendingThreadIds();
  }

  isDurableGapReserveLatched(): boolean {
    return this.durableGap.isReserveLatched();
  }

  /** Test-only: drop the bound connection, pending obligations, and latch. */
  resetDurableGapForTests(): void {
    this.durableGap.resetForTests();
  }

  private applyDurableGapReserveLatch(): void {
    if (this.durableGapReserveLatchReported) return;
    this.durableGapReserveLatchReported = true;
    // Bounded exhaustion is a global failure: stop canonical production and
    // refuse every future clean close until the process exits. The surviving
    // touches still identify every thread in the next boot.
    this.health.transitionTo("refusing");
    this.health.emitSignal({ kind: "stop", reason: "hard-cap" });
    console.error(
      "[db] runtime durable-gap pending reserve overflowed; canonical admission is stopped and no clean close is possible for this process.",
    );
  }

  /** Contamination record for a thread, or null when it is clean. */
  getContamination(threadId: string): RuntimeContaminationInfo | null {
    return this.admission.getContamination(threadId);
  }

  contaminatedThreadCount(): number {
    return this.admission.contaminatedThreadCount();
  }

  /** Supplied pause threshold; see {@link RuntimePersistenceHealth}. */
  getPauseThresholdBytes(): number {
    return this.health.getPauseThresholdBytes();
  }

  isPauseThresholdClamped(): boolean {
    return this.health.isPauseThresholdClamped();
  }

  /** Negotiated in-flight window for the pause arithmetic (`null`: none advertised). */
  setInFlightWindowBytes(bytes: number | null): void {
    this.health.setInFlightWindowBytes(bytes);
  }

  getInFlightWindowBytes(): number | null {
    return this.health.getInFlightWindowBytes();
  }

  /** Read-only queue geometry; producer grants must separately reserve this capacity. */
  capacitySnapshot(threadIds: readonly string[] = []): RuntimeQueueCapacitySnapshot {
    return this.queue.capacitySnapshot(threadIds);
  }

  /**
   * Admit canonical runtime events. Never throws. Refusal is explicit and
   * reported through `onRefusal`; a per-thread refusal contaminates only that
   * thread and raises a thread-scoped stop, while a global bound/age refusal
   * closes bulk admission and raises a global stop.
   */
  admit(threadId: string, events: readonly RuntimeEvent[]): RuntimeAdmission {
    this.relieveAgedBacklog();
    const admission = this.admission.admit(threadId, events);
    this.scheduleAdmission(admission);
    return admission;
  }

  /** Quotes reserve capacity only; durable touch still precedes payload custody. */
  reserveAdmission(
    threadId: string,
    cost: RuntimeAdmissionCost,
  ): RuntimeAdmissionReservationResult {
    return this.admission.reserveAdmission(threadId, cost);
  }

  /** Same durability, contamination and scheduler path as ordinary admission. */
  admitReserved(
    threadId: string,
    id: string,
    events: readonly RuntimeEvent[],
  ): RuntimeReservedAdmission {
    this.relieveAgedBacklog();
    const admission = this.admission.admitReserved(threadId, id, events);
    this.scheduleAdmission(admission);
    return admission;
  }

  /** Only cancel unsent work or grants whose transport owner has stopped. */
  releaseAdmissionReservation(id: string): boolean {
    return this.queue.releaseAdmissionReservation(id);
  }

  private scheduleAdmission(admission: RuntimeReservedAdmission): void {
    if (admission.kind === "accepted") {
      // Accepted events (including the prefix of a partial admission) are
      // committed by the bounded scheduler; without this the queue would only
      // drain when a reader or mutation happens to ask. A backlog of one
      // budgeted batch drains immediately, unless storage is inside a retry
      // backoff that the immediate cycle would otherwise cancel.
      if (
        this.queue.forceFlushThreadIds().length > 0 ||
        (this.queue.pendingBytes() >= FLUSH_MAX_BYTES && this.health.isStorageRetryDue())
      ) {
        this.scheduleImmediateFlush();
      } else {
        this.scheduleFlush(this.options.flushIntervalMs);
      }
      // A queue left at its hard global bound would otherwise flip health to
      // `refusing` and refuse every thread's next batch; commit it down first.
      if (this.health.isAtHardGlobalBound()) this.relieveCapacity("global");
      this.health.evaluateWatermarks();
    }
  }

  clearContaminationForRebase(threadId: string, supersededEvents: number): void {
    this.admission.clearContaminationForRebase(threadId, supersededEvents);
    // The applied rebase cleared the thread's durable evidence inside its own
    // transaction; drop the derived resolution cache and any pending
    // obligation (the rebase explicitly supersedes that evidence).
    this.durableGap.forgetThread(threadId);
  }

  /**
   * A deferred authoritative rebase (`thread-reset`) exhausted its bounded
   * retries (or was refused before it could run): keep an explicit per-thread
   * contamination so later events cannot silently append to the pre-reset
   * transcript. Cleared only by an applied rebase (`reset`/`replace`/
   * `delete`), exactly like an admission refusal gap.
   */
  markDroppedRebase(threadId: string): void {
    this.admission.markDroppedRebase(threadId);
  }

  /**
   * Run a synchronous control write (thread row, scrollback) through the same
   * classification. Never throws: a failure is classified, transitions the
   * state, and is reported. Control writes are small, idempotent, and are not
   * queued; typed persistence errors short-circuit without re-applying the
   * failure the barrier/gate already applied.
   */
  runControlWrite(operation: () => void, threadId?: string): RuntimeControlWriteResult {
    if (this.health.isAdmissionClosed()) {
      return { ok: false, errorClass: "fatal", error: new Error("Persistence is shut down.") };
    }
    try {
      operation();
      this.health.noteSuccessWithoutQueue();
      return { ok: true };
    } catch (error) {
      if (error instanceof RuntimePersistenceDegradedError) {
        return { ok: false, errorClass: error.errorClass, error };
      }
      if (error instanceof RuntimePersistenceContaminatedError) {
        return { ok: false, errorClass: "storage", error };
      }
      if (error instanceof RuntimePersistenceBusyError) {
        return { ok: false, errorClass: "retryable", error };
      }
      const errorClass = classifyStorageError(error);
      this.applyFailure(error, errorClass, threadId);
      return { ok: false, errorClass, error };
    }
  }

  /**
   * Enqueue an idempotent control write for bounded retry. Control capacity is
   * reserved: it does not consume canonical bulk admission, and it stays
   * serviceable while canonical admission is refused. Overflow of the control
   * reserve itself is a genuine host fault and is refused typed.
   */
  enqueueControlOperation(operation: RuntimeControlOperation): "accepted" | "refused" {
    if (this.health.isAdmissionClosed()) return "refused";
    const result = this.fenceControl.enqueueControlOperation(operation);
    if (result === "refused") {
      // Control reserve exhaustion is explicit and bounded: close bulk
      // admission with a fatal-class diagnostic rather than silently dropping
      // a durable-state write.
      this.applyFailure(
        new Error(`Runtime control reserve exhausted for "${operation.describe}".`),
        "fatal",
        undefined,
        false,
      );
      console.error(
        `[db] runtime control reserve exhausted; refusing control write "${operation.describe}".`,
      );
    } else {
      this.scheduleImmediateFlush();
    }
    return result;
  }

  drainControlOperations(key?: string): Promise<void> {
    return this.fenceControl.drainControlOperations(key);
  }

  pendingControlOperations(): number {
    return this.fenceControl.pendingControlOperations();
  }

  private async executeControlOperation(
    operation: RuntimeControlOperation,
  ): Promise<RuntimeControlWriteResult> {
    if (this.health.isAdmissionClosed()) {
      return { ok: false, errorClass: "fatal", error: new Error("Persistence is shut down.") };
    }
    try {
      await operation.run();
      this.health.noteSuccessWithoutQueue();
      return { ok: true };
    } catch (error) {
      if (error instanceof RuntimePersistenceDegradedError) {
        // The write observed the degradation; do NOT re-apply it (which would
        // double-count retryable failures and can misclassify).
        return { ok: false, errorClass: error.errorClass, error };
      }
      if (error instanceof RuntimePersistenceContaminatedError) {
        return { ok: false, errorClass: "storage", error };
      }
      if (error instanceof RuntimePersistenceBusyError) {
        return { ok: false, errorClass: "retryable", error };
      }
      const errorClass = classifyStorageError(error);
      this.applyFailure(error, errorClass, undefined, false);
      return { ok: false, errorClass, error };
    }
  }

  /**
   * Commit every accepted event for a thread and report the persist watermark.
   * Never throws; a failed commit returns `degraded` with the entry retained.
   * A contaminated thread refuses even when the queue drained.
   */
  barrier(threadId: string): RuntimeBarrierResult {
    const contamination = this.admission.getContamination(threadId);
    if (contamination) {
      return {
        kind: "contaminated",
        reason: contamination.reason,
        persistSeq: this.queue.committedThrough(threadId),
        refusedEvents: contamination.refusedEvents,
        refusedBytes: contamination.refusedBytes,
      };
    }
    if (!this.queue.hasPending(threadId)) {
      // A clean barrier is also a health observation: age/watermark signals and
      // stable-window recovery must not depend on a write having happened.
      this.health.maybeRecover();
      this.health.maybeRecoverFromRefusing();
      this.health.evaluateWatermarks();
      return { kind: "committed", persistSeq: this.queue.committedThrough(threadId) };
    }
    if (this.durableGap.managed) {
      this.scheduleImmediateFlush();
      return {
        kind: "degraded",
        persistSeq: this.queue.committedThrough(threadId),
        pendingEvents: this.queue.pendingEvents(threadId),
        pendingBytes: this.queue.pendingBytes(threadId),
        errorClass: "retryable",
        error: new RuntimePersistenceBusyError(threadId, "fence", 100),
      };
    }
    const started = this.options.now();
    const outcome = this.queue.flushThread(threadId);
    this.health.recordDuration(this.options.now() - started);
    if (outcome.kind === "failed") {
      const errorClass = classifyStorageError(outcome.error);
      this.applyFailure(outcome.error, errorClass, threadId);
      return {
        kind: "degraded",
        persistSeq: this.queue.committedThrough(threadId),
        pendingEvents: this.queue.pendingEvents(threadId),
        pendingBytes: this.queue.pendingBytes(threadId),
        errorClass,
        error: outcome.error,
      };
    }
    if (this.queue.hasPending(threadId)) {
      // The thread is pinned by an active fence: the committed prefix is exact
      // but not complete. Report a retryable refusal instead of claiming the
      // thread drained.
      return {
        kind: "degraded",
        persistSeq: this.queue.committedThrough(threadId),
        pendingEvents: this.queue.pendingEvents(threadId),
        pendingBytes: this.queue.pendingBytes(threadId),
        errorClass: "retryable",
        error: new RuntimePersistenceBusyError(threadId, "fence", 100),
      };
    }
    if (outcome.kind === "committed") {
      this.health.noteQueueSuccess();
    }
    return { kind: "committed", persistSeq: this.queue.committedThrough(threadId) };
  }

  /**
   * Barrier for readers that must not serve a short transcript with a fresh
   * cursor. Throws a typed refusal instead of returning partial content.
   */
  barrierOrThrow(threadId: string): number {
    const result = this.barrier(threadId);
    if (result.kind === "committed") return result.persistSeq;
    if (result.kind === "contaminated") {
      throw new RuntimePersistenceContaminatedError(
        threadId,
        result.reason,
        result.refusedEvents,
        result.refusedBytes,
        this.health.currentRetryDelayMs("storage"),
      );
    }
    throw new RuntimePersistenceDegradedError(
      threadId,
      result.pendingEvents,
      result.pendingBytes,
      result.errorClass,
      this.health.currentRetryDelayMs(result.errorClass),
      result.error,
    );
  }

  /** Pin the thread's intake prefix; see {@link RuntimeFenceControl}. */
  beginFence(threadId: string): RuntimeFenceToken {
    return this.fenceControl.beginFence(threadId);
  }

  /** Commit the pinned prefix in bounded chunks; see {@link RuntimeFenceControl}. */
  flushFence(
    token: RuntimeFenceToken,
    options: { deadlineMs?: number; signal?: AbortSignal } = {},
  ): Promise<RuntimeFenceResult> {
    return this.fenceControl.flushFence(token, options);
  }

  /** Read behind a held fence and release it in the same turn. */
  readFenced<T>(token: RuntimeFenceToken, read: () => T): T {
    return this.fenceControl.readFenced(token, read);
  }

  readFencedAsync<T>(token: RuntimeFenceToken, read: () => T | Promise<T>): Promise<T> {
    return this.fenceControl.readFencedAsync(token, read);
  }

  releaseFence(token: RuntimeFenceToken): void {
    this.fenceControl.releaseFence(token);
  }

  /** Number of queued fence/mutation waiters (diagnostics/tests). */
  accessWaiterCount(threadId?: string): number {
    return this.fenceControl.waiterCount(threadId);
  }

  /**
   * Run one content mutation under the per-thread gate. The operation may
   * await; the gate is held until it settles, so no fence or other mutation
   * can interleave.
   *
   * Contamination semantics (the correction to the original design):
   * - `reset` and `replace` are authoritative rebases. They are reachable
   *   while contaminated: the applied rebase explicitly supersedes the
   *   accepted-but-uncommitted prefix (recorded, never silent) and clears
   *   contamination. A failed rebase keeps the pending events and the
   *   contamination.
   * - `truncate` preserves a prefix and therefore refuses a contaminated
   *   thread typed; it cannot truthfully rebase a hole it does not own.
   * - `delete` discards because the rows are going away.
   * - `acknowledge` (B1 GUI durable-gap recovery) records the durable notice
   *   and clears only the matching episode evidence. On `applied` the accepted
   *   prefix is superseded (counted in the notice) and contamination cleared;
   *   `already`/`stale`/failure discard nothing.
   *
   * The operation callback is synchronous by contract, checked at the boundary
   * (`assertSynchronousMutationCallback` before it runs and
   * `requireSynchronousMutationResult` on its result): an async callback would
   * suspend the mutation body, letting events admitted during the await be
   * superseded by the rebase without any record. All shipped callers pass
   * synchronous callbacks; an async result is refused instead of awaited.
   */
  runThreadMutation<T>(
    threadId: string,
    kind: "truncate" | "replace" | "reset" | "delete" | "acknowledge",
    operation: SynchronousMutationCallback<T>,
    options: { deadlineMs?: number } = {},
  ): Promise<T> {
    return this.fenceControl.runMutation(
      threadId,
      kind,
      () => this.executeMutation(threadId, kind, operation),
      options,
    );
  }

  /**
   * B1 GUI durable-gap acknowledgement. Runs under the per-thread mutation
   * gate (ordering against fences/truncates/rebases) and the caller's
   * supervisor dispatch lock; the episode precondition and the
   * delete+notice transaction share one commit. Only an `applied`
   * result supersedes the accepted-but-uncommitted prefix — its count was
   * folded into the durable notice before the discard, and no committed
   * transcript row is ever touched.
   */
  acknowledgeThreadRuntimeGap(
    threadId: string,
    token: string,
    post?: PostGapAcknowledgement,
  ): Promise<RuntimeHistoryGapAcknowledgeResult> {
    if (post)
      return this.withNativeRebase(
        threadId,
        "acknowledge",
        () =>
          this.durableGap.acknowledgeNative(
            threadId,
            token,
            {
              events: this.queue.pendingEvents(threadId),
              bytes: this.queue.pendingLogicalBytes(threadId),
            },
            post,
          ),
        (result) => result.outcome === "applied",
      );
    if (this.durableGap.managed)
      return Promise.reject(new Error("Managed acknowledgement requires the native writer."));
    return this.runThreadMutation(threadId, "acknowledge", () => {
      // Counted at the gate, in the same synchronous turn as the transaction:
      // a concurrent flush that committed part of the prefix before the gate
      // grant is not miscounted as superseded loss.
      const acceptedEvents = this.queue.pendingEvents(threadId);
      const acceptedBytes = this.queue.pendingLogicalBytes(threadId);
      const result = this.durableGap.acknowledgeThreadGap(threadId, token, {
        events: acceptedEvents,
        bytes: acceptedBytes,
      });
      if (result.outcome === "applied") {
        const discarded = this.queue.discard(threadId);
        this.admission.clearContaminationForRebase(threadId, discarded);
        this.options.onAuthoritativeHistoryChanged?.(threadId);
      }
      return result;
    });
  }

  /** Ordinary read-only current episode descriptor (fail closed when unreadable). */
  getThreadRuntimeGapDescriptor(threadId: string): RuntimeHistoryGapDescriptor | null {
    return this.durableGap.getGapDescriptor(threadId);
  }

  /** Ordinary read-only durable notice (fail closed when unreadable). */
  getThreadRuntimeGapNotice(threadId: string): RuntimeHistoryNotice | null {
    return this.durableGap.getNotice(threadId);
  }

  /** Bounded derived notice lookup for live/replay scoping (WS lane consumes). */
  lookupRuntimeNotice(threadId: string): RuntimeHistoryNoticeLookup {
    return this.durableGap.lookupNotice(threadId);
  }

  /**
   * Synchronous mutation fast path for callers whose contract is synchronous
   * (checkpoint truncate). Grants only when the thread has no active or queued
   * fence/mutation; otherwise throws typed busy. The operation runs in one
   * turn, so it can never land inside a fence's flush/read window.
   */
  tryRunThreadMutation<T>(
    threadId: string,
    kind: "truncate" | "replace" | "reset",
    operation: SynchronousMutationCallback<T>,
  ): T {
    if (this.queue.hasAsyncWriteInFlight(threadId)) {
      throw new RuntimePersistenceBusyError(
        threadId,
        "mutation",
        this.health.currentRetryDelayMs(),
      );
    }
    return this.fenceControl.tryRunMutation(threadId, kind, () =>
      this.executeMutationSync(threadId, kind, operation),
    );
  }

  /**
   * Async mutation body: the accepted prefix commits in bounded chunks with a
   * yield between chunks (the scheduler already holds the thread), then the
   * operation applies.
   */
  private async executeMutation<T>(
    threadId: string,
    kind: "truncate" | "replace" | "reset" | "delete" | "acknowledge",
    operation: () => T,
  ): Promise<T> {
    assertSynchronousMutationCallback(operation);
    const contamination = this.admission.getContamination(threadId);
    if (contamination && kind === "truncate") {
      throw contaminationError(threadId, contamination, this.health.currentRetryDelayMs("storage"));
    }
    if (kind === "truncate" || ((kind === "reset" || kind === "replace") && !contamination)) {
      await this.fenceControl.flushPrefix(threadId);
    }
    // Join already-posted writes before the synchronous mutation. In particular,
    // acknowledgement counts/discards only the uncommitted remainder; it must
    // not flush that remainder before its durable transaction applies.
    while (this.queue.hasAsyncWriteInFlight(threadId)) {
      await this.queue.waitForAsyncWriteInFlight(threadId);
    }
    if (kind === "truncate") this.assertCleanForTruncate(threadId);
    const value = requireSynchronousMutationResult(operation());
    if (kind === "delete" || kind === "reset" || kind === "replace") {
      this.supersedePendingPrefix(threadId);
    } else if (kind === "truncate") {
      this.options.onAuthoritativeHistoryChanged?.(threadId);
    }
    return value;
  }

  private assertCleanForTruncate(threadId: string): void {
    const contamination = this.admission.getContamination(threadId);
    if (contamination) {
      throw contaminationError(threadId, contamination, this.health.currentRetryDelayMs("storage"));
    }
  }

  /** Post only once the previous writer has settled. Keep fresh admissions
   * separate from the prefix the transaction actually supersedes. */
  runNativeRebase<T>(
    threadId: string,
    kind: "reset" | "replace" | "delete",
    post: (evidence: NativeRebaseEvidence) => Promise<T>,
  ): Promise<T> {
    return this.withNativeRebase(
      threadId,
      kind,
      () => {
        const resolution = this.durableGap.resolve(threadId);
        if (resolution.kind === "error") throw resolution.error;
        const gap =
          resolution.kind === "exact"
            ? {
                episodeId: resolution.episodeId,
                refusedEvents: resolution.refusedEvents,
                refusedBytes: resolution.refusedBytes,
              }
            : null;
        return post({ currentEpoch: this.durableGapRebaseEpoch(), gap });
      },
      () => true,
    );
  }

  private withNativeRebase<T>(
    threadId: string,
    kind: "reset" | "replace" | "delete" | "acknowledge",
    post: () => Promise<T>,
    isApplied: (result: T) => boolean,
  ): Promise<T> {
    const operation = this.fenceControl.runMutation(threadId, kind, async () => {
      if ((kind === "replace" || kind === "reset") && !this.admission.getContamination(threadId))
        await this.fenceControl.flushPrefix(threadId);
      // Each wait can allow the other writer to post again. Freeze the
      // prefix only once both counters and persisted events are stable.
      for (;;) {
        const receipt = this.durableGap.pendingReceipt(threadId);
        if (receipt) await receipt;
        else if (this.queue.hasAsyncWriteInFlight(threadId))
          await this.queue.waitForAsyncWriteInFlight(threadId);
        else break;
      }
      const unchanged = this.admission.captureGap(threadId);
      const finish = this.queue.beginRebase(threadId);
      let applied = false;
      try {
        const result = await post();
        applied = isApplied(result);
        return result;
      } finally {
        const discarded = finish(applied);
        if (applied) {
          const preserve = !unchanged();
          this.admission.clearContaminationForRebase(threadId, discarded, preserve);
          if (!preserve && kind !== "acknowledge") this.durableGap.forgetThread(threadId);
          this.options.onAuthoritativeHistoryChanged?.(threadId);
        }
      }
    });
    return this.trackNativeMutation(operation);
  }

  private trackNativeMutation<T>(operation: Promise<T>): Promise<T> {
    this.nativeMutations.add(operation);
    const release = () => {
      this.nativeMutations.delete(operation);
    };
    void operation.then(release, release);
    return operation;
  }

  /** A truncate never supersedes the pending prefix. Keep readers behind
   * the gate until the writer acknowledges the transaction. */
  runNativeTruncate<T>(threadId: string, post: () => Promise<T>): Promise<T> {
    const operation = this.fenceControl.runMutation(threadId, "truncate", async () => {
      await this.fenceControl.flushPrefix(threadId);
      while (this.queue.hasAsyncWriteInFlight(threadId)) {
        await this.queue.waitForAsyncWriteInFlight(threadId);
      }
      this.assertCleanForTruncate(threadId);
      const receipt = await post();
      this.options.onAuthoritativeHistoryChanged?.(threadId);
      return receipt;
    });
    return this.trackNativeMutation(operation);
  }

  /**
   * Synchronous mutation body for the checkpoint truncate boundary. Applies
   * the same checked synchronous-callback contract as the async path: an
   * `async` callback is refused before it runs and a thenable result is
   * refused before the supersede, so a type-bypassed caller cannot discard the
   * accepted prefix outside the gate.
   */
  private executeMutationSync<T>(
    threadId: string,
    kind: "truncate" | "replace" | "reset",
    operation: () => T,
  ): T {
    assertSynchronousMutationCallback(operation);
    const contamination = this.admission.getContamination(threadId);
    if (contamination && kind === "truncate") {
      throw contaminationError(threadId, contamination, this.health.currentRetryDelayMs("storage"));
    }
    if (kind === "reset" || kind === "replace") {
      if (!contamination) this.fenceControl.commitPrefixSync(threadId);
      const value = requireSynchronousMutationResult(operation());
      this.supersedePendingPrefix(threadId);
      return value;
    }
    this.fenceControl.commitPrefixSync(threadId);
    const value = requireSynchronousMutationResult(operation());
    this.options.onAuthoritativeHistoryChanged?.(threadId);
    return value;
  }

  private supersedePendingPrefix(threadId: string): void {
    const discarded = this.queue.discard(threadId);
    this.admission.clearContaminationForRebase(threadId, discarded);
    // The applied rebase cleared the durable evidence inside its own SQL
    // transaction; the in-memory pending obligation and resolution cache go
    // with the supersede so no stale evidence survives the repair.
    this.durableGap.forgetThread(threadId);
    this.options.onAuthoritativeHistoryChanged?.(threadId);
  }

  /** Drop a thread's buffered writes; only for deletion or an applied rebase. */
  discard(threadId: string): void {
    this.queue.discard(threadId);
    this.options.onAuthoritativeHistoryChanged?.(threadId);
  }

  /**
   * Commit a thread's full accepted prefix in chunk-bound synchronous
   * transactions (no yield). Exists for synchronous contract boundaries that
   * must address accepted-but-uncommitted events, such as the checkpoint
   * revert gate. Throws typed degraded/contaminated refusals instead of
   * reading behind uncommitted or refused state.
   */
  commitThreadPrefixSync(threadId: string): number {
    this.fenceControl.commitPrefixSync(threadId);
    return this.queue.committedThrough(threadId);
  }

  /**
   * Async prefix commit for control-queue callers (e.g. `thread-state` turn
   * completion) and async `revertCheckpoint` preflight, safely joining any
   * in-flight `databaseWriteWorker` batch before committing remaining events.
   */
  async commitThreadPrefixAsync(threadId: string): Promise<number> {
    await this.fenceControl.flushPrefix(threadId);
    await this.queue.waitForAsyncWriteInFlight(threadId);
    return this.queue.committedThrough(threadId);
  }

  waitForAsyncWrites(threadId?: string): Promise<void> {
    return this.queue.waitForAsyncWriteInFlight(threadId);
  }

  hasPending(threadId?: string): boolean {
    return this.queue.hasPending(threadId);
  }

  /** Committed item reads may bypass read-only fences only while that item is unchanged. */
  canReadCommittedItem(threadId: string, itemId: string): boolean {
    return (
      !this.queue.hasPendingItemWrite(threadId, itemId) &&
      !this.fenceControl.hasPendingMutation(threadId)
    );
  }

  pendingThreadIds(): string[] {
    return this.queue.pendingThreadIds();
  }

  pendingItemPayloadEvents(): ReturnType<RuntimeWriteQueue["pendingItemPayloadEvents"]> {
    return this.queue.pendingItemPayloadEvents();
  }

  pendingStats(): { threads: number; events: number; bytes: number; oldestAgeMs: number | null } {
    const stats = this.queue.stats();
    return {
      threads: stats.pendingThreads,
      events: stats.pendingEvents,
      bytes: stats.pendingEstimatedBytes,
      oldestAgeMs: stats.oldestPendingAgeMs,
    };
  }

  private beginShutdown(): number {
    this.health.setAdmissionClosed();
    this.stopTimers();
    this.fenceControl.cancelActiveFences();
    return this.options.now();
  }

  private shutdownBudget(started: number, deadlineMs: number) {
    const elapsed = this.options.now() - started;
    if (elapsed >= deadlineMs) return null;
    return {
      maxThreads: 16,
      maxBytes: 16 * 1024 * 1024,
      maxMs: Math.min(Math.max(1, deadlineMs - elapsed), 50),
      now: this.options.now,
    };
  }

  /** Direct SQLite owners and the final close hook run synchronously. */
  shutdown(deadlineMs: number = this.options.shutdownDrainMs): RuntimeShutdownReport {
    const started = this.beginShutdown();
    if (this.durableGap.managed) return this.finishShutdown(this.health.getLastErrorClass());
    let errorClass = this.health.getLastErrorClass();
    while (this.queue.hasPending()) {
      const budget = this.shutdownBudget(started, deadlineMs);
      if (!budget) break;
      const result = this.queue.flushBudgeted(budget);
      this.recordBudgetedResult(result, false);
      if (result.failure) {
        errorClass = classifyStorageError(result.failure.error);
        break;
      }
      if (result.flushedThreads === 0) break;
    }
    return this.finishShutdown(errorClass);
  }

  /** Keep the native owner until it acknowledges even the last partial
   * batch. The budget limits new batches, never an outstanding receipt. */
  async shutdownNative(
    deadlineMs: number = this.options.shutdownDrainMs,
  ): Promise<RuntimeShutdownReport> {
    const writers = this.options.resolveAsyncWriters?.();
    if (!writers) throw new Error("Native runtime writer unavailable during shutdown.");
    const started = this.beginShutdown();
    await Promise.allSettled(this.nativeMutations);
    await this.waitForAsyncWrites();
    let errorClass = this.health.getLastErrorClass();
    while (this.queue.hasPending()) {
      const budget = this.shutdownBudget(started, deadlineMs);
      if (!budget) break;
      const result = await this.queue.flushBudgetedAsync(budget, writers);
      this.recordBudgetedResult(result, false);
      if (result.failure) {
        errorClass = classifyStorageError(result.failure.error);
        break;
      }
      if (result.flushedThreads === 0) break;
    }
    return this.finishShutdown(errorClass);
  }

  private finishShutdown(errorClass: RuntimeStorageErrorClass | null): RuntimeShutdownReport {
    if (!this.queue.hasPending()) {
      const drained: RuntimeShutdownReport = {
        kind: "drained",
        committedThroughPersistSeq: this.queue.stats().committedThroughPersistSeq,
      };
      this.shutdownReport = drained;
      return drained;
    }
    const stats = this.queue.stats();
    const incomplete: RuntimeShutdownReport = {
      kind: "incomplete",
      pendingEvents: stats.pendingEvents,
      pendingBytes: stats.pendingEstimatedBytes,
      oldestPendingAgeMs: stats.oldestPendingAgeMs,
      errorClass,
      message: `Runtime persistence shutdown left ${stats.pendingEvents} accepted event(s) (${stats.pendingEstimatedBytes} estimated bytes) uncommitted.`,
    };
    this.shutdownReport = incomplete;
    return incomplete;
  }

  /** Stop retry scheduling (close path and tests). Pending entries are kept. */
  stopTimers(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.immediate !== undefined) {
      clearImmediate(this.immediate);
      this.immediate = undefined;
    }
  }

  /**
   * Close-time hook: drain, then throw when work is left so `closeDatabase`
   * keeps the handle open instead of dropping accepted events and reporting a
   * successful commit.
   */
  drainBeforeClose(deadlineMs?: number): RuntimeShutdownReport {
    const report = this.shutdown(deadlineMs);
    if (report.kind === "incomplete") {
      throw new RuntimePersistenceDrainIncompleteError(report);
    }
    this.finalizeDurableGapClose();
    this.queue.clear();
    this.fenceControl.clearControlOperations();
    return report;
  }

  sample(): RuntimePersistenceSample {
    const stats = this.queue.stats();
    const counters = this.health.counters();
    const durations = [...counters.flushDurationsMs].sort((a, b) => a - b);
    return {
      state: this.getState(),
      pendingThreads: stats.pendingThreads,
      pendingEvents: stats.pendingEvents,
      pendingEstimatedBytes: stats.pendingEstimatedBytes,
      oldestPendingAgeMs: stats.oldestPendingAgeMs,
      admittedEvents: stats.admittedEvents,
      refusedAdmissions: counters.refusedAdmissions,
      refusedEvents: stats.refusedEvents,
      refusedBytes: stats.refusedBytes,
      flushAttempts: counters.flushAttempts,
      flushSuccesses: counters.flushSuccesses,
      flushFailuresRetryable: counters.flushFailuresRetryable,
      flushFailuresStorage: counters.flushFailuresStorage,
      flushFailuresFatal: counters.flushFailuresFatal,
      flushDurationMs: {
        count: durations.length,
        p50: percentile(durations, 0.5),
        p95: percentile(durations, 0.95),
        max: durations.length === 0 ? null : durations[durations.length - 1]!,
      },
      committedThroughPersistSeq: stats.committedThroughPersistSeq,
      coalescedInputBytes: stats.coalescedInputBytes,
      coalescedOutputBytes: stats.coalescedOutputBytes,
      producerSignal: this.getProducerSignal(),
      shutdown: this.shutdownReport === null ? "not-attempted" : this.shutdownReport.kind,
      oversizeEvents: stats.oversizeEvents,
      oversizeBytes: stats.oversizeBytes,
      contaminatedThreads: this.admission.contaminatedThreadCount(),
      pauseThresholdBytes: this.getPauseThresholdBytes(),
      pauseThresholdClamped: this.isPauseThresholdClamped(),
      controlOperationsPending: this.fenceControl.pendingControlOperations(),
      accessWaiters: this.fenceControl.waiterCount(),
      supersededAcceptedEvents: this.admission.supersededAcceptedEventCount(),
    };
  }

  /**
   * Re-arm the pipeline for a freshly opened database handle. Tests and
   * long-lived processes reopen the profile; without this, a close would leave
   * admission permanently closed.
   */
  resetForNewConnection(): void {
    this.stopTimers();
    this.asyncFlushInFlight = false;
    this.asyncChunkThreadsInFlight.clear();
    this.queue.clear();
    this.fenceControl.cancelActiveFences();
    this.fenceControl.clearControlOperations();
    this.admission.clearAll();
    this.health.resetForNewConnection();
    // Derived durable-resolution state goes with the connection; pending
    // evidence obligations stay tracked (only a durable write or an applied
    // rebase/delete clears them).
    this.durableGap.resetForConnection();
    this.shutdownReport = null;
  }

  /**
   * Test-only: disable synchronous capacity relief so a configured bound
   * refuses immediately, the way storage that cannot keep up still does.
   */
  setCapacityReliefForTests(enabled: boolean): void {
    this.options.capacityRelief = enabled;
  }

  /** Test-only reset of health counters (not part of the production contract). */
  resetCountersForTests(): void {
    this.health.resetCountersForTests();
  }

  private scheduleFlush(delayMs: number, keepAlive = false): void {
    if (this.health.isAdmissionClosed()) return;
    if (this.timer !== undefined || this.immediate !== undefined) return;
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        this.runFlushCycle();
      },
      Math.max(0, delayMs),
    );
    if (!keepAlive) this.timer.unref?.();
  }

  private scheduleImmediateFlush(): void {
    if (this.health.isAdmissionClosed()) return;
    if (this.immediate !== undefined) return;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.immediate = setImmediate(() => {
      this.immediate = undefined;
      this.runFlushCycle();
    });
    // Active chunks must wake the next loop iteration. An unreferenced
    // immediate can wait in poll while new input replenishes flushed threads,
    // preventing the queue from emptying and returning to its batch interval.
    // Only this bounded continuation keeps the loop alive; idle timers do not.
  }

  private runFlushCycle(): void {
    if (this.health.isAdmissionClosed()) return;
    this.fenceControl.releaseExpiredFences();
    this.fenceControl.processDueControlOperations();
    this.health.maybeRecover();
    this.health.maybeRecoverFromRefusing();
    // Commit a backlog past the age pause point before the age bound below
    // turns it into a refusal.
    this.relieveAgedBacklog();
    const age = this.queue.oldestPendingAgeMs(this.options.now());
    const bounds = this.queue.getBounds();
    if (age !== null && age >= bounds.maxPendingAgeMs) {
      this.health.noteRefusalFailure();
      this.health.transitionTo("refusing");
      this.health.emitSignal({ kind: "stop", reason: "age" });
    } else if (age !== null && age >= bounds.maxPendingAgeMs / 2) {
      this.health.emitSignal({ kind: "pause", reason: "age" });
    }

    if (!this.queue.hasPending()) {
      this.health.evaluateWatermarks();
      this.scheduleFlush(this.options.flushIntervalMs);
      return;
    }

    const asyncWriters = this.options.resolveAsyncWriters?.();
    if (asyncWriters) {
      if (this.asyncFlushInFlight) return;
      this.asyncFlushInFlight = true;
      const generation = this.queue.generation;
      void this.queue
        .flushBudgetedAsync(
          {
            maxThreads: FLUSH_MAX_THREADS,
            maxBytes: FLUSH_MAX_BYTES,
            maxMs: FLUSH_MAX_MS,
            now: this.options.now,
            ...(this.asyncChunkThreadsInFlight.size > 0
              ? { excludeThreadIds: new Set(this.asyncChunkThreadsInFlight) }
              : {}),
          },
          asyncWriters,
        )
        .then((result) => {
          if (generation !== this.queue.generation) return;
          this.asyncFlushInFlight = false;
          if (this.health.isAdmissionClosed()) return;
          const failed = this.recordBudgetedResult(result, true);
          if (failed) return;
          if (result.remainingThreads > 0 && result.flushedThreads > 0) {
            if (
              this.fenceControl.waiterCount() > 0 ||
              this.queue.forceFlushThreadIds().length > 0
            ) {
              this.scheduleImmediateFlush();
            } else {
              this.scheduleFlush(0, true);
            }
            return;
          }
          if (result.flushedThreads === 0) {
            this.scheduleFlush(this.options.flushIntervalMs);
            return;
          }
          this.health.evaluateWatermarks();
          this.scheduleFlush(
            this.queue.hasPending()
              ? this.health.currentRetryDelayMs()
              : this.options.flushIntervalMs,
          );
        });
      return;
    }

    const result = this.queue.flushBudgeted({
      maxThreads: FLUSH_MAX_THREADS,
      maxBytes: FLUSH_MAX_BYTES,
      maxMs: FLUSH_MAX_MS,
      now: this.options.now,
    });
    const failed = this.recordBudgetedResult(result, true);
    if (failed) return;
    if (result.remainingThreads > 0 && result.flushedThreads > 0) {
      // Yield through the timer phase (`scheduleFlush(0, true)`) instead of a
      // tight `setImmediate` chain when no read fence is actively waiting, so
      // libuv polls pending HTTP `/history` sockets and WebSocket I/O between
      // write slices while still keeping the process alive until the accepted
      // backlog finishes draining.
      if (this.fenceControl.waiterCount() > 0 || this.queue.forceFlushThreadIds().length > 0) {
        this.scheduleImmediateFlush();
      } else {
        this.scheduleFlush(0, true);
      }
      return;
    }
    if (result.flushedThreads === 0) {
      this.scheduleFlush(this.options.flushIntervalMs);
      return;
    }
    this.health.evaluateWatermarks();
    this.scheduleFlush(
      this.queue.hasPending() ? this.health.currentRetryDelayMs() : this.options.flushIntervalMs,
    );
  }

  /**
   * Synchronous capacity relief for admission: spill unposted stream text if a
   * worker owns a prefix, or commit a bounded chunk of the bound thread's prefix
   * (or of the oldest pending thread for a global bound)
   * so a burst waits on SQLite instead of being refused. The admission loop
   * calls again until the event fits, so the host blocks only for the bytes the
   * burst needs, never for a whole backlog. A read fence that pins the prefix
   * is preempted (its reader gets a retryable refusal). A storage failure
   * stops relief and takes the normal failure/backoff path, so the caller then
   * refuses truthfully. True only when resident capacity was freed.
   */
  private relieveCapacity(scope: RuntimeRefusalScope, threadId?: string, byteDeficit = 0): boolean {
    if (this.options.capacityRelief === false || this.health.isAdmissionClosed()) return false;
    // Fatal storage never recovers, and failing storage retries only on its
    // backoff schedule; any other refusing state is a backlog verdict that
    // committing the backlog resolves.
    if (this.health.getState() === "refusing" && this.health.getLastErrorClass() === "fatal")
      return false;
    if (!this.health.isStorageRetryDue()) return false;
    const asyncWritersActive = Boolean(this.options.resolveAsyncWriters?.());
    if (
      byteDeficit > 0 &&
      this.queue.spillQueuedText(scope === "thread" ? threadId : undefined, byteDeficit)
    )
      return true;
    // The synchronous caller can free resident bytes by spilling, but a
    // managed commit must keep custody until the native writer replies.
    if (this.durableGap.managed) {
      if (!this.asyncFlushInFlight) this.scheduleImmediateFlush();
      return false;
    }
    const threadIds =
      scope === "thread" && threadId !== undefined ? [threadId] : this.queue.pendingThreadIds();
    for (const id of threadIds) {
      if (this.queue.hasAsyncWriteInFlight(id)) continue;
      if (this.queue.isPinned(id)) this.fenceControl.preemptFences(id);
      const started = this.options.now();
      const outcome = this.queue.flushThreadThrough(
        id,
        Number.MAX_SAFE_INTEGER,
        DEFAULT_RUNTIME_FLUSH_CHUNK,
        asyncWritersActive ? 100 : undefined,
      );
      this.health.recordDuration(this.options.now() - started);
      if (outcome.kind === "failed") {
        this.applyFailure(outcome.error, classifyStorageError(outcome.error), id);
        if (scope === "global" && outcome.error instanceof RuntimeScratchReadError) continue;
        return false;
      }
      if (outcome.kind === "committed" && outcome.committedEvents > 0) {
        this.health.noteReliefSuccess();
        return true;
      }
    }
    return false;
  }

  /**
   * Past the age pause point, commit the backlog before the age bound refuses.
   * Bounded per call; the admission and flush cycles that call it continue.
   */
  private relieveAgedBacklog(): void {
    if (this.durableGap.managed) return;
    const pauseAgeMs = this.queue.getBounds().maxPendingAgeMs / 2;
    const started = this.options.now();
    while (this.options.now() - started < AGED_RELIEF_MAX_MS) {
      const age = this.queue.oldestPendingAgeMs(this.options.now());
      if (age === null || age < pauseAgeMs) return;
      // Each relief commits at least one event or reports no progress.
      if (!this.relieveCapacity("global")) return;
    }
  }

  /** Returns true when the cycle failed (a backoff timer was scheduled). */
  private recordBudgetedResult(result: RuntimeBudgetedFlushResult, schedule: boolean): boolean {
    this.health.noteFlushAttempts(result.flushedThreads + (result.failure ? 1 : 0));
    if (result.flushedThreads > 0) {
      this.health.recordDuration(result.elapsedMs);
      this.health.noteQueueSuccess();
    }
    if (!result.failure) return false;
    const errorClass = classifyStorageError(result.failure.error);
    this.applyFailure(result.failure.error, errorClass, result.failure.threadId, schedule);
    return true;
  }

  /** Classify + apply + schedule; returns the class for the typed refusal. */
  private applyFlushFailure(error: unknown, threadId: string): RuntimeStorageErrorClass {
    const errorClass = classifyStorageError(error);
    this.applyFailure(error, errorClass, threadId);
    return errorClass;
  }

  private applyFailure(
    error: unknown,
    errorClass: RuntimeStorageErrorClass,
    threadId?: string,
    schedule = true,
  ): void {
    if (error instanceof RuntimeScratchReadError) {
      this.options.onFailure?.(error, "storage", threadId);
      if (schedule) this.scheduleFlush(this.options.flushIntervalMs);
      return;
    }
    this.health.applyFailure(error, errorClass, threadId);
    if (schedule) this.scheduleFlush(this.health.currentRetryDelayMs(errorClass));
  }
}

function yieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

/**
 * Checked synchronous-callback contract for thread mutations. An `async`
 * callback is refused before it runs (its synchronous prefix would otherwise
 * execute), and a synchronous callback that returns a thenable is refused
 * before `supersedePendingPrefix`: awaiting either would let events admitted
 * during the await be discarded after the rebase applied, with no record of
 * the gap. The forbidden promise is observed so a later rejection cannot
 * surface as an unhandled rejection.
 */
function assertSynchronousMutationCallback(operation: () => unknown): void {
  const constructorName = (operation as { constructor?: { name?: string } }).constructor?.name;
  if (constructorName === "AsyncFunction") {
    throw new Error(
      "Runtime thread mutation callbacks must be synchronous; an async callback would supersede events admitted during its await.",
    );
  }
}

function requireSynchronousMutationResult<T>(value: T): T {
  if (isThenable(value)) {
    void Promise.resolve(value).catch(() => {});
    throw new Error(
      "Runtime thread mutation callbacks must be synchronous; an async result would supersede events admitted during its await.",
    );
  }
  return value;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function percentile(sorted: readonly number[], fraction: number): number | null {
  if (sorted.length === 0) return null;
  const index = Math.min(sorted.length - 1, Math.floor(fraction * (sorted.length - 1)));
  return sorted[index] ?? null;
}
