import { RuntimeScratchReadError, RuntimeWriteQueueSpill } from "./runtimeWriteQueueSpill";
import type { RuntimeEvent } from "@/shared/contracts";
import { estimateRuntimeEventBytes } from "@/shared/runtimeEventSize";
import { payloadItemIdForRuntimeEvent } from "./runtimeItemCommitListeners";
import type { RuntimeAdmissionRefusalReason, RuntimeRefusalScope } from "./runtimePersistenceTypes";
import {
  RuntimeAdmissionReservations,
  type RuntimeAdmissionCost,
  type RuntimeReservationResult,
} from "./runtimeAdmissionReservations";
import {
  runtimeQueueCapacitySnapshot,
  type RuntimeQueueCapacityChange,
  type RuntimeQueueCapacitySnapshot,
} from "./runtimeQueueCapacity";
import {
  DEFAULT_RUNTIME_FLUSH_CHUNK,
  acknowledgeRuntimeFlush,
  flushRuntimeQueueBudgeted,
  flushRuntimeQueueBudgetedAsync,
  planRuntimeFlush,
  type PendingRuntimeThread,
  type RuntimeAsyncAtomicBatchWriter,
  type RuntimeAsyncWriteFlush,
  type RuntimeAtomicBatchWriter,
  type RuntimeBudgetedFlushOptions,
  type RuntimeBudgetedFlushResult,
  type RuntimeFlushChunkBounds,
  type RuntimeFlushOutcome,
  type RuntimeFlushPlan,
  type RuntimeFlushRecovery,
  type PendingRuntimeEvent,
  type RuntimeWriteFlush,
} from "./runtimeWriteQueueFlush";

// The native inventory needs only classification fields. Keep prompts,
// output and image bodies in the queue until the normal prefix commit.
function recoveryFields(value: unknown, fields: readonly string[]) {
  const result: Record<string, unknown> = {};
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const source = value as Record<string, unknown>;
    for (const key of fields) {
      if (!Object.hasOwn(source, key)) continue;
      const field = source[key];
      result[key] = typeof field === "string" || typeof field === "boolean" ? field : null;
    }
  }
  return result;
}

function recoveryPayload(value: unknown) {
  const fields = recoveryFields(value, [
    "name",
    "serverId",
    "status",
    "isSubAgent",
    "isCrossagent",
    "crossagentStatus",
  ]);
  if (value && typeof value === "object" && Object.hasOwn(value, "args")) {
    fields.args = recoveryFields((value as { args: unknown }).args, [
      "agentType",
      "agent_type",
      "subagent_type",
    ]);
  }
  return fields;
}

export { DEFAULT_RUNTIME_FLUSH_CHUNK } from "./runtimeWriteQueueFlush";
export type {
  RuntimeAsyncAtomicBatchWriter,
  RuntimeAsyncWriteFlush,
  RuntimeAtomicBatchWriter,
  RuntimeBudgetedFlushOptions,
  RuntimeBudgetedFlushResult,
  RuntimeFlushChunkBounds,
  RuntimeFlushOutcome,
  RuntimeWriteBatch,
  RuntimeWriteFlush,
} from "./runtimeWriteQueueFlush";

/**
 * Bounded, per-thread ordered buffering for canonical runtime events before
 * they reach SQLite. Replaces the previous unbounded map + whole-map flush.
 *
 * Contracts:
 *
 * - Per-thread order is never reordered; coalescing happens only at flush time
 *   and merges consecutive same-item/same-stream deltas.
 * - Admission is bounded by count and estimated bytes per thread and globally,
 *   and by age at the controller level. A count/byte bound is relieved before it
 *   refuses: the controller relieves capacity and retries the same event. When
 *   a worker owns a prefix, unposted stream text can be parked in a private
 *   temporary database without changing the order or the logical byte count. Acceptance stops at the first event that still
 *   does not fit (relief could not free room, e.g. storage failed) and the
 *   remaining events are refused (reported by the caller, never silently
 *   evicted). The refusal reason names the exact binding constraint and scope.
 * - A single canonical event has an explicit hard bound
 *   (`maxSingleEventBytes`). The host's per-thread accumulation bound
 *   (`maxPendingBytesPerThread`) is never silently enlarged: one event above it
 *   may occupy a **separately reserved oversize slot** only while the thread is
 *   otherwise empty, only up to the hard single-event bound, and only within
 *   the global budget. Oversize residency is accounted separately in `stats()`
 *   (`oversizeEvents`/`oversizeBytes`) so no consumer can mistake it for
 *   normal per-thread capacity. Above the hard bound the event is explicitly
 *   refused (`reason: "oversize"`) and the caller stops that producer; the
 *   event is never split or truncated.
 * - When a parked head cannot fit after bounded relief, a queue-wide synchronous
 *   one-event write slot provides separate transient working memory, at most
 *   `maxSingleEventBytes` estimated bytes (UTF-16 text may use twice that). It
 *   is never admission capacity; serialization already needs a single-event
 *   working copy. The parked row remains authoritative until write success.
 * - Nothing already pending is removed to make room. `discard` is the only
 *   removal path besides a committed flush, and callers use it only for a
 *   deletion or an authoritative rebase that explicitly supersedes the prefix.
 * - A failed `write` keeps the pending entry intact for a retry with backoff.
 *   The queue itself throws nothing; scheduling lives in the controller.
 * - A **prefix pin** (`pinThread`) records the intake watermark and forbids any
 *   flush path (barrier, budgeted cycle, fence chunk) from committing events
 *   above it until `releasePin`. This is the write-side half of the
 *   committed-prefix read barrier: while a fence holds, the durable prefix
 *   cannot grow past the pinned cursor, so a read behind the fence is exact.
 *
 * The queue owns no timer and no persistence state machine so it stays a
 * mechanical bounded buffer: admission, flush ordering, and barrier results are
 * all observable by the controller.
 */

export interface RuntimeQueueBounds {
  /** Global count cap across all threads. */
  maxPendingEventsGlobal: number;
  /** Global estimated-byte cap across all threads (hard bound). */
  maxPendingBytesGlobal: number;
  /** Per-thread count cap. */
  maxPendingEventsPerThread: number;
  /**
   * Per-thread accumulated-byte cap for multi-event batches. A lone oversize
   * event may exceed it only through the separately accounted oversize slot.
   */
  maxPendingBytesPerThread: number;
  /**
   * Hard bound for one canonical event. Above it admission refuses explicitly
   * (`reason: "oversize"`); the producer is stopped rather than silently
   * dropping or truncating the event.
   */
  maxSingleEventBytes: number;
  /** Age after which the controller must stop admission (checked on its tick). */
  maxPendingAgeMs: number;
}

/**
 * Synchronous capacity relief for a bound that would refuse admission. Commits
 * pending events or parks eligible text under byte pressure, returning true
 * only when capacity was freed so the admission loop makes progress.
 */
type RuntimeCapacityRelief = (
  threadId: string,
  scope: RuntimeRefusalScope,
  byteDeficit: number,
) => boolean;

