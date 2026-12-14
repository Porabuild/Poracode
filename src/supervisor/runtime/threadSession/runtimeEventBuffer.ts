import { RuntimeEventSpool } from "./runtimeEventSpool";
import type { RuntimeEvent } from "@/shared/contracts";
import type { SupervisorEvent } from "@/shared/ipc";
import { coalesceRuntimeEvents } from "@/shared/coalesce";
import { splitContentDelta } from "@/shared/runtimeContentDeltaSplit";
import {
  estimateRuntimeEventBytes,
  REMOTE_LIVE_EVENT_DEFAULT_MAX_BYTES,
} from "@/shared/runtimeEventSize";

const RUNTIME_EVENT_BATCH_MS = 16;
const RUNTIME_EVENT_ENVELOPE_ESTIMATED_OVERHEAD_BYTES = 256;
const DEFAULT_MAX_PENDING_EVENTS_GLOBAL = 20_000;
const DEFAULT_MAX_PENDING_BYTES_GLOBAL = 8 * 1024 * 1024;
const DEFAULT_MAX_PENDING_EVENTS_PER_THREAD = 2_000;
const DEFAULT_MAX_PENDING_BYTES_PER_THREAD = 2 * 1024 * 1024;
// Disk spill is a larger, explicit safety window beyond the in-memory caps.
// Keeping its limits separate prevents a paused consumer from filling scratch
// storage indefinitely while still allowing short persistence stalls to drain.
const DEFAULT_MAX_SPILLED_EVENTS_GLOBAL = 100_000;
const DEFAULT_MAX_SPILLED_BYTES_GLOBAL = 128 * 1024 * 1024;
const DEFAULT_MAX_SPILLED_EVENTS_PER_THREAD = 8_192;
const DEFAULT_MAX_SPILLED_BYTES_PER_THREAD = 32 * 1024 * 1024;
const DEFAULT_MAX_ACTIVE_SPILLS = 16;
/**
 * Envelope chunking bounds. One canonical envelope never carries more than
 * `maxEnvelopeBytesPerThread` estimated bytes for one thread (a single larger
 * event is emitted alone up to `maxSingleEventBytes`), and one multi envelope
 * never exceeds `maxEnvelopeBytesTotal` across threads. This keeps every host
 * admission <= its per-thread budget and makes the advertised in-flight window
 * arithmetic truthful.
 */
const DEFAULT_MAX_ENVELOPE_BYTES_PER_THREAD = 1024 * 1024;
// Keep aggregate packing below the remote live-event cap without changing event shapes.
const DEFAULT_MAX_ENVELOPE_BYTES_TOTAL = DEFAULT_MAX_ENVELOPE_BYTES_PER_THREAD;
/** An unsplittable canonical event above this is refused explicitly. */
const DEFAULT_MAX_SINGLE_EVENT_BYTES = 8 * 1024 * 1024;
/**
 * A text delta above this cannot stream live to paired clients (the host's
 * per-event budget, minus room for the broadcast wrapper) and would force a
 * resync (#994), so it is split into envelope-sized deltas first.
 */
const DEFAULT_MAX_LIVE_EVENT_BYTES = REMOTE_LIVE_EVENT_DEFAULT_MAX_BYTES - 64 * 1024;

export const RUNTIME_EVENT_MAX_ENVELOPE_BYTES_PER_THREAD = DEFAULT_MAX_ENVELOPE_BYTES_PER_THREAD;
export const RUNTIME_EVENT_MAX_ENVELOPE_BYTES_TOTAL = DEFAULT_MAX_ENVELOPE_BYTES_TOTAL;
export const RUNTIME_EVENT_MAX_SINGLE_EVENT_BYTES = DEFAULT_MAX_SINGLE_EVENT_BYTES;

export interface RuntimeEventBufferOverflow {
  threadId: string;
  pendingEvents: number;
  pendingBytes: number;
  reason: "thread" | "global" | "oversize" | "disk";
  /** True when the boundary was the host's canonical credit window. */
  creditBound?: boolean;
}

