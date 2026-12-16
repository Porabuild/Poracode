import { countsRuntimeUsage, rememberUsageTimes } from "./runtimeUsageClock";
import type { RuntimeEvent } from "@/shared/contracts";
import { appendCoalescedRuntimeEvent } from "@/shared/coalesce";
import { estimateRuntimeEventBytes } from "@/shared/runtimeEventSize";
import { RuntimeScratchReadError } from "./runtimeWriteQueueSpill";

export interface RuntimeFlushOutcome {
  kind: "committed" | "failed" | "empty";
  persistSeq: number;
  committedEvents: number;
  committedBytes: number;
  remainingWithinThrough: boolean;
  error?: unknown;
}

export interface RuntimeBudgetedFlushResult {
  flushedThreads: number;
  committedEvents: number;
  committedBytes: number;
  /** First failed write; for an unisolated batch failure, its oldest affected thread. */
  failure: { threadId: string; error: unknown } | null;
  remainingThreads: number;
  elapsedMs: number;
}

export interface RuntimeFlushChunkBounds {
  maxEvents: number;
  maxBytes: number;
}

export const DEFAULT_RUNTIME_FLUSH_CHUNK: RuntimeFlushChunkBounds = {
  maxEvents: 500,
  maxBytes: 128 * 1024,
};

export interface RuntimeBudgetedFlushOptions {
  maxThreads: number;
  maxBytes: number;
  /** Admission deadline, not an interrupt: one selected SQL transaction can exceed it. */
  maxMs: number;
  chunk?: RuntimeFlushChunkBounds;
  now?: () => number;
}

export type RuntimeWriteFlush = (
  threadId: string,
  events: readonly RuntimeEvent[],
  busyTimeoutMs?: number,
) => void;

export interface RuntimeWriteBatch {
  readonly threadId: string;
  readonly events: readonly RuntimeEvent[];
}

/**
 * Optional storage capability, independent of provider and durable row format.
 * Synchronous and storage-only: no awaits, queue mutations, reads through a
 * fence, notifications or other caller callbacks inside the transaction.
 * `committed` means the OUTERMOST commit completed. `rolled-back` proves no
 * selected event or usage entry committed and no transaction remains active;
 * only that result permits ordered single-thread fallback. A throw MUST mean
 * no commit occurred (even cleanup errors after commit must return committed),
 * but supplies no rollback proof: every prefix stays pending and subsequent
 * atomic attempts must still establish a clean top-level transaction boundary.
 */
export type RuntimeAtomicBatchWriter = (
  batches: readonly RuntimeWriteBatch[],
) => { kind: "committed" } | { kind: "rolled-back"; error: unknown };

export interface PendingRuntimeEvent {
  event: RuntimeEvent;
  persistSeq: number;
  bytes: number;
  residentBytes: number;
  spilled?: boolean;
  enqueuedAt: number;
}

export interface PendingRuntimeThread {
  events: PendingRuntimeEvent[];
  estimatedBytes: number;
  firstEnqueuedAt: number;
  lastEnqueuedAt: number;
  firstPersistSeq: number;
  lastPersistSeq: number;
  forceFlush: boolean;
  spilledCount: number;
  spillCursor: number;
}

/** Everything that could throw (coalescing/estimation) is prepared before SQL. */
export interface RuntimeFlushPlan extends RuntimeWriteBatch {
  readonly entry: PendingRuntimeThread;
  readonly eventCount: number;
  readonly inputBytes: number;
  readonly outputBytes: number;
  readonly lastSeq: number;
  readonly oversizeBytes: number;
}