export const DEFAULT_RUNTIME_QUEUE_BOUNDS: RuntimeQueueBounds = {
  maxPendingEventsGlobal: 100_000,
  maxPendingBytesGlobal: 64 * 1024 * 1024,
  maxPendingEventsPerThread: 10_000,
  maxPendingBytesPerThread: 16 * 1024 * 1024,
  maxSingleEventBytes: 8 * 1024 * 1024,
  maxPendingAgeMs: 30_000,
};

export interface RuntimeEnqueueResult {
  kind: "accepted" | "refused";
  /** Events accepted from this batch (0 when refused). */
  acceptedEvents: number;
  acceptedBytes: number;
  /** Events refused from this batch (0 when accepted). */
  refusedEvents: number;
  refusedBytes: number;
  /** Highest persistSeq allocated by this call (0 when nothing was accepted). */
  persistSeq: number;
  /** Present when at least one event was refused. The exact binding constraint. */
  reason?: RuntimeAdmissionRefusalReason;
  /** Present with `reason`: which budget refused. */
  scope?: RuntimeRefusalScope;
}

export interface RuntimeQueueStats {
  pendingThreads: number;
  pendingEvents: number;
  pendingEstimatedBytes: number;
  oldestPendingAgeMs: number | null;
  /** Events admitted since process start (intake accounting). */
  admittedEvents: number;
  admittedBytes: number;
  refusedEvents: number;
  refusedBytes: number;
  /**
   * Resident lone-oversize events/bytes admitted through the separately
   * reserved slot. Disjoint from normal per-thread batch residency only in the
   * sense that these threads hold nothing else; they are included in the
   * global totals above.
   */
  oversizeEvents: number;
  oversizeBytes: number;
  /** Input vs coalesced output byte estimates summed at flush time. */
  coalescedInputBytes: number;
  coalescedOutputBytes: number;
  committedThroughPersistSeq: number;
}

export class RuntimeWriteQueue {
  private readonly pending = new Map<string, PendingRuntimeThread>();
  private readonly committedByThread = new Map<string, number>();
  private readonly pins = new Map<string, number>();
  // Keep read fences independent of the temporary zero flush limit during a native rebase.
  private readonly rebases = new Map<string, { pin: number | null }>();
  private readonly bounds: RuntimeQueueBounds;
  private nextPersistSeq = 1;
  private committedThroughPersistSeq = 0;
  private admittedEvents = 0;
  private admittedBytes = 0;
  private refusedEvents = 0;
  private refusedBytes = 0;
  private oversizeEvents = 0;
  private oversizeBytes = 0;
  private coalescedInputBytes = 0;
  private coalescedOutputBytes = 0;
  private queueGeneration = 1;
  private capacityRevision = 0;
  private pendingEventsValue = 0;
  private pendingBytesValue = 0;
  private retainedPlanBytesValue = 0;
  private readonly retainedPlanBytesByThread = new Map<string, number>();
  private reservations: RuntimeAdmissionReservations | null = null;
  private flushRecovery: RuntimeFlushRecovery = { retryIndividually: false };
  private readonly asyncInFlightByThread = new Map<string, Promise<void>>();
  private readonly inFlightThrough = new Map<string, number>();
  private planningPrefixes = new Map<string, number>();
  private spill: RuntimeWriteQueueSpill | null = null;
  private workingSlot: { threadId: string; bytes: number } | null = null;
  private readonly syncWriteThreads = new Set<string>();

  constructor(
    private readonly write: RuntimeWriteFlush,
    bounds: Partial<RuntimeQueueBounds> = {},
    private readonly now: () => number = () => Date.now(),
    private readonly atomicBatchWriter?: RuntimeAtomicBatchWriter,
    private readonly onCapacityChange?: (change: RuntimeQueueCapacityChange) => void,
    private readonly relieveCapacity?: RuntimeCapacityRelief,
  ) {
    this.bounds = { ...DEFAULT_RUNTIME_QUEUE_BOUNDS, ...bounds };
  }

  getBounds(): RuntimeQueueBounds {
    return this.bounds;
  }

  /** Bumped whenever the queue is cleared/reset; stale fence tokens compare against it. */
  get generation(): number {
    return this.queueGeneration;
  }

  /** Current byte/count capacity for the caller's selected threads. No reservation is made. */
  capacitySnapshot(threadIds: readonly string[] = []): RuntimeQueueCapacitySnapshot {
    return runtimeQueueCapacitySnapshot({
      generation: this.queueGeneration,
      revision: this.capacityRevision,
      throughPersistSeq: this.nextPersistSeq - 1,
      pendingEvents: this.pendingEventsValue,
      pendingBytes: this.pendingBytes(),
      reservedEvents: this.reservations?.events ?? 0,
      reservedBytes: this.reservations?.bytes ?? 0,
      bounds: this.bounds,
      threadIds,
      readThread: (threadId) => {
        const reserved = this.reservations?.forThread(threadId);
        return {
          pendingEvents: this.pendingEvents(threadId),
          pendingBytes: this.pendingBytes(threadId),
          reservedEvents: reserved?.eventCount ?? 0,
          reservedBytes: reserved?.eventBytes ?? 0,
          pinnedThrough: this.pinnedThrough(threadId),
        };
      },
    });
  }

  /** Protect an exact future batch against every other queue admission. */
  reserveAdmission(threadId: string, cost: RuntimeAdmissionCost): RuntimeReservationResult {
    const result = (this.reservations ??= new RuntimeAdmissionReservations(this.bounds)).reserve({
      threadId,
      cost,
      generation: this.queueGeneration,
      pendingEvents: this.pendingEventsValue,
      pendingBytes: this.pendingBytes(),
      threadPendingEvents: this.pendingEvents(threadId),
      threadPendingBytes: this.pendingBytes(threadId),
    });
    if (result.kind === "granted") this.capacityChanged("reserved", threadId);
    return result;
  }

  /** Cancel unsent work, or release grants after their owner's transport stops. */
  releaseAdmissionReservation(id: string): boolean {
    const threadId = this.reservations?.release(id);
    if (threadId == null) return false;
    this.capacityChanged("reservation-released", threadId);
    return true;
  }

  /** Single-use exact-cost transfer from a grant into ordinary queued custody. */
  enqueueReserved(
    threadId: string,
    id: string,
    events: readonly RuntimeEvent[],
  ): RuntimeEnqueueResult | { kind: "invalid-reservation" } {
    return (
      this.prepareReservedAdmission(threadId, id, events)?.() ?? { kind: "invalid-reservation" }
    );
  }

