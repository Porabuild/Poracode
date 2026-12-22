import type { RuntimeEvent } from "@/shared/contracts";
import type { EventSequenceSpace } from "@/shared/eventSequenceSpace";

/**
 * The final renderer consumer cannot apply an unbounded stream of runtime
 * deltas. Keep the queue finite and make overflow an explicit recovery event;
 * callers must rebuild the affected thread from authoritative state before
 * resuming live delivery.
 */
export const RUNTIME_EVENT_QUEUE_LIMITS = {
  maxEvents: 4_096,
  maxBytes: 8 * 1024 * 1024,
  maxThreadBytes: 2 * 1024 * 1024,
} as const;

/**
 * A3 cooperative drain: the scheduled flush drains in safe ordered units —
 * contiguous runs of queued events, capped at this many events in total —
 * and yields between units once its time budget is spent. The synchronous
 * overflow/recovery paths (`drain`, `discardThroughSequence`) keep their
 * whole-batch atomicity.
 */
export const RUNTIME_EVENT_DRAIN_UNIT_MAX_EVENTS = 512;

export interface RuntimeEventQueueBatch {
  readonly threadId: string;
  readonly events: RuntimeEvent[];
}

export interface RuntimeEventQueueEnqueueResult {
  readonly accepted: boolean;
  readonly overflowed: boolean;
  readonly blocked: boolean;
}

export interface RuntimeEventQueueDiagnostics {
  readonly queuedEvents: number;
  readonly queuedBytes: number;
  readonly blockedThreads: number;
  readonly overflowCount: number;
  readonly peakQueuedBytes: number;
}

export interface RuntimeEventQueueBudgetedDrain {
  readonly batches: RuntimeEventQueueBatch[];
  /** Flushable work remains; the caller should schedule a continuation. */
  readonly hasMore: boolean;
}

interface PendingEntry {
  readonly event: RuntimeEvent;
  readonly sequence?: number;
  readonly space: EventSequenceSpace;
  readonly bytes: number;
  readonly transcriptComplete: boolean;
}

const drainedSequences = new WeakMap<
  RuntimeEventQueueBatch,
  Partial<Record<EventSequenceSpace, number>> | null
>();
const partialFrames = new WeakSet<RuntimeEventQueueBatch>();
const transcriptCoverage = new WeakMap<RuntimeEventQueueBatch, boolean>();
export function runtimeBatchTranscriptComplete(batch: RuntimeEventQueueBatch): boolean {
  return transcriptCoverage.get(batch) ?? true;
}
export function runtimeBatchHasPartialFrame(batch: RuntimeEventQueueBatch): boolean {
  return partialFrames.has(batch);
}
/** Only fully drained frames may advance a replay cursor. null denotes unsequenced input. */
export function runtimeBatchAppliedSequences(batch: RuntimeEventQueueBatch) {
  return drainedSequences.get(batch);
}

interface PendingThreadEvents {
  events: PendingEntry[];
  bytes: number;
}

/** Sample window for non-ASCII detection; a full scan would cost the file size. */
const UTF8_SAMPLE_CHARS = 4 * 1024;
const NON_ASCII = /[\u0080-\uffff]/;

/**
 * UTF-8 admission estimate for one JSON string. Provider output is mostly
 * ASCII, where the content length is the byte count plus JSON escaping; a
 * sampled check avoids scanning every queued delta. A non-ASCII hit charges
 * the 3-bytes-per-UTF-16-unit bound (conservative for Latin-1 and astral text),
 * which keeps admission under the configured byte caps without serializing.
 */
function estimateStringAdmissionBytes(text: string): number {
  const length = text.length;
  if (length === 0) return 2;
  const nonAscii =
    length <= UTF8_SAMPLE_CHARS * 2
      ? NON_ASCII.test(text)
      : NON_ASCII.test(text.slice(0, UTF8_SAMPLE_CHARS)) ||
        NON_ASCII.test(text.slice(-UTF8_SAMPLE_CHARS));
  // 6.25% covers the common escaped newline/quote share of JSON output.
  return 2 + (nonAscii ? length * 3 : length + (length >> 4));
}

function estimateValueAdmissionBytes(value: unknown, depth: number): number {
  if (value === null) return 4;
  switch (typeof value) {
    case "string":
      return estimateStringAdmissionBytes(value);
    case "number":
      return 8;
    case "boolean":
      return 5;
    case "bigint":
      return 16;
    case "undefined":
    case "function":
    case "symbol":
      return 0;
    default:
      break;
  }
  // Pathological depth is not expected from runtime events; bound recursion.
  if (depth >= 32) return 64;
  const object = value as object;
  if (Array.isArray(object)) {
    let bytes = 2;
    for (let index = 0; index < object.length; index += 1) {
      bytes += 1 + estimateValueAdmissionBytes(object[index], depth + 1);
    }
    return bytes;
  }
  let bytes = 2;
  for (const key of Object.keys(object)) {
    const entry = (object as Record<string, unknown>)[key];
    if (entry === undefined || typeof entry === "function" || typeof entry === "symbol") continue;
    bytes +=
      estimateStringAdmissionBytes(key) + 1 + estimateValueAdmissionBytes(entry, depth + 1) + 1;
  }
  return bytes;
}