export function planRuntimeFlush(
  threadId: string,
  entry: PendingRuntimeThread | undefined,
  throughSeq: number,
  chunk: RuntimeFlushChunkBounds,
  materialize: (item: PendingRuntimeEvent, entry: PendingRuntimeThread) => RuntimeEvent = (item) =>
    item.event,
  prepare: (threadId: string, entry: PendingRuntimeThread, count: number) => boolean = () => true,
): RuntimeFlushPlan | null {
  if (!entry) return null;
  let eventCount = 0;
  let inputBytes = 0;
  const limits =
    entry.spilledCount > 0
      ? {
          maxEvents: Math.min(chunk.maxEvents, DEFAULT_RUNTIME_FLUSH_CHUNK.maxEvents),
          maxBytes: Math.min(chunk.maxBytes, DEFAULT_RUNTIME_FLUSH_CHUNK.maxBytes),
        }
      : chunk;
  for (const pending of entry.events) {
    if (pending.persistSeq > throughSeq) break;
    // A single canonical event is indivisible, including the reserved oversize slot.
    if (
      eventCount > 0 &&
      (eventCount >= limits.maxEvents || inputBytes + pending.bytes > limits.maxBytes)
    )
      break;
    eventCount += 1;
    inputBytes += pending.bytes;
  }
  while (eventCount > 0 && !prepare(threadId, entry, eventCount)) {
    eventCount -= 1;
    inputBytes -= entry.events[eventCount]!.bytes;
  }
  if (eventCount === 0) return null;
  const events: RuntimeEvent[] = [];
  let times: (number | null)[] | undefined;
  for (let index = 0; index < eventCount; index++) {
    const item = entry.events[index]!;
    const event = materialize(item, entry);
    appendCoalescedRuntimeEvent(events, event);
    if (countsRuntimeUsage(event)) {
      times ??= [];
      times[events.length - 1] = item.enqueuedAt;
    }
  }
  const outputBytes =
    events.length === eventCount
      ? inputBytes
      : events.reduce((total, event) => total + estimateRuntimeEventBytes(event), 0);
  if (times) rememberUsageTimes(events, times);
  return {
    threadId,
    entry,
    events,
    eventCount,
    inputBytes,
    outputBytes,
    lastSeq: entry.events[eventCount - 1]!.persistSeq,
    oversizeBytes: entry.forceFlush && eventCount === 1 ? inputBytes : 0,
  };
}

/** Retire only the prefix committed or superseded by a successful transaction. */
export function acknowledgeRuntimeFlush(
  pending: Map<string, PendingRuntimeThread>,
  plan: Pick<RuntimeFlushPlan, "threadId" | "eventCount" | "entry">,
): void {
  const entry = plan.entry;
  entry.estimatedBytes -= entry.events
    .slice(0, plan.eventCount)
    .reduce((sum, item) => sum + item.residentBytes, 0);
  entry.events.splice(0, plan.eventCount);
  entry.spillCursor = Math.max(0, entry.spillCursor - plan.eventCount);
  if (entry.events.length === 0) pending.delete(plan.threadId);
  else {
    entry.firstPersistSeq = entry.events[0]!.persistSeq;
    entry.firstEnqueuedAt = entry.events[0]!.enqueuedAt;
    entry.forceFlush = false;
  }
}

export interface RuntimeFlushRecovery {
  /** A failed group must not repeatedly roll back healthy prefixes on later ticks. */
  retryIndividually: boolean;
}

interface FlushHost {
  pending: ReadonlyMap<string, PendingRuntimeThread>;
  pins: ReadonlyMap<string, number>;
  write: RuntimeWriteFlush;
  atomicBatchWriter: RuntimeAtomicBatchWriter | undefined;
  recovery: RuntimeFlushRecovery;
  acknowledge(plan: RuntimeFlushPlan): void;
  materialize(item: PendingRuntimeEvent, entry: PendingRuntimeThread): RuntimeEvent;
  prepare(threadId: string, entry: PendingRuntimeThread, count: number): boolean;
}

const ATOMIC_MAX_THREADS = 4;
const ATOMIC_MAX_BYTES = 4 * 1024 * 1024;

/**
 * One visit per thread, oldest first. Atomic groups contain at most four
 * 500-event/128 KiB prefixes and at most 4 MiB of ordinary input. One indivisible
 * event exceeding the chunk limit is separately reserved; a second ends the
 * group. Thus total input is <= 4 MiB + the largest selected oversize event,
 * still within four threads and the queue's hard single-event bound.
 * maxMs stops admission of additional work; it cannot interrupt a transaction.
 */