  /**
   * Validate before controller durability/health gates, without consuming the
   * lease or serializing the payload twice. Invoke the returned transfer in
   * the same synchronous turn; events must remain immutable, as for enqueue.
   * The closure is temporary caller custody, never retained by the queue.
   */
  prepareReservedAdmission(
    threadId: string,
    id: string,
    events: readonly RuntimeEvent[],
  ): (() => RuntimeEnqueueResult | { kind: "invalid-reservation" }) | null {
    if (!this.reservations) return null;
    const bytes = events.map(estimateRuntimeEventBytes);
    const cost = {
      eventCount: events.length,
      eventBytes: bytes.reduce((total, size) => total + size, 0),
      maxEventBytes: bytes.reduce((max, size) => Math.max(max, size), 0),
    };
    if (!this.reservations.matches(id, this.queueGeneration, threadId, cost)) return null;
    return () => {
      if (!this.reservations?.consume(id, this.queueGeneration, threadId, cost))
        return { kind: "invalid-reservation" };
      // No observer runs between releasing the lease and taking batch custody.
      return this.enqueueWithEstimates(threadId, events, bytes);
    };
  }

  /**
   * Admit as much of `events` as the bounds allow, in order. The caller's array
   * is taken by reference and never mutated; the queue owns the admitted
   * events. Refused events are reported with the exact reason and scope, never
   * dropped silently by the queue itself: the caller decides the producer
   * signal and diagnostic.
   */
  enqueue(
    threadId: string,
    events: readonly RuntimeEvent[],
    /** S6: producer-side estimates, aligned with `events`, to skip re-serializing. */
    estimates?: readonly number[],
  ): RuntimeEnqueueResult {
    return this.enqueueWithEstimates(threadId, events, estimates);
  }

  private enqueueWithEstimates(
    threadId: string,
    events: readonly RuntimeEvent[],
    estimates?: readonly number[],
  ): RuntimeEnqueueResult {
    if (events.length === 0) {
      return {
        kind: "accepted",
        acceptedEvents: 0,
        acceptedBytes: 0,
        refusedEvents: 0,
        refusedBytes: 0,
        persistSeq: 0,
      };
    }
    let acceptedEvents = 0;
    let acceptedBytes = 0;
    let refusedEvents = 0;
    let refusedBytes = 0;
    let refusalReason: RuntimeAdmissionRefusalReason | undefined;
    let refusalScope: RuntimeRefusalScope | undefined;
    let lastSeq = 0;

    for (let index = 0; index < events.length;) {
      const event = events[index]!;
      const bytes = estimates?.[index] ?? estimateRuntimeEventBytes(event);
      // Re-read after every relief: a committed flush shrinks (or removes) the
      // thread entry and the global totals.
      let entry = this.pending.get(threadId);
      const reservedThread = this.reservations?.forThread(threadId);
      const threadEvents = entry?.events.length ?? 0;
      const threadBytes = this.pendingBytes(threadId);
      const globalBytesLeft =
        this.bounds.maxPendingBytesGlobal - this.pendingBytes() - (this.reservations?.bytes ?? 0);
      const globalEventsLeft =
        this.bounds.maxPendingEventsGlobal -
        this.pendingEventsValue -
        (this.reservations?.events ?? 0);

      // The explicit hard bound comes first: it is a property of the event
      // itself and names the reason precisely.
      const oversizeEvent = bytes > this.bounds.maxSingleEventBytes;
      // One lone event may use the separately reserved oversize slot. It is
      // admitted only into an empty thread, is never combined with other
      // events, and is accounted apart from normal per-thread capacity.
      const usesOversizeSlot =
        !oversizeEvent &&
        threadEvents === 0 &&
        threadBytes === 0 &&
        (reservedThread?.eventCount ?? 0) === 0 &&
        bytes > this.bounds.maxPendingBytesPerThread;
      const fitsThreadBytes =
        usesOversizeSlot ||
        threadBytes + (reservedThread?.eventBytes ?? 0) + bytes <=
          this.bounds.maxPendingBytesPerThread;
      const fitsThreadCount =
        threadEvents + (reservedThread?.eventCount ?? 0) + 1 <=
        this.bounds.maxPendingEventsPerThread;
      const fitsGlobal = bytes <= globalBytesLeft && 1 <= globalEventsLeft;
      const fitsThread = fitsThreadCount && fitsThreadBytes;

      if (!oversizeEvent && (!fitsThread || !fitsGlobal)) {
        const scope = fitsGlobal ? "thread" : "global";
        // Count pressure retains the ordinary synchronous relief behavior.
        const deficit =
          !fitsThreadCount || globalEventsLeft < 1
            ? 0
            : scope === "thread"
              ? Math.max(
                  0,
                  threadBytes +
                    (reservedThread?.eventBytes ?? 0) +
                    bytes -
                    this.bounds.maxPendingBytesPerThread,
                )
              : Math.max(0, bytes - globalBytesLeft);
        if (this.relieveCapacity?.(threadId, scope, deficit)) continue;
      }

      if (oversizeEvent || !fitsThread || !fitsGlobal) {
        if (oversizeEvent) {
          refusalReason = "oversize";
          refusalScope = "thread";
        } else if (!fitsThreadCount) {
          refusalReason = "thread-events";
          refusalScope = "thread";
        } else if (!fitsThreadBytes) {
          refusalReason = "thread-bytes";
          refusalScope = "thread";
        } else if (bytes > globalBytesLeft) {
          refusalReason = "global-bytes";
          refusalScope = "global";
        } else {
          refusalReason = "global-events";
          refusalScope = "global";
        }
        refusedEvents = events.length - index;
        refusedBytes = bytes;
        for (let rest = index + 1; rest < events.length; rest += 1) {
          refusedBytes += estimates?.[rest] ?? estimateRuntimeEventBytes(events[rest]!);
        }
        break;
      }

      const persistSeq = this.nextPersistSeq++;
      const now = this.now();
      if (!entry) {
        entry = {
          events: [],
          estimatedBytes: 0,
          firstEnqueuedAt: now,
          lastEnqueuedAt: now,
          firstPersistSeq: persistSeq,
          lastPersistSeq: persistSeq,
          forceFlush: false,
          spilledCount: 0,
          spillCursor: 0,
        };
        this.pending.set(threadId, entry);
      }
      entry.events.push({ event, persistSeq, bytes, residentBytes: bytes, enqueuedAt: now });
      entry.estimatedBytes += bytes;
      this.pendingEventsValue += 1;
      this.pendingBytesValue += bytes;
      entry.lastEnqueuedAt = now;
      entry.lastPersistSeq = persistSeq;
      if (usesOversizeSlot) {
        entry.forceFlush = true;
        this.oversizeEvents += 1;
        this.oversizeBytes += bytes;
      }
      acceptedEvents += 1;
      acceptedBytes += bytes;
      lastSeq = persistSeq;
      index += 1;
    }

    this.admittedEvents += acceptedEvents;
    this.admittedBytes += acceptedBytes;
    this.refusedEvents += refusedEvents;
    this.refusedBytes += refusedBytes;
    if (acceptedEvents > 0) this.capacityChanged("admitted", threadId);

    if (acceptedEvents === 0) {
      return {
        kind: "refused",
        acceptedEvents: 0,
        acceptedBytes: 0,
        refusedEvents,
        refusedBytes,
        persistSeq: 0,
        reason: refusalReason ?? "thread-events",
        scope: refusalScope ?? "thread",
      };
    }

    return {
      kind: "accepted",
      acceptedEvents,
      acceptedBytes,
      refusedEvents,
      refusedBytes,
      persistSeq: lastSeq,
      ...(refusedEvents > 0 && refusalReason !== undefined
        ? {
            reason: refusalReason,
            ...(refusalScope !== undefined ? { scope: refusalScope } : {}),
          }
        : {}),
    };
  }