/**
 * Admission byte estimate without `JSON.stringify` or a UTF-8 encode. Walks
 * primitives, arrays and plain objects; callers only compare it against the
 * queue's byte budget, so string content is bounded rather than encoded.
 */
export function estimateRuntimeEventBytes(event: RuntimeEvent): number {
  return estimateValueAdmissionBytes(event, 0);
}

export class RuntimeEventQueue {
  private readonly pending = new Map<string, PendingThreadEvents>();
  private readonly blockedThreads = new Set<string>();
  private queuedEvents = 0;
  private queuedBytes = 0;
  private overflowCount = 0;
  private peakQueuedBytes = 0;

  constructor(
    private readonly limits: {
      readonly maxEvents?: number;
      readonly maxBytes?: number;
      readonly maxThreadBytes?: number;
    } = {},
  ) {}

  enqueue(
    threadId: string,
    events: readonly RuntimeEvent[],
    sequence?: number,
    space: EventSequenceSpace = "ipc",
    transcriptComplete = true,
  ): RuntimeEventQueueEnqueueResult {
    if (events.length === 0) return { accepted: true, overflowed: false, blocked: false };
    const stamped = events.map((event) =>
      stampQueuedEvent(event, sequence, space, transcriptComplete),
    );
    const bytes = stamped.reduce((total, entry) => total + entry.bytes, 0);
    const existing = this.pending.get(threadId);
    const nextThreadBytes = (existing?.bytes ?? 0) + bytes;
    const exceedsLimits =
      nextThreadBytes > (this.limits.maxThreadBytes ?? RUNTIME_EVENT_QUEUE_LIMITS.maxThreadBytes) ||
      this.queuedEvents + events.length >
        (this.limits.maxEvents ?? RUNTIME_EVENT_QUEUE_LIMITS.maxEvents) ||
      this.queuedBytes + bytes > (this.limits.maxBytes ?? RUNTIME_EVENT_QUEUE_LIMITS.maxBytes);
    if (exceedsLimits) {
      if (existing) this.removePending(threadId, existing);
      this.blockedThreads.add(threadId);
      this.overflowCount += 1;
      return { accepted: false, overflowed: true, blocked: true };
    }
    if (existing) {
      existing.events.push(...stamped);
      existing.bytes += bytes;
    } else {
      this.pending.set(threadId, { events: stamped, bytes });
    }
    this.queuedEvents += events.length;
    this.queuedBytes += bytes;
    this.peakQueuedBytes = Math.max(this.peakQueuedBytes, this.queuedBytes);
    return {
      accepted: true,
      overflowed: false,
      blocked: this.blockedThreads.has(threadId),
    };
  }

  /** Whole-batch drain: used by the synchronous `flushSync` ordering path and
   * the recovery arbitration. Atomic per thread; no yields. */
  drain(shouldFlush: (threadId: string) => boolean): RuntimeEventQueueBatch[] {
    return this.drainBudgeted(shouldFlush, Number.POSITIVE_INFINITY).batches;
  }