export function flushRuntimeQueueBudgeted(
  host: FlushHost,
  options: RuntimeBudgetedFlushOptions,
): RuntimeBudgetedFlushResult {
  const now = options.now ?? Date.now;
  const startedAt = now();
  const result: RuntimeBudgetedFlushResult = {
    flushedThreads: 0,
    committedEvents: 0,
    committedBytes: 0,
    failure: null,
    remainingThreads: host.pending.size,
    elapsedMs: 0,
  };
  const order = [...host.pending].sort((a, b) => a[1].firstEnqueuedAt - b[1].firstEnqueuedAt);
  const acknowledge = (plan: RuntimeFlushPlan) => {
    host.acknowledge(plan);
    result.flushedThreads += 1;
    result.committedEvents += plan.eventCount;
    result.committedBytes += plan.inputBytes;
  };
  const recordWriteFailure = (threadId: string, error: unknown) => {
    if (!(error instanceof RuntimeScratchReadError) || !result.failure)
      result.failure = { threadId, error };
  };
  const writeSingle = (plan: RuntimeFlushPlan): boolean => {
    try {
      host.write(plan.threadId, plan.events);
    } catch (error) {
      recordWriteFailure(plan.threadId, error);
      return false;
    }
    acknowledge(plan);
    return true;
  };
  const hasTime = () => now() - startedAt < options.maxMs;
  const requestedChunk = options.chunk ?? DEFAULT_RUNTIME_FLUSH_CHUNK;
  const atomic = host.atomicBatchWriter && !host.recovery.retryIndividually;

  if (!atomic) {
    // Keep the original single-thread/fallback cycle semantics and budgets.
    for (const [threadId, entry] of order) {
      if (
        result.flushedThreads >= options.maxThreads ||
        result.committedBytes >= options.maxBytes ||
        !hasTime()
      )
        break;
      try {
        const plan = planRuntimeFlush(
          threadId,
          entry,
          host.pins.get(threadId) ?? Number.MAX_SAFE_INTEGER,
          requestedChunk,
          host.materialize,
          host.prepare,
        );
        if (plan && !writeSingle(plan)) break;
      } catch (error) {
        result.failure ??= { threadId, error };
        continue;
      }
    }
    if (result.flushedThreads > 0 && !result.failure) host.recovery.retryIndividually = false;
  } else {
    const plans: RuntimeFlushPlan[] = [];
    const maxThreads = Math.min(options.maxThreads, ATOMIC_MAX_THREADS);
    const maxBytes = Math.min(options.maxBytes, ATOMIC_MAX_BYTES);
    const chunk = {
      maxEvents: Math.min(requestedChunk.maxEvents, DEFAULT_RUNTIME_FLUSH_CHUNK.maxEvents),
      maxBytes: Math.min(requestedChunk.maxBytes, DEFAULT_RUNTIME_FLUSH_CHUNK.maxBytes, maxBytes),
    };
    let normalBytes = 0;
    let oversizeBytes = 0;
    for (const [threadId, entry] of order) {
      if (plans.length >= maxThreads || normalBytes >= maxBytes || !hasTime()) break;
      try {
        const plan = planRuntimeFlush(
          threadId,
          entry,
          host.pins.get(threadId) ?? Number.MAX_SAFE_INTEGER,
          {
            maxEvents: chunk.maxEvents,
            maxBytes: Math.min(chunk.maxBytes, maxBytes - normalBytes),
          },
          host.materialize,
          host.prepare,
        );
        if (!plan) continue;
        if (plan.inputBytes > chunk.maxBytes) {
          if (oversizeBytes > 0) break;
          oversizeBytes = plan.inputBytes;
        } else {
          if (normalBytes + plan.inputBytes > maxBytes) break;
          normalBytes += plan.inputBytes;
        }
        plans.push(plan);
      } catch (error) {
        result.failure ??= { threadId, error };
        continue;
      }
    }
    if (plans.length === 1) writeSingle(plans[0]!);
    else if (plans.length > 1) {
      try {
        const outcome = host.atomicBatchWriter!(plans);
        if (outcome.kind === "committed") {
          for (const plan of plans) acknowledge(plan);
        } else if (outcome.kind === "rolled-back") {
          recordWriteFailure(plans[0]!.threadId, outcome.error);
          // Only proven rollback permits replay. If the group consumed the
          // deadline, the next cycle runs sequentially instead of regrouping
          // the same poison event with healthy older prefixes forever.
          host.recovery.retryIndividually = true;
          for (const plan of plans) {
            if (!hasTime() || !writeSingle(plan)) break;
          }
          if (result.flushedThreads === plans.length) host.recovery.retryIndividually = false;
          // Retain the failed group diagnostic even if every fallback committed.
        } else {
          throw new Error("An atomic runtime writer must return a synchronous commit result.");
        }
      } catch (error) {
        recordWriteFailure(plans[0]!.threadId, error);
      }
    }
  }
  result.remainingThreads = host.pending.size;
  result.elapsedMs = now() - startedAt;
  return result;
}