  /**
   * Pin a thread's prefix at its current intake watermark. Flushes stop at the
   * pin until released, so the committed prefix is exactly what a fence
   * captured. Returns the pinned watermark (0 when the thread has nothing).
   */
  pinThread(threadId: string): number {
    const through = this.lastPersistSeqForThread(threadId);
    this.setPin(threadId, through);
    return through;
  }

  /** Set/replace the pin explicitly (fence queue head changes, lock cleanup). */
  setPin(threadId: string, through: number | null): void {
    if (this.pinnedThrough(threadId) === through) return;
    const rebase = this.rebases.get(threadId);
    if (rebase) rebase.pin = through;
    else if (through === null) this.pins.delete(threadId);
    else this.pins.set(threadId, through);
    this.capacityChanged("pin", threadId);
  }

  releasePin(threadId: string): void {
    this.setPin(threadId, null);
  }

  isPinned(threadId: string): boolean {
    return this.pins.has(threadId);
  }

  pinnedThrough(threadId: string): number | null {
    const rebase = this.rebases.get(threadId);
    return rebase ? rebase.pin : (this.pins.get(threadId) ?? null);
  }

  /** Highest intake sequence allocated for the thread, 0 when nothing exists. */
  lastPersistSeqForThread(threadId: string): number {
    return this.pending.get(threadId)?.lastPersistSeq ?? this.committedByThread.get(threadId) ?? 0;
  }

  /**
   * Drain one thread up to its pin (or completely when unpinned). On failure
   * the entry is retained untouched.
   */
  flushThread(threadId: string): RuntimeFlushOutcome {
    const through = this.pins.get(threadId) ?? Number.MAX_SAFE_INTEGER;
    if (!this.pending.get(threadId)?.spilledCount) {
      return this.flushThreadThrough(threadId, through, {
        maxEvents: Number.MAX_SAFE_INTEGER,
        maxBytes: Number.MAX_SAFE_INTEGER,
      });
    }
    let totalEvents = 0;
    let totalBytes = 0;
    for (;;) {
      const outcome = this.flushThreadThrough(threadId, through);
      totalEvents += outcome.committedEvents;
      totalBytes += outcome.committedBytes;
      if (outcome.kind !== "committed" || !outcome.remainingWithinThrough) {
        return {
          ...outcome,
          kind: outcome.kind === "empty" && totalEvents > 0 ? "committed" : outcome.kind,
          committedEvents: totalEvents,
          committedBytes: totalBytes,
        };
      }
    }
  }

  /**
   * Commit one chunk of the thread's prefix at or below `throughSeq`. The write
   * is synchronous, so a committed result means the chunk is in SQLite; the
   * remaining prefix stays pending for the next chunk/cycle. Order and final
   * state are preserved because coalescing only merges consecutive deltas.
   */
  flushThreadThrough(
    threadId: string,
    throughSeq: number,
    chunk: RuntimeFlushChunkBounds = DEFAULT_RUNTIME_FLUSH_CHUNK,
    busyTimeoutMs?: number,
  ): RuntimeFlushOutcome {
    if (this.asyncInFlightByThread.has(threadId) || this.syncWriteThreads.has(threadId)) {
      return {
        kind: "failed",
        persistSeq: this.committedThrough(threadId),
        committedEvents: 0,
        committedBytes: 0,
        remainingWithinThrough: true,
        error: Object.assign(
          new Error(`Async runtime worker write is in flight for thread ${threadId}.`),
          { code: "SQLITE_BUSY" },
        ),
      };
    }
    const through = Math.min(throughSeq, this.pins.get(threadId) ?? Number.MAX_SAFE_INTEGER);
    let plan: RuntimeFlushPlan | null;
    try {
      plan = this.withPlanning(() =>
        planRuntimeFlush(
          threadId,
          this.pending.get(threadId),
          through,
          chunk,
          this.materialize,
          this.prepareHydration,
        ),
      );
      if (plan) this.writeSync(threadId, plan.events, busyTimeoutMs);
    } catch (error) {
      return {
        kind: "failed",
        persistSeq: this.committedThrough(threadId),
        committedEvents: 0,
        committedBytes: 0,
        remainingWithinThrough: true,
        error,
      };
    }
    if (!plan) {
      const fallback = this.flushParkedHead(threadId, through, busyTimeoutMs);
      if (fallback) return fallback;
    }
    if (!plan && this.pending.get(threadId)?.events.some((item) => item.persistSeq <= through)) {
      return {
        kind: "failed",
        persistSeq: this.committedThrough(threadId),
        committedEvents: 0,
        committedBytes: 0,
        remainingWithinThrough: true,
        error: Object.assign(new Error("Insufficient capacity to hydrate runtime text."), {
          code: "SQLITE_BUSY",
        }),
      };
    }
    if (!plan) {
      return {
        kind: "empty",
        persistSeq: this.committedThrough(threadId),
        committedEvents: 0,
        committedBytes: 0,
        remainingWithinThrough: false,
      };
    }
    this.acknowledgeFlush(plan);
    return {
      kind: "committed",
      persistSeq: plan.lastSeq,
      committedEvents: plan.eventCount,
      committedBytes: plan.inputBytes,
      remainingWithinThrough:
        plan.entry.events.length > 0 && plan.entry.events[0]!.persistSeq <= through,
    };
  }

  /** Oldest-first bounded prefixes; the optional atomic writer commits a group. */
  flushBudgeted(options: RuntimeBudgetedFlushOptions): RuntimeBudgetedFlushResult {
    const pendingView =
      this.asyncInFlightByThread.size || this.syncWriteThreads.size
        ? new Map(
            [...this.pending.entries()].filter(
              ([id]) => !this.asyncInFlightByThread.has(id) && !this.syncWriteThreads.has(id),
            ),
          )
        : this.pending;
    const result = this.withPlanning(() =>
      flushRuntimeQueueBudgeted(
        {
          pending: pendingView,
          pins: this.pins,
          write: this.writeSync,
          atomicBatchWriter: this.atomicBatchWriter ? this.atomicWriteSync : undefined,
          recovery: this.flushRecovery,
          acknowledge: (plan) => this.acknowledgeFlush(plan),
          materialize: this.materialize,
          prepare: this.prepareHydration,
        },
        options,
      ),
    );
    return this.finishBudgetedWithParkedHead(result, options);
  }

  hasAsyncWriteInFlight(threadId?: string): boolean {
    if (threadId !== undefined) return this.asyncInFlightByThread.has(threadId);
    return this.asyncInFlightByThread.size > 0;
  }