export interface RuntimeEventBufferOptions {
  /** Global count cap across all threads. */
  maxPendingEventsGlobal?: number;
  /** Global estimated-byte cap across all threads. */
  maxPendingBytesGlobal?: number;
  maxPendingEventsPerThread?: number;
  maxPendingBytesPerThread?: number;
  /** Hard caps for native scratch storage, separate from resident-memory caps. */
  maxSpilledEventsGlobal?: number;
  maxSpilledBytesGlobal?: number;
  maxSpilledEventsPerThread?: number;
  maxSpilledBytesPerThread?: number;
  /** Bound helper processes/worker threads across simultaneously stalled threads. */
  maxActiveSpills?: number;
  /** Focused test seam for exercising framed spill failures. */
  createSpool?: () => RuntimeEventSpool;
  maxEnvelopeBytesPerThread?: number;
  maxEnvelopeBytesTotal?: number;
  maxSingleEventBytes?: number;
  /** `content.delta` events above this are split losslessly. */
  maxLiveEventBytes?: number;
  /**
   * Remaining canonical bytes the host will credit right now. `Infinity` when
   * no credit window is negotiated (legacy host). Bytes counted here include
   * anything the supervisor already handed to the IPC channel but the host has
   * not acknowledged, so the window bounds kernel/receiver buffers too.
   */
  canonicalCapacity?: () => number;
  /**
   * Called for an oversized event or a failed temporary spool. The session
   * manager stops the affected session and reports the failure explicitly.
   */
  onOverflow?(info: RuntimeEventBufferOverflow): void;
}

interface PendingBatch {
  events: RuntimeEvent[];
  eventBytes: number[];
  bytes: number;
  spool?: RuntimeEventSpool;
  deferred?: { events: RuntimeEvent[]; eventBytes: number[]; bytes: number };
  overflowNotified: boolean;
  enqueued: number;
  delivered: number;
  markers: Array<{ after: number; event: SupervisorEvent }>;
}

interface ReadyChunk {
  threadId: string;
  batch: PendingBatch;
  events: RuntimeEvent[];
  count: number;
  bytes: number;
  fromSpool: boolean;
  inputBytes: number;
}

/** Cached estimate plus the own-field fingerprint it was computed from. */
interface CachedEventEstimate {
  readonly bytes: number;
  readonly fingerprint: readonly unknown[];
}

/** Ordered, bounded per-thread runtime queues with credit-aware delivery. */
export class RuntimeEventBuffer {
  private readonly pending = new Map<string, PendingBatch>();
  private readonly waitingForCapacity = new Set<string>();
  private readonly maxPendingEventsGlobal: number;
  private readonly maxPendingBytesGlobal: number;
  private readonly maxPendingEventsPerThread: number;
  private readonly maxPendingBytesPerThread: number;
  private readonly maxSpilledEventsGlobal: number;
  private readonly maxSpilledBytesGlobal: number;
  private readonly maxSpilledEventsPerThread: number;
  private readonly maxSpilledBytesPerThread: number;
  private readonly maxActiveSpills: number;
  private readonly createSpool: () => RuntimeEventSpool;
  private readonly maxEnvelopeBytesPerThread: number;
  private readonly maxEnvelopeBytesTotal: number;
  private readonly maxSingleEventBytes: number;
  private readonly maxLiveEventBytes: number;
  private readonly maxMergedDeltaChars: number;
  private readonly canonicalCapacity: () => number;
  private readonly onOverflow: RuntimeEventBufferOptions["onOverflow"];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private paused = false;
  private draining = false;
  private wakeAfterDrain = false;
  private admissionDepth = 0;
  private notifyingOverflow = false;
  private readonly protectedAdmissions = new Set<string>();
  private readonly deferredOverflows: RuntimeEventBufferOverflow[] = [];
  private totalEvents = 0;
  private totalBytes = 0;
  private spilledEvents = 0;
  private spilledBytes = 0;
  private activeSpills = 0;
  /**
   * S6: one admission estimate per event object, reused for every later size
   * check. Callers may mutate a queued event's payload in place between append
   * and delivery (tests do, and so can an emit/capacity callback), so the
   * estimate is only reused while a cheap fingerprint still matches. It covers
   * primitives by value (a replaced delta string invalidates), objects by
   * reference, and one nested level by field name plus string length, so an
   * in-place `payload` edit also invalidates without any serialization.
   */
  private readonly eventByteEstimates = new WeakMap<object, CachedEventEstimate>();