export type RuntimeAsyncWriteFlush = (
  threadId: string,
  events: readonly RuntimeEvent[],
) => Promise<void>;

export type RuntimeAsyncAtomicBatchWriter = (
  batches: readonly RuntimeWriteBatch[],
) => Promise<
  | { readonly kind: "committed" }
  | { readonly kind: "rolled-back"; readonly error: unknown }
  | { readonly kind: "thrown"; readonly error: unknown }
>;

export interface AsyncFlushHost {
  pending: ReadonlyMap<string, PendingRuntimeThread>;
  pins: ReadonlyMap<string, number>;
  writeAsync: RuntimeAsyncWriteFlush;
  atomicBatchWriterAsync: RuntimeAsyncAtomicBatchWriter;
  recovery: RuntimeFlushRecovery;
  isGenerationCurrent(): boolean;
  isThreadInFlight(threadId: string): boolean;
  reserveThreadInFlight(threadId: string, promise: Promise<void>, lastSeq: number): () => void;
  isEntryCurrent(threadId: string, entry: PendingRuntimeThread): boolean;
  isPlanCurrent(plan: RuntimeFlushPlan): boolean;
  acknowledge(plan: RuntimeFlushPlan): void;
  materialize(item: PendingRuntimeEvent, entry: PendingRuntimeThread): RuntimeEvent;
  prepare(threadId: string, entry: PendingRuntimeThread, count: number): boolean;
  withPlanning<T>(fn: () => T): T;
}