  async waitForAsyncWriteInFlight(threadId?: string): Promise<void> {
    for (;;) {
      const promises =
        threadId !== undefined
          ? [this.asyncInFlightByThread.get(threadId)].filter((p): p is Promise<void> => Boolean(p))
          : [...this.asyncInFlightByThread.values()];
      if (promises.length === 0) return;
      await Promise.all(promises);
    }
  }

  private reserveThreadInFlight(
    threadId: string,
    promise: Promise<void>,
    lastSeq: number,
  ): () => void {
    this.asyncInFlightByThread.set(threadId, promise);
    this.inFlightThrough.set(threadId, lastSeq);
    return () => {
      if (this.asyncInFlightByThread.get(threadId) === promise) {
        this.asyncInFlightByThread.delete(threadId);
        this.inFlightThrough.delete(threadId);
      }
    };
  }

  /**
   * Off-thread worker-backed budgeted flush, plus a per-thread chunk helper
   * used by async fences and mutations while the worker writer is active.
   */
  async flushBudgetedAsync(
    options: RuntimeBudgetedFlushOptions & { readonly excludeThreadIds?: ReadonlySet<string> },
    writers: {
      readonly writeAsync: RuntimeAsyncWriteFlush;
      readonly atomicBatchWriterAsync: RuntimeAsyncAtomicBatchWriter;
    },
  ): Promise<RuntimeBudgetedFlushResult> {
    const generation = this.queueGeneration;
    const filteredPending =
      options.excludeThreadIds ||
      this.asyncInFlightByThread.size > 0 ||
      this.syncWriteThreads.size > 0
        ? new Map(
            [...this.pending.entries()].filter(
              ([id]) =>
                !this.asyncInFlightByThread.has(id) &&
                !this.syncWriteThreads.has(id) &&
                !(options.excludeThreadIds?.has(id) ?? false),
            ),
          )
        : this.pending;
    const result = await this.withPlanning(() =>
      flushRuntimeQueueBudgetedAsync(
        {
          pending: filteredPending,
          pins: this.pins,
          writeAsync: writers.writeAsync,
          atomicBatchWriterAsync: writers.atomicBatchWriterAsync,
          recovery: this.flushRecovery,
          isGenerationCurrent: () => generation === this.queueGeneration,
          isThreadInFlight: (threadId) => this.asyncInFlightByThread.has(threadId),
          reserveThreadInFlight: (threadId, promise, lastSeq) =>
            this.reserveThreadInFlight(threadId, promise, lastSeq),
          isEntryCurrent: (threadId, entry) =>
            generation === this.queueGeneration && this.pending.get(threadId) === entry,
          isPlanCurrent: (plan) =>
            generation === this.queueGeneration &&
            this.pending.get(plan.threadId) === plan.entry &&
            plan.entry.events.length >= plan.eventCount &&
            plan.entry.events[plan.eventCount - 1]?.persistSeq === plan.lastSeq,
          acknowledge: (plan) => this.acknowledgeFlush(plan),
          materialize: this.materialize,
          prepare: this.prepareHydration,
          withPlanning: (fn) => this.withPlanning(fn),
        },
        options,
      ),
    );
    if (generation !== this.queueGeneration) return result;
    return this.finishBudgetedWithParkedHead(result, options, options.excludeThreadIds);
  }

  async flushThreadThroughAsync(
    threadId: string,
    throughSeq: number,
    writeAsync: RuntimeAsyncWriteFlush,
    chunk: RuntimeFlushChunkBounds = DEFAULT_RUNTIME_FLUSH_CHUNK,
  ): Promise<RuntimeFlushOutcome> {
    while (this.hasAsyncWriteInFlight(threadId)) {
      await this.waitForAsyncWriteInFlight(threadId);
    }
    if (this.syncWriteThreads.has(threadId)) {
      return {
        kind: "failed",
        persistSeq: this.committedThrough(threadId),
        committedEvents: 0,
        committedBytes: 0,
        remainingWithinThrough: true,
        error: Object.assign(new Error("Runtime write is in flight."), { code: "SQLITE_BUSY" }),
      };
    }
    const generation = this.queueGeneration;
    const through = Math.min(throughSeq, this.pins.get(threadId) ?? Number.MAX_SAFE_INTEGER);
    const settled = Promise.withResolvers<void>();
    let release: (() => void) | null = null;
    let plan: RuntimeFlushPlan | null;
    try {
      plan = this.withPlanning(() =>
        planRuntimeFlush(
          threadId,
          this.pending.get(threadId),
          through,
          chunk,
          this.materialize,
          this.prepareHydration,
        ),
      );
      if (plan) {
        release = this.reserveThreadInFlight(threadId, settled.promise, plan.lastSeq);
        await writeAsync(threadId, plan.events);
      }
    } catch (error) {
      release?.();
      settled.resolve();
      return {
        kind: "failed",
        persistSeq: this.committedThrough(threadId),
        committedEvents: 0,
        committedBytes: 0,
        remainingWithinThrough: true,
        error,
      };
    }
    release?.();
    settled.resolve();
    if (!plan && generation === this.queueGeneration) {
      const fallback = this.flushParkedHead(threadId, through);
      if (fallback) return fallback;
    }
    if (!plan && this.pending.get(threadId)?.events.some((item) => item.persistSeq <= through)) {
      return {
        kind: "failed",
        persistSeq: this.committedThrough(threadId),
        committedEvents: 0,
        committedBytes: 0,
        remainingWithinThrough: true,
        error: Object.assign(new Error("Insufficient capacity to hydrate runtime text."), {
          code: "SQLITE_BUSY",
        }),
      };
    }
    if (!plan) {
      return {
        kind: "empty",
        persistSeq: this.committedThrough(threadId),
        committedEvents: 0,
        committedBytes: 0,
        remainingWithinThrough: false,
      };
    }
    if (
      generation === this.queueGeneration &&
      this.pending.get(threadId) === plan.entry &&
      plan.entry.events.length >= plan.eventCount &&
      plan.entry.events[plan.eventCount - 1]?.persistSeq === plan.lastSeq
    ) {
      this.acknowledgeFlush(plan);
    }
    return {
      kind: "committed",
      persistSeq: plan.lastSeq,
      committedEvents: plan.eventCount,
      committedBytes: plan.inputBytes,
      remainingWithinThrough: (() => {
        const next = this.pending.get(threadId)?.events[0];
        return next !== undefined && next.persistSeq <= through;
      })(),
    };
  }

  /** Track synchronous writers too, including reentrant callbacks. */
  private readonly writeSync: RuntimeWriteFlush = (threadId, events, busyTimeoutMs) => {
    this.syncWriteThreads.add(threadId);
    try {
      this.write(threadId, events, busyTimeoutMs);
    } finally {
      this.syncWriteThreads.delete(threadId);
    }
  };

  private readonly atomicWriteSync: RuntimeAtomicBatchWriter = (batches) => {
    for (const batch of batches) this.syncWriteThreads.add(batch.threadId);
    try {
      return this.atomicBatchWriter!(batches);
    } finally {
      for (const batch of batches) this.syncWriteThreads.delete(batch.threadId);
    }
  };