  /**
   * A3 budgeted drain. When `budgetMs` is finite, at most
   * `RUNTIME_EVENT_DRAIN_UNIT_MAX_EVENTS` events in total are taken. Partially
   * drained threads move behind the others so a continuation cannot repeatedly
   * serve one busy thread first. Order inside a thread is exactly the enqueue
   * order, so a truncated frame's events stay ordered.
   */
  drainBudgeted(
    shouldFlush: (threadId: string) => boolean,
    budgetMs: number,
    now: () => number = () => performance.now(),
  ): RuntimeEventQueueBudgetedDrain {
    const batches: RuntimeEventQueueBatch[] = [];
    const budgeted = Number.isFinite(budgetMs);
    const startedAt = now();
    let remainingEvents = budgeted ? RUNTIME_EVENT_DRAIN_UNIT_MAX_EVENTS : Number.POSITIVE_INFINITY;
    // Rotation must not revisit a reinserted thread within this slice.
    for (const [threadId, pending] of [...this.pending]) {
      if (this.blockedThreads.has(threadId) || !shouldFlush(threadId)) continue;
      if (pending.events.length === 0) {
        this.pending.delete(threadId);
        continue;
      }
      if (
        remainingEvents === 0 ||
        (batches.length > 0 && budgeted && now() - startedAt >= budgetMs)
      ) {
        break;
      }
      const take = Math.min(pending.events.length, remainingEvents);
      remainingEvents -= take;
      const taken = pending.events.splice(0, take);
      const takenBytes = taken.reduce((total, entry) => total + entry.bytes, 0);
      pending.bytes -= takenBytes;
      this.queuedEvents -= taken.length;
      this.queuedBytes -= takenBytes;
      const batch = { threadId, events: taken.map((entry) => entry.event) };
      transcriptCoverage.set(
        batch,
        taken.every((entry) => entry.transcriptComplete),
      );
      const sequences: Partial<Record<EventSequenceSpace, number>> = {};
      const remainingSequences = new Set(
        pending.events
          .filter((entry) => entry.sequence !== undefined)
          .map((entry) => `${entry.space}:${entry.sequence}`),
      );
      if (
        taken.some(
          (entry) =>
            entry.sequence !== undefined &&
            remainingSequences.has(`${entry.space}:${entry.sequence}`),
        )
      )
        partialFrames.add(batch);
      for (const entry of taken) {
        if (
          entry.sequence === undefined ||
          remainingSequences.has(`${entry.space}:${entry.sequence}`)
        )
          continue;
        sequences[entry.space] = Math.max(sequences[entry.space] ?? 0, entry.sequence);
      }
      drainedSequences.set(
        batch,
        taken.some((entry) => entry.sequence === undefined) ? null : sequences,
      );
      batches.push(batch);
      if (pending.events.length === 0) {
        this.pending.delete(threadId);
        continue;
      }
      this.pending.delete(threadId);
      this.pending.set(threadId, pending);
      if (budgeted && now() - startedAt >= budgetMs) break;
    }
    const hasMore = [...this.pending].some(
      ([threadId, pending]) =>
        pending.events.length > 0 && !this.blockedThreads.has(threadId) && shouldFlush(threadId),
    );
    return { batches, hasMore };
  }

  resume(threadId: string): void {
    this.blockedThreads.delete(threadId);
  }

  /** Retain bounded incoming deltas behind an authoritative history read. */
  block(threadId: string): void {
    this.blockedThreads.add(threadId);
  }

  threadIds(): string[] {
    return [...this.pending.keys()].filter((threadId) => !this.blockedThreads.has(threadId));
  }

  has(threadId: string): boolean {
    return this.pending.has(threadId);
  }

  singlePendingEvent(threadId: string): RuntimeEvent | undefined {
    const entries = this.pending.get(threadId)?.events;
    return entries?.length === 1 ? entries[0]?.event : undefined;
  }

  discard(threadId: string): void {
    const pending = this.pending.get(threadId);
    if (pending) this.removePending(threadId, pending);
  }

  discardThroughSequence(
    threadId: string,
    sequence: number,
    space: EventSequenceSpace = "ipc",
  ): void {
    const pending = this.pending.get(threadId);
    if (!pending) return;
    const retained: PendingEntry[] = [];
    let removedEvents = 0;
    let removedBytes = 0;
    for (const entry of pending.events) {
      const covered =
        entry.space === space && entry.sequence !== undefined && entry.sequence <= sequence;
      if (covered) {
        removedEvents += 1;
        removedBytes += entry.bytes;
      } else {
        retained.push(entry);
      }
    }
    if (removedEvents === 0) return;
    this.queuedEvents -= removedEvents;
    this.queuedBytes -= removedBytes;
    if (retained.length === 0) this.pending.delete(threadId);
    else {
      this.pending.set(threadId, {
        events: retained,
        bytes: pending.bytes - removedBytes,
      });
    }
  }

  hasUnsequenced(threadId: string): boolean {
    return (
      this.pending.get(threadId)?.events.some((entry) => entry.sequence === undefined) ?? false
    );
  }

  clear(): void {
    this.pending.clear();
    this.blockedThreads.clear();
    this.queuedEvents = 0;
    this.queuedBytes = 0;
  }

  getDiagnostics(): RuntimeEventQueueDiagnostics {
    return {
      queuedEvents: this.queuedEvents,
      queuedBytes: this.queuedBytes,
      blockedThreads: this.blockedThreads.size,
      overflowCount: this.overflowCount,
      peakQueuedBytes: this.peakQueuedBytes,
    };
  }

  private removePending(threadId: string, pending: PendingThreadEvents): void {
    this.pending.delete(threadId);
    this.queuedEvents -= pending.events.length;
    this.queuedBytes -= pending.bytes;
  }
}

function stampQueuedEvent(
  event: RuntimeEvent,
  sequence: number | undefined,
  space: EventSequenceSpace,
  transcriptComplete: boolean,
): PendingEntry {
  // Size is measured exactly once, at admission. The removal/arbitration paths
  // reuse it instead of re-serializing the event.
  const bytes = estimateRuntimeEventBytes(event);
  return sequence !== undefined
    ? { event, sequence, space, bytes, transcriptComplete }
    : { event, space, bytes, transcriptComplete };
}