export async function flushRuntimeQueueBudgetedAsync(
  host: AsyncFlushHost,
  options: RuntimeBudgetedFlushOptions,
): Promise<RuntimeBudgetedFlushResult> {
  const now = options.now ?? Date.now;
  const startedAt = now();
  const result: RuntimeBudgetedFlushResult = {
    flushedThreads: 0,
    committedEvents: 0,
    committedBytes: 0,
    failure: null,
    remainingThreads: host.pending.size,
    elapsedMs: 0,
  };
  const order = [...host.pending].sort((a, b) => a[1].firstEnqueuedAt - b[1].firstEnqueuedAt);
  const acknowledge = (plan: RuntimeFlushPlan) => {
    if (host.isPlanCurrent(plan)) {
      host.acknowledge(plan);
    }
    result.flushedThreads += 1;
    result.committedEvents += plan.eventCount;
    result.committedBytes += plan.inputBytes;
  };
  const recordWriteFailure = (threadId: string, error: unknown) => {
    if (!(error instanceof RuntimeScratchReadError) || !result.failure)
      result.failure = { threadId, error };
  };
  const writeSingleWithExistingReservation = async (plan: RuntimeFlushPlan): Promise<boolean> => {
    if (!host.isPlanCurrent(plan)) return true;
    try {
      await host.writeAsync(plan.threadId, plan.events);
    } catch (error) {
      if (host.isGenerationCurrent()) recordWriteFailure(plan.threadId, error);
      return false;
    }
    acknowledge(plan);
    return true;
  };
  const writeSingle = async (plan: RuntimeFlushPlan): Promise<boolean> => {
    if (!host.isPlanCurrent(plan) || host.isThreadInFlight(plan.threadId)) return true;
    const settled = Promise.withResolvers<void>();
    const release = host.reserveThreadInFlight(plan.threadId, settled.promise, plan.lastSeq);
    try {
      return await writeSingleWithExistingReservation(plan);
    } finally {
      release();
      settled.resolve();
    }
  };
  const requestedChunk = options.chunk ?? DEFAULT_RUNTIME_FLUSH_CHUNK;

  if (host.recovery.retryIndividually) {
    for (const [threadId, entry] of order) {
      if (result.flushedThreads >= options.maxThreads || result.committedBytes >= options.maxBytes)
        break;
      if (host.isThreadInFlight(threadId) || !host.isEntryCurrent(threadId, entry)) continue;
      try {
        const plan = host.withPlanning(() =>
          planRuntimeFlush(
            threadId,
            entry,
            host.pins.get(threadId) ?? Number.MAX_SAFE_INTEGER,
            requestedChunk,
            host.materialize,
            host.prepare,
          ),
        );
        if (plan && !(await writeSingle(plan))) break;
      } catch (error) {
        result.failure ??= { threadId, error };
        continue;
      }
    }
    if (result.flushedThreads > 0 && !result.failure) host.recovery.retryIndividually = false;
  } else {
    const plans: RuntimeFlushPlan[] = [];
    const maxThreads = Math.min(options.maxThreads, ATOMIC_MAX_THREADS);
    const maxBytes = Math.min(options.maxBytes, ATOMIC_MAX_BYTES);
    const chunk = {
      maxEvents: Math.min(requestedChunk.maxEvents, DEFAULT_RUNTIME_FLUSH_CHUNK.maxEvents),
      maxBytes: Math.min(requestedChunk.maxBytes, DEFAULT_RUNTIME_FLUSH_CHUNK.maxBytes, maxBytes),
    };
    let normalBytes = 0;
    let oversizeBytes = 0;
    for (const [threadId, entry] of order) {
      if (plans.length >= maxThreads || normalBytes >= maxBytes) break;
      if (host.isThreadInFlight(threadId) || !host.isEntryCurrent(threadId, entry)) continue;
      try {
        const plan = planRuntimeFlush(
          threadId,
          entry,
          host.pins.get(threadId) ?? Number.MAX_SAFE_INTEGER,
          {
            maxEvents: chunk.maxEvents,
            maxBytes: Math.min(chunk.maxBytes, maxBytes - normalBytes),
          },
          host.materialize,
          host.prepare,
        );
        if (!plan) continue;
        if (plan.inputBytes > chunk.maxBytes) {
          if (oversizeBytes > 0) break;
          oversizeBytes = plan.inputBytes;
        } else {
          if (normalBytes + plan.inputBytes > maxBytes) break;
          normalBytes += plan.inputBytes;
        }
        plans.push(plan);
      } catch (error) {
        result.failure ??= { threadId, error };
        continue;
      }
    }
    if (plans.length === 1) {
      await writeSingle(plans[0]!);
    } else if (plans.length > 1) {
      const currentPlans = plans.filter((plan) => host.isPlanCurrent(plan));
      if (currentPlans.length === 1) {
        await writeSingle(currentPlans[0]!);
      } else if (currentPlans.length > 1) {
        // Hold per-thread reservations individually across BOTH the atomic batch
        // attempt AND any rolled-back per-thread fallback so a waiting fence
        // cannot race between batch rollback and fallback!
        const handles = currentPlans.map((plan) => {
          const settled = Promise.withResolvers<void>();
          const release = host.reserveThreadInFlight(plan.threadId, settled.promise, plan.lastSeq);
          let released = false;
          return () => {
            if (released) return;
            released = true;
            release();
            settled.resolve();
          };
        });
        const releaseAllRemaining = () => {
          for (const done of handles) done();
        };
        try {
          const outcome = await host.atomicBatchWriterAsync(currentPlans);
          if (!host.isGenerationCurrent()) {
            releaseAllRemaining();
            return result;
          }
          if (outcome.kind === "committed") {
            for (const plan of currentPlans) acknowledge(plan);
            releaseAllRemaining();
          } else if (outcome.kind === "rolled-back") {
            recordWriteFailure(currentPlans[0]!.threadId, outcome.error);
            host.recovery.retryIndividually = true;
            for (let i = 0; i < currentPlans.length; i += 1) {
              let ok = false;
              try {
                ok = await writeSingleWithExistingReservation(currentPlans[i]!);
              } finally {
                handles[i]!();
              }
              if (!ok) {
                releaseAllRemaining();
                break;
              }
            }
            if (result.flushedThreads === currentPlans.length) {
              host.recovery.retryIndividually = false;
            }
          } else {
            releaseAllRemaining();
            recordWriteFailure(currentPlans[0]!.threadId, outcome.error);
          }
        } catch (error) {
          releaseAllRemaining();
          if (host.isGenerationCurrent()) recordWriteFailure(currentPlans[0]!.threadId, error);
        }
      }
    }
  }
  result.remainingThreads = host.pending.size;
  result.elapsedMs = now() - startedAt;
  return result;
}