  /** A last-resort write uses a separate, exclusive one-event working slot. */
  private flushParkedHead(
    threadId: string,
    through: number,
    busyTimeoutMs?: number,
  ): RuntimeFlushOutcome | null {
    const entry = this.pending.get(threadId);
    const item = entry?.events[0];
    if (
      !entry ||
      !item ||
      item.persistSeq > through ||
      !item.spilled ||
      item.residentBytes >= item.bytes ||
      item.event.type !== "content.delta" ||
      !this.spill ||
      item.bytes > this.bounds.maxSingleEventBytes ||
      this.workingSlot ||
      this.asyncInFlightByThread.size > 0 ||
      this.syncWriteThreads.size > 0 ||
      this.retainedPlanBytesValue > 0 ||
      this.planningPrefixes.size > 0
    )
      return null;
    const extra = item.bytes - item.residentBytes;
    const globalDeficit =
      this.pendingBytes() + (this.reservations?.bytes ?? 0) + extra >
      this.bounds.maxPendingBytesGlobal;
    const threadDeficit =
      !entry.forceFlush &&
      this.pendingBytes(threadId) +
        (this.reservations?.forThread(threadId).eventBytes ?? 0) +
        extra >
        this.bounds.maxPendingBytesPerThread;
    if (!globalDeficit && !threadDeficit) return null;
    // A grant can still arrive and free this domain; never borrow its space.
    if (
      (globalDeficit && (this.reservations?.bytes ?? 0) > 0) ||
      (threadDeficit && (this.reservations?.forThread(threadId).eventBytes ?? 0) > 0)
    )
      return null;
    const generation = this.queueGeneration;
    this.workingSlot = { threadId, bytes: item.bytes };
    try {
      const event = { ...item.event, delta: this.readSpilledText(item.persistSeq) };
      const plan: RuntimeFlushPlan = {
        threadId,
        entry,
        events: [event],
        eventCount: 1,
        inputBytes: item.bytes,
        outputBytes: item.bytes,
        lastSeq: item.persistSeq,
        oversizeBytes: 0,
      };
      this.writeSync(threadId, plan.events, busyTimeoutMs);
      if (
        generation === this.queueGeneration &&
        this.pending.get(threadId) === entry &&
        entry.events[0] === item
      )
        this.acknowledgeFlush(plan);
      const next = this.pending.get(threadId)?.events[0];
      return {
        kind: "committed",
        persistSeq: item.persistSeq,
        committedEvents: 1,
        committedBytes: item.bytes,
        remainingWithinThrough: next !== undefined && next.persistSeq <= through,
      };
    } catch (error) {
      return {
        kind: "failed",
        persistSeq: this.committedThrough(threadId),
        committedEvents: 0,
        committedBytes: 0,
        remainingWithinThrough: true,
        error,
      };
    } finally {
      this.workingSlot = null;
    }
  }

  private finishBudgetedWithParkedHead(
    result: RuntimeBudgetedFlushResult,
    options: RuntimeBudgetedFlushOptions,
    excluded?: ReadonlySet<string>,
  ): RuntimeBudgetedFlushResult {
    if (
      result.committedEvents ||
      (result.failure && !(result.failure.error instanceof RuntimeScratchReadError)) ||
      options.maxThreads <= 0 ||
      options.maxBytes <= 0 ||
      result.elapsedMs >= options.maxMs
    )
      return result;
    const order = [...this.pending].sort((a, b) => a[1].firstEnqueuedAt - b[1].firstEnqueuedAt);
    for (const [threadId] of order) {
      if (excluded?.has(threadId)) continue;
      const outcome = this.flushParkedHead(
        threadId,
        this.pins.get(threadId) ?? Number.MAX_SAFE_INTEGER,
      );
      if (!outcome) continue;
      if (outcome.kind === "failed") {
        if (!(outcome.error instanceof RuntimeScratchReadError)) {
          result.failure = { threadId, error: outcome.error };
          break;
        }
        result.failure ??= { threadId, error: outcome.error };
        continue;
      } else {
        result.flushedThreads += 1;
        result.committedEvents += outcome.committedEvents;
        result.committedBytes += outcome.committedBytes;
      }
      break;
    }
    result.remainingThreads = this.pending.size;
    return result;
  }

  /** Retire a committed or explicitly superseded prefix without materializing spilled text. */
  private retirePrefix(
    plan: Pick<RuntimeFlushPlan, "entry" | "threadId" | "eventCount" | "oversizeBytes">,
  ): void {
    const items = plan.entry.events.slice(0, plan.eventCount);
    const residentBytes = items.reduce((sum, item) => sum + item.residentBytes, 0);
    for (const item of items) {
      if (item.spilled) {
        this.releaseSpilled(item);
        plan.entry.spilledCount -= 1;
      }
    }
    acknowledgeRuntimeFlush(this.pending, plan);
    this.pendingEventsValue -= plan.eventCount;
    this.pendingBytesValue -= residentBytes;
    if (plan.oversizeBytes > 0) {
      this.oversizeEvents -= 1;
      this.oversizeBytes -= plan.oversizeBytes;
    }
  }

  /** The sole flush acknowledgement path, invoked only after actual COMMIT. */
  private acknowledgeFlush(plan: RuntimeFlushPlan): void {
    this.retirePrefix(plan);
    this.coalescedInputBytes += plan.inputBytes;
    this.coalescedOutputBytes += plan.outputBytes;
    this.committedThroughPersistSeq = Math.max(this.committedThroughPersistSeq, plan.lastSeq);
    this.committedByThread.set(
      plan.threadId,
      Math.max(this.committedByThread.get(plan.threadId) ?? 0, plan.lastSeq),
    );
    this.capacityChanged("committed", plan.threadId);
  }

  /** Threads with buffered writes, oldest pending first. */
  pendingThreadIds(): string[] {
    return [...this.pending.entries()]
      .sort((a, b) => a[1].firstEnqueuedAt - b[1].firstEnqueuedAt)
      .map(([threadId]) => threadId);
  }

  /** Whether queued lifecycle writes can change this item's stored payload or existence. */
  hasPendingItemWrite(threadId: string, itemId: string): boolean {
    return (
      this.pending.get(threadId)?.events.some(({ event }) => {
        const payloadItemId = payloadItemIdForRuntimeEvent(event);
        return payloadItemId === "all" || payloadItemId === itemId;
      }) ?? false
    );
  }

  /** Detached tool starts and updates for retired-generation recovery. */
  pendingItemPayloadEvents(): Array<
    Extract<RuntimeEvent, { type: "item.started" | "item.updated" }>
  > {
    const pending: Array<Extract<RuntimeEvent, { type: "item.started" | "item.updated" }>> = [];
    for (const entry of this.pending.values()) {
      for (const { event } of entry.events) {
        if (event.type === "item.started" && event.itemType === "tool_call") {
          pending.push({
            type: event.type,
            threadId: event.threadId,
            itemId: event.itemId,
            itemType: event.itemType,
            payload: recoveryPayload(event.payload),
          });
        } else if (event.type === "item.updated") {
          const payload = recoveryPayload(event.payload);
          if (Object.keys(payload).length)
            pending.push({
              type: event.type,
              threadId: event.threadId,
              itemId: event.itemId,
              payload,
            });
        }
      }
    }
    return pending;
  }