  constructor(
    private readonly emit: (
      event: SupervisorEvent,
      meta?: { estimatedBytes?: number },
    ) => boolean | void,
    options: RuntimeEventBufferOptions = {},
  ) {
    this.maxPendingEventsGlobal =
      options.maxPendingEventsGlobal ?? DEFAULT_MAX_PENDING_EVENTS_GLOBAL;
    this.maxPendingBytesGlobal = options.maxPendingBytesGlobal ?? DEFAULT_MAX_PENDING_BYTES_GLOBAL;
    this.maxPendingEventsPerThread =
      options.maxPendingEventsPerThread ?? DEFAULT_MAX_PENDING_EVENTS_PER_THREAD;
    this.maxPendingBytesPerThread =
      options.maxPendingBytesPerThread ?? DEFAULT_MAX_PENDING_BYTES_PER_THREAD;
    this.maxSpilledEventsGlobal =
      options.maxSpilledEventsGlobal ?? DEFAULT_MAX_SPILLED_EVENTS_GLOBAL;
    this.maxSpilledBytesGlobal =
      options.maxSpilledBytesGlobal ?? DEFAULT_MAX_SPILLED_BYTES_GLOBAL;
    this.maxSpilledEventsPerThread =
      options.maxSpilledEventsPerThread ?? DEFAULT_MAX_SPILLED_EVENTS_PER_THREAD;
    this.maxSpilledBytesPerThread =
      options.maxSpilledBytesPerThread ?? DEFAULT_MAX_SPILLED_BYTES_PER_THREAD;
    this.maxActiveSpills = options.maxActiveSpills ?? DEFAULT_MAX_ACTIVE_SPILLS;
    this.createSpool = options.createSpool ?? (() => new RuntimeEventSpool());
    this.maxEnvelopeBytesPerThread =
      options.maxEnvelopeBytesPerThread ?? DEFAULT_MAX_ENVELOPE_BYTES_PER_THREAD;
    this.maxEnvelopeBytesTotal = options.maxEnvelopeBytesTotal ?? DEFAULT_MAX_ENVELOPE_BYTES_TOTAL;
    this.maxSingleEventBytes = options.maxSingleEventBytes ?? DEFAULT_MAX_SINGLE_EVENT_BYTES;
    this.maxLiveEventBytes = options.maxLiveEventBytes ?? DEFAULT_MAX_LIVE_EVENT_BYTES;
    this.maxMergedDeltaChars = Math.floor(this.maxLiveEventBytes / 6);
    this.canonicalCapacity = options.canonicalCapacity ?? (() => Number.POSITIVE_INFINITY);
    this.onOverflow = options.onOverflow;
  }

  /** Defer synchronous stop callbacks until all already-owned events are admitted. */
  withAdmissionTransaction<T>(work: () => T): T {
    this.admissionDepth++;
    try {
      return work();
    } finally {
      this.admissionDepth--;
      if (!this.admissionDepth && !this.notifyingOverflow) {
        this.protectedAdmissions.clear();
        this.notifyingOverflow = true;
        try {
          while (this.deferredOverflows.length)
            this.reportOverflow(this.deferredOverflows.shift()!);
        } finally {
          this.notifyingOverflow = false;
        }
      }
    }
  }

  append(threadId: string, event: RuntimeEvent): void {
    const admitted =
      !this.pending.get(threadId)?.overflowNotified ||
      this.notifyingOverflow ||
      this.protectedAdmissions.has(threadId);
    this.withAdmissionTransaction(() => this.appendEvent(threadId, event, admitted));
  }

  private estimateEventBytes(event: RuntimeEvent): number {
    const fingerprint = eventFingerprint(event);
    const cached = this.eventByteEstimates.get(event);
    if (cached && sameFingerprint(fingerprint, cached.fingerprint)) return cached.bytes;
    const bytes = estimateRuntimeEventBytes(event);
    this.eventByteEstimates.set(event, { bytes, fingerprint });
    return bytes;
  }