  /** Threads with an oversized single event that must drain promptly. */
  forceFlushThreadIds(): string[] {
    const ids: string[] = [];
    for (const [threadId, entry] of this.pending) {
      if (entry.forceFlush) ids.push(threadId);
    }
    return ids;
  }

  isRebasing(threadId: string): boolean {
    return this.rebases.has(threadId);
  }

  /**
   * Stop background flushes while native storage changes the transcript. New
   * events can still be admitted and must survive either transaction outcome.
   * The mutation gate serializes rebases. The caller first joins posted writes.
   */
  beginRebase(threadId: string): (applied: boolean) => number {
    if (this.rebases.has(threadId) || this.hasAsyncWriteInFlight(threadId))
      throw new Error("A runtime write is still in flight.");
    const entry = this.pending.get(threadId);
    const eventCount = entry?.events.length ?? 0;
    const oversizeBytes = entry?.forceFlush ? entry.estimatedBytes : 0;
    const discardLeases = this.reservations?.captureThreadLeases(threadId);
    const hold = { pin: this.pinnedThrough(threadId) };
    this.rebases.set(threadId, hold);
    this.pins.set(threadId, 0);
    return (applied) => {
      if (this.rebases.get(threadId) !== hold)
        throw new Error("Runtime queue changed during rebase.");
      this.rebases.delete(threadId);
      if (hold.pin === null) this.pins.delete(threadId);
      else this.pins.set(threadId, hold.pin);
      if (applied) {
        if (entry && this.pending.get(threadId) === entry)
          this.retirePrefix({ threadId, entry, eventCount, oversizeBytes });
        this.committedByThread.delete(threadId);
        discardLeases?.();
      }
      this.capacityChanged(applied ? "discarded" : "pin", threadId);
      return applied ? eventCount : 0;
    };
  }

  /**
   * Drop a thread's buffered writes. Only for deletion or an authoritative
   * rebase (reset/replace) that explicitly supersedes the prefix, and only
   * from under the per-thread mutation gate. Returns the number of accepted
   * events discarded so the caller can report the explicit supersede.
   */
  discard(threadId: string): number {
    const entry = this.pending.get(threadId);
    const discarded = entry?.events.length ?? 0;
    if (entry) this.retainDiscardedPlan(threadId, entry);
    const hadReservations = this.reservations?.discardThread(threadId) ?? false;
    const changed =
      entry !== undefined ||
      this.committedByThread.has(threadId) ||
      this.pins.has(threadId) ||
      hadReservations;
    this.pendingEventsValue -= discarded;
    this.pendingBytesValue -= entry?.estimatedBytes ?? 0;
    if (entry?.forceFlush) {
      this.oversizeEvents = Math.max(0, this.oversizeEvents - 1);
      this.oversizeBytes -= entry.estimatedBytes;
      if (this.oversizeBytes < 0) this.oversizeBytes = 0;
    }
    for (const item of entry?.events ?? []) this.releaseSpilled(item);
    this.pending.delete(threadId);
    this.committedByThread.delete(threadId);
    this.pins.delete(threadId);
    if (changed) this.capacityChanged("discarded", threadId);
    return discarded;
  }

  /** Highest persistSeq committed for a thread, or 0 when nothing has committed. */
  committedThrough(threadId: string): number {
    return this.committedByThread.get(threadId) ?? 0;
  }

  hasPending(threadId?: string): boolean {
    return threadId === undefined ? this.pending.size > 0 : this.pending.has(threadId);
  }

  pendingEvents(threadId?: string): number {
    if (threadId !== undefined) return this.pending.get(threadId)?.events.length ?? 0;
    return this.pendingEventsValue;
  }

  pendingBytes(threadId?: string): number {
    if (threadId !== undefined)
      return (
        (this.pending.get(threadId)?.estimatedBytes ?? 0) +
        (this.retainedPlanBytesByThread.get(threadId) ?? 0)
      );
    return this.pendingBytesValue + this.retainedPlanBytesValue;
  }

  private retainDiscardedPlan(threadId: string, entry: PendingRuntimeThread): void {
    const through = this.inFlightThrough.get(threadId);
    const settled = this.asyncInFlightByThread.get(threadId);
    if (through === undefined || !settled) return;
    const bytes = entry.events.reduce(
      (sum, item) => sum + (item.persistSeq <= through ? item.residentBytes : 0),
      0,
    );
    if (bytes === 0) return;
    this.retainedPlanBytesValue += bytes;
    this.retainedPlanBytesByThread.set(
      threadId,
      (this.retainedPlanBytesByThread.get(threadId) ?? 0) + bytes,
    );
    void settled.then(() => {
      this.retainedPlanBytesValue -= bytes;
      const remaining = (this.retainedPlanBytesByThread.get(threadId) ?? 0) - bytes;
      if (remaining === 0) this.retainedPlanBytesByThread.delete(threadId);
      else this.retainedPlanBytesByThread.set(threadId, remaining);
      this.capacityChanged("plan-released", threadId);
    });
  }

  /** Original logical bytes, for persistence outcomes and gap accounting. */
  pendingLogicalBytes(threadId?: string): number {
    const entries = threadId === undefined ? this.pending.values() : [this.pending.get(threadId)];
    let total = 0;
    for (const entry of entries) for (const item of entry?.events ?? []) total += item.bytes;
    return total;
  }

  /** Park only enough unposted stream text to satisfy byte pressure. */
  spillQueuedText(
    threadId?: string,
    byteDeficit = Number.MAX_SAFE_INTEGER,
    protectedPrefix?: { threadId: string; through: number },
  ): boolean {
    if ((!protectedPrefix && this.asyncInFlightByThread.size === 0) || byteDeficit <= 0)
      return false;
    let freed = 0;
    const entries =
      threadId === undefined
        ? this.pending.entries()
        : [[threadId, this.pending.get(threadId)] as const];
    try {
      for (const [id, entry] of entries) {
        if (!entry || entry.forceFlush) continue;
        const through = Math.max(
          this.inFlightThrough.get(id) ?? 0,
          this.planningPrefixes.get(id) ?? 0,
          protectedPrefix?.threadId === id ? protectedPrefix.through : 0,
        );
        let cursor = entry.spillCursor;
        let firstProtected: number | undefined;
        while (cursor < entry.events.length && freed < byteDeficit) {
          const item = entry.events[cursor]!;
          if (
            item.persistSeq <= through ||
            item.event.type !== "content.delta" ||
            item.event.delta.length === 0
          ) {
            if (item.persistSeq <= through) firstProtected ??= cursor;
            cursor += 1;
            continue;
          }
          const reduced = { ...item.event, delta: "" };
          const deltaBytes = Buffer.byteLength(item.event.delta, "utf8");
          const residentBytes = Math.max(0, item.residentBytes - deltaBytes);
          if (residentBytes < item.residentBytes) {
            (this.spill ??= new RuntimeWriteQueueSpill()).put(item.persistSeq, item.event.delta);
            const saved = item.residentBytes - residentBytes;
            item.event = reduced;
            if (!item.spilled) entry.spilledCount += 1;
            item.spilled = true;
            item.residentBytes = residentBytes;
            entry.estimatedBytes -= saved;
            this.pendingBytesValue -= saved;
            freed += saved;
          }
          cursor += 1;
        }
        entry.spillCursor = firstProtected ?? cursor;
        if (freed >= byteDeficit) break;
      }
    } catch {
      // Scratch storage is optional. Retain any successfully parked entries and
      // retry admission/ordinary relief; main database failures keep their semantics.
      if (this.spill?.records === 0) {
        this.spill.close();
        this.spill = null;
      }
    }
    if (freed > 0) this.capacityChanged("spilled", threadId);
    return freed > 0;
  }

  private readonly prepareHydration = (
    threadId: string,
    entry: PendingRuntimeThread,
    count: number,
  ): boolean => {
    const selected = entry.events.slice(0, count);
    this.planningPrefixes.set(
      threadId,
      Math.max(this.planningPrefixes.get(threadId) ?? 0, selected[count - 1]!.persistSeq),
    );
    const extra = selected.reduce(
      (sum, item) => sum + (item.spilled ? item.bytes - item.residentBytes : 0),
      0,
    );
    if (extra <= 0) return true;
    const globalDeficit = () =>
      this.pendingBytes() +
      (this.reservations?.bytes ?? 0) +
      extra -
      this.bounds.maxPendingBytesGlobal;
    const threadDeficit = () =>
      this.pendingBytes(threadId) +
      (this.reservations?.forThread(threadId).eventBytes ?? 0) +
      extra -
      this.bounds.maxPendingBytesPerThread;
    const protectedPrefix = { threadId, through: selected[count - 1]!.persistSeq };
    if (threadDeficit() > 0 && !entry.forceFlush)
      this.spillQueuedText(threadId, threadDeficit(), protectedPrefix);
    if (globalDeficit() > 0) this.spillQueuedText(undefined, globalDeficit(), protectedPrefix);
    return globalDeficit() <= 0 && (entry.forceFlush || threadDeficit() <= 0);
  };

  /** Keep every selected prefix resident through synchronous batch planning, including callbacks. */
  private withPlanning<T>(fn: () => T): T {
    const previous = this.planningPrefixes;
    this.planningPrefixes = new Map(previous);
    try {
      return fn();
    } finally {
      this.planningPrefixes = previous;
    }
  }

  private readonly materialize = (
    item: PendingRuntimeEvent,
    entry: PendingRuntimeThread,
  ): RuntimeEvent => {
    if (!item.spilled) return item.event;
    if (item.event.type !== "content.delta" || !this.spill)
      throw new RuntimeScratchReadError(new Error("Invalid spilled runtime event."));
    if (item.residentBytes === item.bytes) return item.event;
    const event = { ...item.event, delta: this.readSpilledText(item.persistSeq) };
    const extra = item.bytes - item.residentBytes;
    item.event = event;
    item.residentBytes = item.bytes;
    entry.estimatedBytes += extra;
    this.pendingBytesValue += extra;
    entry.spillCursor = Math.min(entry.spillCursor, entry.events.indexOf(item));
    this.capacityChanged("hydrated");
    return event;
  };

  private readSpilledText(seq: number): string {
    try {
      if (!this.spill) throw new Error("Runtime scratch store is unavailable.");
      return this.spill.get(seq);
    } catch (error) {
      throw new RuntimeScratchReadError(error);
    }
  }

  private releaseSpilled(item: PendingRuntimeEvent): void {
    if (!item.spilled || !this.spill) return;
    this.spill.delete(item.persistSeq);
    if (this.spill.records === 0) {
      this.spill.close();
      this.spill = null;
    }
  }

  /** Events at or below the thread's pin that are still uncommitted. */
  pendingWithinPin(threadId: string): number {
    const entry = this.pending.get(threadId);
    const pin = this.pins.get(threadId);
    if (!entry || pin === undefined) return 0;
    let count = 0;
    for (const pendingEvent of entry.events) {
      if (pendingEvent.persistSeq > pin) break;
      count += 1;
    }
    return count;
  }

  oldestPendingAgeMs(now: number = this.now()): number | null {
    let oldest: number | null = null;
    for (const entry of this.pending.values()) {
      const age = now - entry.firstEnqueuedAt;
      if (oldest === null || age > oldest) oldest = age;
    }
    return oldest;
  }

  stats(): RuntimeQueueStats {
    return {
      pendingThreads: this.pending.size,
      pendingEvents: this.pendingEventsValue,
      pendingEstimatedBytes: this.pendingBytes(),
      oldestPendingAgeMs: this.pending.size === 0 ? null : this.oldestPendingAgeMs(),
      admittedEvents: this.admittedEvents,
      admittedBytes: this.admittedBytes,
      refusedEvents: this.refusedEvents,
      refusedBytes: this.refusedBytes,
      oversizeEvents: this.oversizeEvents,
      oversizeBytes: this.oversizeBytes,
      coalescedInputBytes: this.coalescedInputBytes,
      coalescedOutputBytes: this.coalescedOutputBytes,
      committedThroughPersistSeq: this.committedThroughPersistSeq,
    };
  }

  /** Test/close helper: forget all pending entries without writing them. */
  clear(): void {
    for (const [threadId, entry] of this.pending) this.retainDiscardedPlan(threadId, entry);
    this.pending.clear();
    this.committedByThread.clear();
    this.pins.clear();
    this.rebases.clear();
    this.asyncInFlightByThread.clear();
    this.inFlightThrough.clear();
    this.spill?.close();
    this.spill = null;
    this.oversizeEvents = 0;
    this.oversizeBytes = 0;
    this.pendingEventsValue = 0;
    this.pendingBytesValue = 0;
    this.reservations = null;
    this.queueGeneration += 1;
    this.flushRecovery = { retryIndividually: false };
    this.capacityChanged("reset");
  }

  private capacityChanged(kind: RuntimeQueueCapacityChange["kind"], threadId?: string): void {
    this.capacityRevision += 1;
    if (!this.onCapacityChange) return;
    // Observers run after custody/accounting changes. A diagnostic or transport
    // listener must never turn a successful COMMIT into a retry of its prefix.
    try {
      this.onCapacityChange({
        generation: this.queueGeneration,
        revision: this.capacityRevision,
        throughPersistSeq: this.nextPersistSeq - 1,
        kind,
        ...(threadId !== undefined ? { threadId } : {}),
      });
    } catch (error) {
      console.error("[db] runtime queue capacity listener failed:", error);
    }
  }
}