  private appendEvent(threadId: string, event: RuntimeEvent, admitted: boolean): void {
    const bytes = this.estimateEventBytes(event);
    const splitBudget = Math.min(
      this.maxEnvelopeBytesPerThread,
      this.maxLiveEventBytes,
      this.maxSingleEventBytes,
    );
    if (
      event.type === "content.delta" &&
      bytes > Math.min(this.maxLiveEventBytes, this.maxSingleEventBytes)
    ) {
      const fragments = splitContentDelta(event, splitBudget, bytes);
      const fragmentBytes = fragments.map((fragment) => this.estimateEventBytes(fragment));
      if (fragments.length > 1 && fragmentBytes.every((size) => size <= this.maxSingleEventBytes)) {
        for (const [index, fragment] of fragments.entries())
          this.appendAccepted(threadId, fragment, fragmentBytes[index]!, admitted);
        return;
      }
    }
    if (bytes > this.maxSingleEventBytes) {
      const batch = this.pending.get(threadId);
      this.deferOverflow({
        threadId,
        pendingEvents: (batch?.events.length ?? 0) + 1,
        pendingBytes: (batch?.bytes ?? 0) + bytes,
        reason: "oversize",
      });
      return;
    }
    this.appendAccepted(threadId, event, bytes, admitted);
  }

  private getBatch(threadId: string): PendingBatch {
    let batch = this.pending.get(threadId);
    if (!batch) {
      batch = {
        events: [],
        eventBytes: [],
        bytes: 0,
        overflowNotified: false,
        enqueued: 0,
        delivered: 0,
        markers: [],
      };
      this.pending.set(threadId, batch);
    }
    return batch;
  }

  private appendAccepted(
    threadId: string,
    event: RuntimeEvent,
    bytes: number,
    admitted: boolean,
  ): void {
    const batch = this.getBatch(threadId);
    // The disk failure already stopped this producer explicitly. Retain the
    // failed admission and a bounded tail while it shuts down, but do not let
    // a producer that keeps writing grow memory without limit.
    if (
      batch.overflowNotified &&
      !admitted &&
      (batch.events.length + (batch.deferred?.events.length ?? 0) >=
        this.maxPendingEventsPerThread + 1 ||
        batch.bytes + (batch.deferred?.bytes ?? 0) + bytes >
          this.maxPendingBytesPerThread + this.maxSingleEventBytes ||
        this.totalEvents >= this.maxPendingEventsGlobal + 1 ||
        this.totalBytes + bytes > this.maxPendingBytesGlobal + this.maxSingleEventBytes)
    )
      return;
    batch.enqueued++;
    if (batch.spool && !batch.overflowNotified) {
      if (!this.canAppendToSpill(batch, bytes)) {
        this.appendDeferred(batch, event, bytes);
        this.diskFailure(threadId, batch, new Error("Runtime event spill quota exceeded."), false);
        return;
      }
      try {
        batch.spool.append(threadId, event, bytes);
        this.spilledEvents++;
        this.spilledBytes += bytes;
      } catch (error) {
        // Publish the failed write in the queue before invoking the reentrant stop handler.
        this.appendDeferred(batch, event, bytes);
        this.diskFailure(threadId, batch, error, false);
      }
      if (this.pending.get(threadId) === batch) {
        this.waitingForCapacity.add(threadId);
        if (!this.paused && this.canonicalCapacity() > 0) this.scheduleFlush();
      }
      return;
    }
    if (batch.spool || batch.deferred) this.appendDeferred(batch, event, bytes);
    else {
      batch.events.push(event);
      batch.eventBytes.push(bytes);
      batch.bytes += bytes;
      this.totalEvents++;
      this.totalBytes += bytes;
    }
    const creditBound = this.canonicalCapacity() <= 0;
    if (creditBound) this.waitingForCapacity.add(threadId);
    if (
      !this.draining &&
      !this.paused &&
      !creditBound &&
      (this.exceedsThreadCap(batch) || this.exceedsAnyGlobalCap())
    )
      this.flush();
    if (!this.draining) this.enforceCaps(threadId);
    if (!this.paused && !creditBound && this.pending.has(threadId)) this.scheduleFlush();
  }

  private appendDeferred(batch: PendingBatch, event: RuntimeEvent, bytes: number): void {
    batch.deferred ??= { events: [], eventBytes: [], bytes: 0 };
    batch.deferred.events.push(event);
    batch.deferred.eventBytes.push(bytes);
    batch.deferred.bytes += bytes;
    this.totalEvents++;
    this.totalBytes += bytes;
  }

  setPaused(paused: boolean): void {
    if (this.paused === paused) return;
    this.paused = paused;
    if (!paused) this.flush();
  }

  setCanonicalCapacity(_remainingBytes: number): void {
    if (!this.paused && this.waitingForCapacity.size > 0) {
      if (this.draining) this.wakeAfterDrain = true;
      else this.flush();
    }
  }

  isPaused(): boolean {
    return this.paused;
  }
  hasPending(): boolean {
    return this.pending.size > 0;
  }

  pendingStats(): { events: number; bytes: number; threads: number } {
    let events = this.totalEvents;
    let bytes = this.totalBytes;
    for (const batch of this.pending.values()) {
      events += batch.spool?.records ?? 0;
      bytes += batch.spool?.bytes ?? 0;
    }
    return { events, bytes, threads: this.pending.size };
  }

  releaseThread(threadId: string): void {
    if (!this.paused && this.pending.has(threadId)) this.drain(threadId);
  }

  queueStopMarker(threadId: string, marker: SupervisorEvent): void {
    const batch = this.getBatch(threadId);
    batch.markers.push({ after: batch.enqueued, event: marker });
    this.waitingForCapacity.add(threadId);
    if (!this.paused) this.drain(threadId);
  }

  flush(): void {
    this.drain();
  }

  private drain(onlyThread?: string): void {
    if (this.draining || this.paused) return;
    if (onlyThread === undefined && this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.draining = true;
    const blocked = new Set<string>();
    let operations = 0;
    try {
      // A hard turn budget avoids monopolizing the event loop on a large spool.
      while (!this.paused && operations < 4096) {
        const entries =
          onlyThread === undefined
            ? [...this.pending.entries()]
            : [...this.pending.entries()].filter(([id]) => id === onlyThread);
        let progress = false;
        let candidates: ReadyChunk[] = [];
        let packedBytes = 256;
        const sendCandidates = () => {
          if (!candidates.length) return;
          const chunks = candidates;
          candidates = [];
          packedBytes = 256;
          const envelope = this.makeEnvelope(chunks);
          const bytes = estimateEnvelopeBytes(envelope, (event) => this.estimateEventBytes(event));
          if (this.canonicalCapacity() < bytes) {
            // Capacity can change while selecting. Try each independent prefix.
            for (const chunk of chunks) {
              if (this.sendChunk(chunk)) progress = true;
              else blocked.add(chunk.threadId);
              operations++;
            }
            return;
          }
          if (this.emit(envelope, { estimatedBytes: bytes }) === false) {
            // A rejected multi envelope may contain only one bad thread. Probe
            // each once, but never retry a rejected head within this drain.
            if (chunks.length > 1) {
              for (const chunk of chunks) {
                if (this.sendChunk(chunk)) progress = true;
                else blocked.add(chunk.threadId);
                operations++;
              }
            } else blocked.add(chunks[0]!.threadId);
            return;
          }
          for (const chunk of chunks) this.commitChunk(chunk);
          operations++;
          progress = true;
        };
        for (const [threadId, batch] of entries) {
          if (blocked.has(threadId) || this.pending.get(threadId) !== batch) continue;
          const marker = batch.markers[0];
          if (marker && marker.after <= batch.delivered) {
            sendCandidates();
            if (this.pending.get(threadId) !== batch) continue;
            try {
              if (
                this.emit(marker.event, {
                  estimatedBytes: estimateEnvelopeBytes(marker.event, (event) =>
                    this.estimateEventBytes(event),
                  ),
                }) === false
              )
                blocked.add(threadId);
              else {
                batch.markers.shift();
                progress = true;
                operations++;
                this.finishBatch(threadId, batch);
              }
            } catch (error) {
              console.error("[supervisor] runtime event buffer stop marker failed:", error);
              blocked.add(threadId);
            }
            continue;
          }
          const spoolHead = !batch.events.length && !!batch.spool?.records;
          if (spoolHead) sendCandidates();
          const available = Math.max(0, this.canonicalCapacity() - 256);
          const recordsBefore = batch.spool?.records ?? 0;
          const chunk = this.nextChunk(threadId, batch, available);
          if (!chunk) {
            if (recordsBefore > 0 && !batch.spool?.records) progress = true;
            else blocked.add(threadId);
            continue;
          }
          if (
            candidates.length &&
            packedBytes + chunk.bytes >
              Math.min(this.maxEnvelopeBytesTotal, this.canonicalCapacity())
          )
            sendCandidates();
          candidates.push(chunk);
          packedBytes += chunk.bytes;
          if (spoolHead || packedBytes >= this.maxEnvelopeBytesTotal) sendCandidates();
        }
        sendCandidates();
        if (!progress) break;
        // Rotate successful long queues behind their peers on the next grant.
        if (onlyThread === undefined) {
          for (const [id, batch] of entries)
            if (!blocked.has(id) && this.pending.get(id) === batch) {
              this.pending.delete(id);
              this.pending.set(id, batch);
            }
        }
      }
    } finally {
      this.draining = false;
      for (const id of blocked) if (this.pending.has(id)) this.waitingForCapacity.add(id);
      if (onlyThread !== undefined && this.pending.has(onlyThread))
        this.waitingForCapacity.add(onlyThread);
      for (const id of this.pending.keys()) this.enforceCaps(id);
      if (operations >= 4096 && this.pending.size && !this.paused) this.scheduleFlush();
      this.clearTimerIfIdle();
      const wake = this.wakeAfterDrain;
      this.wakeAfterDrain = false;
      if (wake && onlyThread !== undefined && !this.paused) this.flush();
    }
  }

  private nextChunk(
    threadId: string,
    batch: PendingBatch,
    available: number,
  ): ReadyChunk | undefined {
    if (!batch.events.length && batch.spool?.records) {
      try {
        if (batch.spool.nextBytes() > available) return undefined;
        const record = batch.spool.peek();
        return {
          threadId,
          batch,
          events: [record.event],
          count: 1,
          bytes: record.bytes,
          fromSpool: true,
          inputBytes: record.bytes,
        };
      } catch (error) {
        this.diskFailure(threadId, batch, error, true);
        this.finishBatch(threadId, batch);
        return undefined;
      }
    }
    if (!batch.events.length && batch.deferred) {
      batch.events = batch.deferred.events;
      batch.eventBytes = batch.deferred.eventBytes;
      batch.bytes = batch.deferred.bytes;
      delete batch.deferred;
    }
    const markerLimit = (batch.markers[0]?.after ?? batch.enqueued) - batch.delivered;
    const limit = Math.min(this.maxEnvelopeBytesPerThread, available);
    const selected: RuntimeEvent[] = [];
    let bytes = 0;
    let inputBytes = 0;
    for (const event of batch.events) {
      if (selected.length >= markerLimit) break;
      // The admission estimate rides beside the queued event; no re-serialize.
      const size = batch.eventBytes[selected.length]!;
      if (selected.length && bytes + size > limit) break;
      if (!selected.length && size > available) return undefined;
      inputBytes += size;
      selected.push(event);
      bytes += size;
      if (bytes >= limit) break;
    }
    if (!selected.length) return undefined;
    const events = coalesceRuntimeEvents(selected, this.maxMergedDeltaChars);
    return {
      threadId,
      batch,
      events,
      count: selected.length,
      bytes: events.reduce((n, event) => n + this.estimateEventBytes(event), 0),
      fromSpool: false,
      inputBytes,
    };
  }

  private makeEnvelope(chunks: ReadyChunk[]): SupervisorEvent {
    if (chunks.length === 1) {
      const { threadId, events } = chunks[0]!;
      return events.length === 1
        ? { type: "thread-runtime-event", threadId, event: events[0]! }
        : { type: "thread-runtime-events", threadId, events };
    }
    return {
      type: "thread-runtime-events-multi",
      batches: chunks.map(({ threadId, events }) => ({ threadId, events })),
    };
  }

  private sendChunk(chunk: ReadyChunk): boolean {
    if (this.pending.get(chunk.threadId) !== chunk.batch) return false;
    const envelope = this.makeEnvelope([chunk]);
    const bytes = estimateEnvelopeBytes(envelope, (event) => this.estimateEventBytes(event));
    if (
      this.canonicalCapacity() < bytes ||
      this.emit(envelope, { estimatedBytes: bytes }) === false
    )
      return false;
    this.commitChunk(chunk);
    return true;
  }

  private commitChunk(chunk: ReadyChunk): void {
    const { threadId, batch } = chunk;
    if (this.pending.get(threadId) !== batch) return;
    let cleanupError: unknown;
    if (chunk.fromSpool) {
      try {
        cleanupError = batch.spool!.consume();
        this.spilledEvents--;
        this.spilledBytes -= chunk.inputBytes;
      } catch (error) {
        this.diskFailure(threadId, batch, error, true);
        this.finishBatch(threadId, batch);
        return;
      }
      if (!batch.spool!.records) {
        this.closeSpill(batch);
      }
    } else {
      const removed = batch.events.splice(0, chunk.count);
      batch.eventBytes.splice(0, chunk.count);
      this.totalEvents -= removed.length;
      batch.bytes -= chunk.inputBytes;
      this.totalBytes -= chunk.inputBytes;
    }
    batch.delivered += chunk.count;
    if (cleanupError) this.diskFailure(threadId, batch, cleanupError, false);
    this.finishBatch(threadId, batch);
  }

  private finishBatch(threadId: string, batch: PendingBatch): void {
    if (this.pending.get(threadId) !== batch) return;
    if (
      batch.events.length ||
      batch.spool?.records ||
      batch.deferred?.events.length ||
      batch.markers.length
    )
      return;
    this.closeSpill(batch);
    this.pending.delete(threadId);
    this.waitingForCapacity.delete(threadId);
  }

  clearAllForThread(threadId: string): void {
    const batch = this.pending.get(threadId);
    if (!batch) return;
    this.closeSpill(batch);
    this.totalEvents -= batch.events.length + (batch.deferred?.events.length ?? 0);
    this.totalBytes -= batch.bytes + (batch.deferred?.bytes ?? 0);
    this.pending.delete(threadId);
    this.waitingForCapacity.delete(threadId);
    this.clearTimerIfIdle();
  }

  clear(): void {
    for (const id of [...this.pending.keys()]) this.clearAllForThread(id);
  }

  private clearTimerIfIdle(): void {
    if (this.pending.size || this.timer === undefined) return;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private exceedsThreadCap(batch: PendingBatch): boolean {
    return (
      batch.events.length > this.maxPendingEventsPerThread ||
      batch.bytes > this.maxPendingBytesPerThread
    );
  }
  private exceedsAnyGlobalCap(): boolean {
    return (
      this.totalEvents > this.maxPendingEventsGlobal || this.totalBytes > this.maxPendingBytesGlobal
    );
  }
  private scheduleFlush(): void {
    this.timer ??= setTimeout(() => this.flush(), RUNTIME_EVENT_BATCH_MS);
    this.timer.unref?.();
  }

  private enforceCaps(triggeredBy: string): void {
    const batch = this.pending.get(triggeredBy);
    if (batch && this.exceedsThreadCap(batch)) this.spillBatch(triggeredBy, batch);
    while (this.exceedsAnyGlobalCap()) {
      let largest: [string, PendingBatch] | undefined;
      for (const entry of this.pending)
        if (
          entry[1].events.length &&
          !entry[1].overflowNotified &&
          (!largest || entry[1].bytes > largest[1].bytes)
        )
          largest = entry;
      if (!largest) break;
      this.spillBatch(...largest);
    }
  }

  private spillBatch(threadId: string, batch: PendingBatch): void {
    if (batch.overflowNotified || batch.spool) return;
    const events = batch.events.length;
    const bytes = batch.bytes;
    if (
      this.activeSpills >= this.maxActiveSpills ||
      events > this.maxSpilledEventsPerThread ||
      bytes > this.maxSpilledBytesPerThread ||
      this.spilledEvents + events > this.maxSpilledEventsGlobal ||
      this.spilledBytes + bytes > this.maxSpilledBytesGlobal
    ) {
      this.diskFailure(threadId, batch, new Error("Runtime event spill quota exceeded."), false);
      return;
    }
    try {
      batch.spool = this.createSpool();
      this.activeSpills++;
      batch.spool.appendBatch(
        batch.events.map((event, index) => ({
          threadId,
          event,
          bytes: batch.eventBytes[index]!,
        })),
      );
      this.spilledEvents += events;
      this.spilledBytes += bytes;
      batch.events = [];
      batch.eventBytes = [];
      batch.bytes = 0;
      this.totalEvents -= events;
      this.totalBytes -= bytes;
      this.waitingForCapacity.add(threadId);
    } catch (error) {
      this.closeSpill(batch);
      this.diskFailure(threadId, batch, error, false);
    }
  }

  private canAppendToSpill(batch: PendingBatch, bytes: number): boolean {
    return (
      batch.spool!.records + 1 <= this.maxSpilledEventsPerThread &&
      batch.spool!.bytes + bytes <= this.maxSpilledBytesPerThread &&
      this.spilledEvents + 1 <= this.maxSpilledEventsGlobal &&
      this.spilledBytes + bytes <= this.maxSpilledBytesGlobal
    );
  }

  private closeSpill(batch: PendingBatch): void {
    const spool = batch.spool;
    if (!spool) return;
    this.spilledEvents -= spool.records;
    this.spilledBytes -= spool.bytes;
    spool.close();
    delete batch.spool;
    this.activeSpills--;
  }

  private diskFailure(
    threadId: string,
    batch: PendingBatch,
    error: unknown,
    unreadable: boolean,
  ): void {
    const records = batch.spool?.records ?? 0;
    const spoolBytes = batch.spool?.bytes ?? 0;
    // Unreadable records cannot be retried; report the loss and let later
    // independent work and the stop marker progress.
    if (unreadable && batch.spool) {
      this.closeSpill(batch);
      batch.delivered += records;
    }
    if (batch.overflowNotified) return;
    if (this.admissionDepth) this.protectedAdmissions.add(threadId);
    batch.overflowNotified = true;
    this.waitingForCapacity.add(threadId);
    console.error("[supervisor] runtime event spool failed:", error);
    this.deferOverflow({
      threadId,
      pendingEvents: batch.events.length + (batch.deferred?.events.length ?? 0) + records,
      pendingBytes: batch.bytes + (batch.deferred?.bytes ?? 0) + spoolBytes,
      reason: "disk",
    });
  }

  private deferOverflow(info: RuntimeEventBufferOverflow): void {
    if (this.admissionDepth || this.notifyingOverflow) this.deferredOverflows.push(info);
    else this.withAdmissionTransaction(() => this.deferredOverflows.push(info));
  }

  private reportOverflow(info: RuntimeEventBufferOverflow): void {
    try {
      this.onOverflow?.(info);
    } catch (error) {
      console.error("[supervisor] runtime event buffer overflow handler failed:", error);
    }
  }
}

/**
 * Cheap change fingerprint for a cached byte estimate: field names, primitive
 * values (strings by content), object references, and one nested level by field
 * name plus string length. It never serializes, so unchanged events match in
 * O(fields) while a replaced string or an in-place `payload` edit still force
 * one fresh estimate.
 */
function eventFingerprint(event: RuntimeEvent): readonly unknown[] {
  const fingerprint: unknown[] = [event.type];
  for (const key of Object.keys(event)) {
    const value = (event as Record<string, unknown>)[key];
    fingerprint.push(key);
    if (value !== null && typeof value === "object") {
      fingerprint.push(value);
      const nested = value as Record<string, unknown>;
      for (const nestedKey of Object.keys(nested)) {
        const nestedValue = nested[nestedKey];
        fingerprint.push(
          nestedKey,
          typeof nestedValue === "string" ? nestedValue.length : nestedValue,
        );
      }
    } else fingerprint.push(value);
  }
  return fingerprint;
}

function sameFingerprint(current: readonly unknown[], cached: readonly unknown[]): boolean {
  if (current.length !== cached.length) return false;
  for (let index = 0; index < current.length; index += 1)
    if (!Object.is(current[index], cached[index])) return false;
  return true;
}

function estimateEnvelopeBytes(
  event: SupervisorEvent,
  eventBytes: (event: RuntimeEvent) => number = estimateRuntimeEventBytes,
): number {
  if (
    event.type === "thread-runtime-event" ||
    event.type === "thread-runtime-events" ||
    event.type === "thread-runtime-events-multi"
  ) {
    const events =
      event.type === "thread-runtime-event"
        ? [event.event]
        : event.type === "thread-runtime-events"
          ? event.events
          : event.batches.flatMap((batch) => batch.events);
    let total = RUNTIME_EVENT_ENVELOPE_ESTIMATED_OVERHEAD_BYTES;
    for (const runtimeEvent of events) total += eventBytes(runtimeEvent);
    return total;
  }
  try {
    return Buffer.byteLength(JSON.stringify(event), "utf8");
  } catch {
    return DEFAULT_MAX_SINGLE_EVENT_BYTES + 1;
  }
}
