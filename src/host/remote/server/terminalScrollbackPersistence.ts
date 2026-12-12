import type { SupervisorEvent } from "@/shared/ipc";
import {
  knownTerminalColumns,
  TerminalColumnHistory,
  type TerminalColumnChange,
} from "@/shared/terminalColumnHistory";
import {
  dbAppendThreadTerminalOutput,
  dbClearThreadTerminalScrollback,
  dbMarkThreadTerminalGeneration,
} from "@/host/db";
import type { TerminalGenerationBoundary } from "@/shared/contracts/thread";
import { runRuntimeControlWrite } from "@/host/db/runtimePersistenceRuntime";
import { getAsyncDatabaseWrites } from "@/host/db/asyncWrites";

const FLUSH_INTERVAL_MS = 250;
const FLUSH_BATCH_CHARS = 64 * 1024;
const DEFAULT_MAX_PENDING_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_PENDING_BYTES_PER_THREAD = 2 * 1024 * 1024;
const RETRY_BACKOFF_MS = 250;
const HIGH_SURROGATE_MIN = 0xd800;
const HIGH_SURROGATE_MAX = 0xdbff;
const LOW_SURROGATE_MIN = 0xdc00;
const LOW_SURROGATE_MAX = 0xdfff;

function isHighSurrogate(code: number): boolean {
  return code >= HIGH_SURROGATE_MIN && code <= HIGH_SURROGATE_MAX;
}

function isLowSurrogate(code: number): boolean {
  return code >= LOW_SURROGATE_MIN && code <= LOW_SURROGATE_MAX;
}

interface StreamCommitRef {
  executionGenerationId: string;
  streamGenerationId: string;
  scopeKey: string;
  rootId: string;
  highWaterByte: number;
}

interface PendingOutput {
  data: string;
  bytes: number;
  outputLength: number;
  /** Terminal instance/generation id; never coalesce across this. */
  terminalInstanceId: string;
  /**
   * Commit position of the most recent coalesced event. High-water is
   * monotone within one execution stream, so the last event's position is the
   * batch's exact durable coverage; committing it with the append means the
   * ledger never claims bytes whose text is not in this transaction. Never
   * coalesced across stream generations: a generation change flushes first.
   */
  streamCommit?: StreamCommitRef;
  /** Absolute UTF-16 cursor where `data` begins (first coalesced event). */
  startCursor: number;
  /**
   * Known-width spans observed inside this batch. `TerminalColumnHistory`
   * coalesces adjacent equal widths and bounds retained spans, so the flushed
   * change list stays small even for width-churn-heavy output.
   */
  columnHistory?: TerminalColumnHistory;
  /**
   * False once a coalesced event's offset is not contiguous with the batch
   * end: shifted raw bytes must not inherit earlier known widths, so the whole
   * batch flushes without geometry (the raw path is unchanged either way).
   */
  geometryContiguous: boolean;
}

interface InFlightAppend {
  readonly output: PendingOutput;
  /** Clear epoch captured when the append was posted; a reset supersedes it. */
  readonly clearEpoch: number;
}

/**
 * Minimal seam over `poracode-hostdb-writer --serve`. The real writer's
 * `AsyncDatabaseWrites` satisfies it structurally; tests inject a fake.
 */
export interface TerminalScrollbackAsyncWriter {
  executeOp<T>(op: string, params: Record<string, unknown>): Promise<T>;
}

export interface TerminalScrollbackPersistenceOptions {
  append?(
    threadId: string,
    data: string,
    outputLength: number,
    columnChanges?: TerminalColumnChange[],
    streamCommit?: StreamCommitRef,
  ): void;
  clear?(threadId: string): void;
  markBoundary?(threadId: string, boundary: TerminalGenerationBoundary): void;
  /**
   * Fires after the scrollback append and ledger commit land in the same
   * committed transaction. The composition wires this to the output-ack path
   * so the executor only releases bytes the host durably holds.
   */
  onStreamCommitted?(threadId: string, commit: StreamCommitRef): void;
  flushIntervalMs?: number;
  /**
   * PTY bytes are rebuildable, so an overflow after a failed write drops the
   * pending batch and asks the composition to resynchronize those threads from
   * the supervisor (which keeps the authoritative bytes). Never silent: the
   * loss is reported through this hook and the diagnostic counter.
   */
  onOverflow?(threadIds: string[]): void;
  maxPendingBytes?: number;
  maxPendingBytesPerThread?: number;
  /**
   * Override for the async scrollback writer resolver (tests). Defaults to
   * the process-wide `poracode-hostdb-writer --serve` instance once it is
   * ready; null keeps the synchronous store path (in-memory/test databases).
   */
  resolveAsyncWriter?: () => TerminalScrollbackAsyncWriter | null;
}

/**
 * Coalesces PTY output before SQLite so terminal-heavy agents cannot turn the
 * backend event loop into a per-chunk database writer.
 *
 * B7: when the `poracode-hostdb-writer --serve` process is ready, flushes are
 * posted to it (`append_thread_terminal_output`, `mark_thread_terminal_generation`,
 * `clear_thread_terminal_scrollback`) instead of running synchronous SQLite
 * transactions on the Node event loop. Without an async writer (in-memory or
 * test databases) the same batches go through `terminalScrollbackStore`.
 *
 * B1 bounds: pending output is capped per thread and globally. A write failure
 * is classified by the persistence controller (never thrown into the timer or
 * the supervisor message handler), the batch is retained for retry, and an
 * over-cap retry drops the rebuildable batch with a resync request instead of
 * growing without limit. Canonical chat events never travel this path.
 */
export class TerminalScrollbackPersistence {
  private readonly pending = new Map<string, PendingOutput>();
  private readonly pendingBoundaries = new Map<string, TerminalGenerationBoundary[]>();
  /**
   * Async appends currently posted to the writer. One batch per thread is in
   * flight; newer output coalesces into a fresh `pending` entry so a batch is
   * never mutated after it has been serialized.
   */
  private readonly inFlightAppends = new Map<string, InFlightAppend>();
  /**
   * Failed async batches, retried before any newer pending data for the
   * thread. They are never merged with post-failure output: the writer applies
   * one copy of the retry, preserving byte/cursor order.
   */
  private readonly retrying = new Map<string, PendingOutput>();
  /**
   * Newest stream generation observed per execution. Generations cut over
   * cleanly (never interleave), so arrival order tracks succession. A retry
   * batch whose generation has been superseded must not commit its
   * high-water: the replacement generation's replay already covers those
   * bytes, and a stale ledger row would corrupt the re-adoption truth.
   */
  private readonly latestStreamGenerations = new Map<string, string>();
  /** Highest output length whose append the writer confirmed per thread. */
  private readonly persistedThrough = new Map<string, number>();
  /** Reset epochs: a clear supersedes an append posted before it. */
  private readonly clearEpochs = new Map<string, number>();
  /** Boundary writes currently posted for this thread. */
  private readonly boundariesInFlight = new Set<string>();
  /** Threads whose async failure has already been logged (avoids retry spam). */
  private readonly failedAsyncThreads = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly append: NonNullable<TerminalScrollbackPersistenceOptions["append"]>;
  private readonly clear: NonNullable<TerminalScrollbackPersistenceOptions["clear"]>;
  private readonly markBoundary: NonNullable<TerminalScrollbackPersistenceOptions["markBoundary"]>;
  private readonly flushIntervalMs: number;
  private readonly maxPendingBytes: number;
  private readonly maxPendingBytesPerThread: number;
  private readonly onOverflow: TerminalScrollbackPersistenceOptions["onOverflow"];
  private readonly onStreamCommitted: TerminalScrollbackPersistenceOptions["onStreamCommitted"];
  private readonly resolveAsyncWriter: () => TerminalScrollbackAsyncWriter | null;
  private pendingBytes = 0;
  private droppedBytes = 0;

  constructor(options: TerminalScrollbackPersistenceOptions = {}) {
    this.append = options.append ?? dbAppendThreadTerminalOutput;
    this.clear = options.clear ?? dbClearThreadTerminalScrollback;
    this.markBoundary = options.markBoundary ?? dbMarkThreadTerminalGeneration;
    this.flushIntervalMs = options.flushIntervalMs ?? FLUSH_INTERVAL_MS;
    this.maxPendingBytes = options.maxPendingBytes ?? DEFAULT_MAX_PENDING_BYTES;
    this.maxPendingBytesPerThread =
      options.maxPendingBytesPerThread ?? DEFAULT_MAX_PENDING_BYTES_PER_THREAD;
    this.onOverflow = options.onOverflow;
    this.onStreamCommitted = options.onStreamCommitted;
    this.resolveAsyncWriter = options.resolveAsyncWriter ?? getAsyncDatabaseWrites;
  }

  handle(event: SupervisorEvent): void {
    if (event.type === "thread-stream-generation") {
      this.flushThread(event.threadId);
      const boundaries = this.pendingBoundaries.get(event.threadId) ?? [];
      boundaries.push({ fromCursor: event.fromCursor, generation: event.generation });
      this.pendingBoundaries.set(event.threadId, boundaries);
      this.flushBoundaries(event.threadId);
      return;
    }
    if (event.type === "thread-output") {
      if (event.threadId.startsWith("shell:")) return;
      this.appendPending(
        event.threadId,
        event.data,
        event.outputLength,
        event.terminalInstanceId,
        event.terminalColumns,
        event.streamCommit,
      );
      return;
    }
    if (event.type === "thread-reset") {
      this.dropPending(event.threadId);
      const retrying = this.retrying.get(event.threadId);
      if (retrying) {
        this.retrying.delete(event.threadId);
        this.pendingBytes -= retrying.bytes;
      }
      this.failedAsyncThreads.delete(event.threadId);
      this.pendingBoundaries.delete(event.threadId);
      this.persistedThrough.delete(event.threadId);
      const epoch = (this.clearEpochs.get(event.threadId) ?? 0) + 1;
      this.clearEpochs.set(event.threadId, epoch);
      this.clearThread(event.threadId, epoch);
      return;
    }
    if (event.type === "thread-exited") this.flushThread(event.threadId);
  }

  /**
   * Dispatch every pending batch now. With an async writer the append receipts
   * land after this returns (the writer process owns commit custody); without
   * one each append commits synchronously. Shutdown/quiesce callers run after
   * the writer has joined, so their reads observe every committed batch.
   */
  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    for (const threadId of [...this.pending.keys()]) this.flushThread(threadId);
    for (const threadId of [...this.retrying.keys()]) this.flushThread(threadId);
    for (const threadId of [...this.pendingBoundaries.keys()]) this.flushBoundaries(threadId);
  }

  /** Pending bytes retained for retry (diagnostics/tests). */
  getPendingBytes(): number {
    return this.pendingBytes;
  }

  getDroppedBytes(): number {
    return this.droppedBytes;
  }

  private appendPending(
    threadId: string,
    data: string,
    outputLength: number,
    terminalInstanceId: string,
    terminalColumns: number | undefined,
    streamCommit: StreamCommitRef | undefined,
  ): void {
    const eventFromCursor = outputLength - data.length;
    let existing = this.pending.get(threadId);
    const generationChanged =
      existing?.streamCommit !== undefined &&
      streamCommit !== undefined &&
      (existing.streamCommit.streamGenerationId !== streamCommit.streamGenerationId ||
        existing.streamCommit.executionGenerationId !== streamCommit.executionGenerationId);
    if (existing && (existing.terminalInstanceId !== terminalInstanceId || generationChanged)) {
      this.flushThread(threadId);
      existing = this.pending.get(threadId);
      if (existing && eventFromCursor !== existing.outputLength) {
        this.dropPending(threadId);
        existing = undefined;
      } else if (existing) {
        existing.terminalInstanceId = terminalInstanceId;
      }
    }
    if (existing) {
      if (eventFromCursor !== existing.outputLength) {
        existing.geometryContiguous = false;
      }
      if (existing.geometryContiguous) {
        this.recordPendingColumns(
          existing,
          eventFromCursor,
          outputLength,
          data.length,
          terminalColumns,
        );
      }
      // Incremental UTF-8 accounting: encoding each chunk separately counts a
      // surrogate pair split across two chunks as 3 + 3 bytes, so rejoining
      // one corrects the two-byte overcount without re-encoding the batch.
      const joinsSurrogatePair =
        data.length > 0 &&
        existing.data.length > 0 &&
        // Inspect the incoming chunk first. Indexing the accumulated string
        // can flatten the entire pending batch while a write is in flight.
        isLowSurrogate(data.charCodeAt(0)) &&
        isHighSurrogate(existing.data.charCodeAt(existing.data.length - 1));
      const chunkBytes = Buffer.byteLength(data, "utf8");
      const addedBytes = joinsSurrogatePair ? chunkBytes - 2 : chunkBytes;
      existing.data += data;
      existing.outputLength = outputLength;
      existing.bytes += addedBytes;
      this.pendingBytes += addedBytes;
      if (streamCommit) existing.streamCommit = streamCommit;
    } else {
      this.insertPending(
        threadId,
        data,
        outputLength,
        terminalInstanceId,
        eventFromCursor,
        terminalColumns,
        streamCommit,
      );
    }
    if (streamCommit) {
      const key = streamCommit.executionGenerationId;
      if (this.latestStreamGenerations.get(key) !== streamCommit.streamGenerationId) {
        this.latestStreamGenerations.set(key, streamCommit.streamGenerationId);
      }
    }
    const pending = this.pending.get(threadId);
    if (!pending) return;
    const pendingChars = pending.bytes;
    if (pendingChars >= FLUSH_BATCH_CHARS || pendingChars >= this.maxPendingBytesPerThread) {
      this.flushThread(threadId);
      if (this.pendingBytes >= this.maxPendingBytes) this.enforceGlobalCap();
      return;
    }
    // Many individually small batches can overflow the shared retry budget
    // before any one thread reaches its immediate-flush threshold.
    if (this.pendingBytes >= this.maxPendingBytes) {
      this.flush();
      this.enforceGlobalCap();
    }
    if (this.pending.size > 0 || this.retrying.size > 0) this.scheduleFlush();
  }

  private insertPending(
    threadId: string,
    data: string,
    outputLength: number,
    terminalInstanceId: string,
    fromCursor: number,
    terminalColumns: number | undefined,
    streamCommit: StreamCommitRef | undefined,
  ): void {
    const bytes = Buffer.byteLength(data, "utf8");
    const pending: PendingOutput = {
      data,
      bytes,
      outputLength,
      terminalInstanceId,
      startCursor: fromCursor,
      geometryContiguous: true,
      ...(streamCommit ? { streamCommit } : {}),
    };
    this.pending.set(threadId, pending);
    this.pendingBytes += bytes;
    this.recordPendingColumns(pending, fromCursor, outputLength, data.length, terminalColumns);
  }

  /**
   * Record one event's observed width over its absolute cursor span. Events
   * without a usable width leave a gap that snapshots report as unknown, which
   * also keeps an earlier known width from leaking across the unknown range.
   */
  private recordPendingColumns(
    pending: PendingOutput,
    fromCursor: number,
    toCursor: number,
    length: number,
    terminalColumns: number | undefined,
  ): void {
    const columns = knownTerminalColumns(terminalColumns);
    if (
      columns === null ||
      length <= 0 ||
      toCursor <= fromCursor ||
      !Number.isSafeInteger(fromCursor) ||
      fromCursor < 0 ||
      !Number.isSafeInteger(toCursor)
    ) {
      return;
    }
    pending.columnHistory ??= new TerminalColumnHistory();
    pending.columnHistory.record(fromCursor, toCursor, columns);
  }

  /** Width markers for this batch, or undefined to keep the legacy 3-arg append. */
  private pendingColumnChanges(output: PendingOutput): TerminalColumnChange[] | undefined {
    if (
      !output.geometryContiguous ||
      !output.columnHistory ||
      !Number.isSafeInteger(output.startCursor) ||
      !Number.isSafeInteger(output.outputLength) ||
      output.startCursor < 0 ||
      output.startCursor > output.outputLength
    ) {
      return undefined;
    }
    const changes = output.columnHistory.snapshot(output.startCursor, output.outputLength);
    return changes.some((change) => change.columns !== null) ? changes : undefined;
  }

  /**
   * The commit this batch may write, or undefined when its generation was
   * superseded before the flush. Persisting the text as history is still
   * correct; only the ledger high-water would be stale.
   */
  private activeStreamCommit(output: PendingOutput): StreamCommitRef | undefined {
    const commit = output.streamCommit;
    if (!commit) return undefined;
    return this.latestStreamGenerations.get(commit.executionGenerationId) ===
      commit.streamGenerationId
      ? commit
      : undefined;
  }

  private flushThread(threadId: string): void {
    if (this.inFlightAppends.has(threadId)) return;
    const writer = this.resolveAsyncWriter();
    const retrying = this.retrying.get(threadId);
    if (retrying) {
      if (writer) this.appendThroughWriter(threadId, retrying, writer, true);
      else this.appendThroughStore(threadId, retrying, true);
      return;
    }
    const output = this.pending.get(threadId);
    if (!output) return;
    this.pending.delete(threadId);
    if (writer) this.appendThroughWriter(threadId, output, writer, false);
    else this.appendThroughStore(threadId, output, false);
  }

  /** Post one coalesced append to `poracode-hostdb-writer --serve`. */
  private appendThroughWriter(
    threadId: string,
    output: PendingOutput,
    writer: TerminalScrollbackAsyncWriter,
    fromRetry: boolean,
  ): void {
    if (fromRetry) this.retrying.delete(threadId);
    const commit = this.activeStreamCommit(output);
    const columnChanges = this.pendingColumnChanges(output);
    const clearEpoch = this.clearEpochs.get(threadId) ?? 0;
    this.inFlightAppends.set(threadId, { output, clearEpoch });
    const params: Record<string, unknown> = {
      threadId,
      data: output.data,
      outputLength: output.outputLength,
      ...(columnChanges !== undefined ? { columnChanges } : {}),
      ...(commit !== undefined ? { streamCommit: commit } : {}),
    };
    void writer.executeOp("append_thread_terminal_output", params).then(
      () => this.completeAsyncAppend(threadId, output, commit, clearEpoch),
      (error: unknown) => this.failAsyncAppend(threadId, output, clearEpoch, error),
    );
  }

  private completeAsyncAppend(
    threadId: string,
    output: PendingOutput,
    commit: StreamCommitRef | undefined,
    clearEpoch: number,
  ): void {
    const inFlight = this.inFlightAppends.get(threadId);
    if (inFlight?.output === output) this.inFlightAppends.delete(threadId);
    this.pendingBytes -= output.bytes;
    this.failedAsyncThreads.delete(threadId);
    // A reset superseded this batch's cursor space; its bytes still landed
    // before the clear, but they must not advance the new generation's
    // persisted cursor (boundary ordering reads it).
    if ((this.clearEpochs.get(threadId) ?? 0) === clearEpoch) {
      this.notePersisted(threadId, output.outputLength);
      this.notifyStreamCommitted(threadId, commit);
    }
    this.flushBoundaries(threadId);
    this.continueFlush(threadId);
  }

  private failAsyncAppend(
    threadId: string,
    output: PendingOutput,
    clearEpoch: number,
    error: unknown,
  ): void {
    const inFlight = this.inFlightAppends.get(threadId);
    if (inFlight?.output === output) this.inFlightAppends.delete(threadId);
    // A reset after this append was posted supersedes its bytes.
    if ((this.clearEpochs.get(threadId) ?? 0) !== clearEpoch) {
      this.pendingBytes -= output.bytes;
      this.flushBoundaries(threadId);
      this.continueFlush(threadId);
      return;
    }
    if (!this.failedAsyncThreads.has(threadId)) {
      this.failedAsyncThreads.add(threadId);
      console.error("[db] terminal scrollback append failed; retrying:", error);
    }
    if (output.bytes > this.maxPendingBytesPerThread) {
      this.pendingBytes -= output.bytes;
      this.droppedBytes += output.bytes;
      this.reportOverflow([threadId]);
      return;
    }
    this.retrying.set(threadId, output);
    this.scheduleFlush(RETRY_BACKOFF_MS);
  }

  /** Synchronous store fallback: used when no async writer is ready. */
  private appendThroughStore(threadId: string, output: PendingOutput, fromRetry: boolean): void {
    const commit = this.activeStreamCommit(output);
    const columnChanges = this.pendingColumnChanges(output);
    // Keep the minimal legacy arity when the batch carries nothing extra:
    // callers and tests pin the exact 3-arg and 4-arg call shapes.
    const args: [
      string,
      string,
      number,
      (TerminalColumnChange[] | undefined)?,
      (StreamCommitRef | undefined)?,
    ] = [threadId, output.data, output.outputLength];
    if (columnChanges !== undefined || commit !== undefined) {
      args.push(columnChanges);
      if (commit !== undefined) args.push(commit);
    }
    const result = runRuntimeControlWrite(() => this.append(...args), threadId);
    if (result.ok) {
      if (fromRetry) this.retrying.delete(threadId);
      this.pendingBytes -= output.bytes;
      this.notePersisted(threadId, output.outputLength);
      this.notifyStreamCommitted(threadId, commit);
      this.flushBoundaries(threadId);
      this.continueFlush(threadId);
      return;
    }
    if (fromRetry) {
      if (output.bytes > this.maxPendingBytesPerThread) {
        this.retrying.delete(threadId);
        this.pendingBytes -= output.bytes;
        this.droppedBytes += output.bytes;
        this.reportOverflow([threadId]);
        return;
      }
      this.scheduleFlush(RETRY_BACKOFF_MS);
      return;
    }
    this.retainFailedSyncOutput(threadId, output);
    if (this.retrying.has(threadId) || this.pending.has(threadId)) {
      this.scheduleFlush(RETRY_BACKOFF_MS);
    }
  }

  /**
   * Fold a failed synchronous batch back into the pending entry, matching the
   * pre-B7 retry contract (one combined append on the next attempt). Output
   * that arrived for another terminal instance after an async failure is kept
   * in the retry slot instead: those two batches must flush separately.
   */
  private retainFailedSyncOutput(threadId: string, output: PendingOutput): void {
    if (output.bytes > this.maxPendingBytesPerThread) {
      this.pendingBytes -= output.bytes;
      this.droppedBytes += output.bytes;
      this.reportOverflow([threadId]);
      return;
    }
    const existing = this.pending.get(threadId);
    if (!existing) {
      this.pending.set(threadId, output);
      return;
    }
    if (existing.terminalInstanceId !== output.terminalInstanceId) {
      this.retrying.set(threadId, output);
      return;
    }
    const data = output.data + existing.data;
    const bytes = Buffer.byteLength(data, "utf8");
    const merged: PendingOutput = {
      data,
      bytes,
      outputLength: existing.outputLength,
      terminalInstanceId: existing.terminalInstanceId,
      startCursor: output.startCursor,
      geometryContiguous: false,
      ...((existing.streamCommit ?? output.streamCommit)
        ? { streamCommit: existing.streamCommit ?? output.streamCommit }
        : {}),
    };
    this.pendingBytes += bytes - existing.bytes - output.bytes;
    this.pending.set(threadId, merged);
  }

  private notePersisted(threadId: string, outputLength: number): void {
    const previous = this.persistedThrough.get(threadId) ?? -1;
    if (outputLength > previous) this.persistedThrough.set(threadId, outputLength);
  }

  private notifyStreamCommitted(threadId: string, commit: StreamCommitRef | undefined): void {
    if (!commit) return;
    // A generation replaced while the append was in flight must not ack a
    // stale high-water; the replacement's replay already covers those bytes.
    if (
      this.latestStreamGenerations.get(commit.executionGenerationId) !== commit.streamGenerationId
    ) {
      return;
    }
    try {
      this.onStreamCommitted?.(threadId, commit);
    } catch (error) {
      console.error("[db] stream commit hook failed:", error);
    }
  }

  /**
   * Dispatch the next batch (or the next retry) for a thread after a settled
   * append. A batch that crossed the immediate-flush threshold does not wait
   * for the interval; everything else resumes on the normal schedule.
   */
  private continueFlush(threadId: string): void {
    const next = this.pending.get(threadId);
    if (next && (next.bytes >= FLUSH_BATCH_CHARS || next.bytes >= this.maxPendingBytesPerThread)) {
      this.flushThread(threadId);
      return;
    }
    if (
      this.pending.has(threadId) ||
      this.retrying.has(threadId) ||
      this.pendingBoundaries.has(threadId)
    ) {
      this.scheduleFlush();
      return;
    }
    this.clearIdleTimer();
  }

  private flushBoundaries(threadId: string): void {
    const boundaries = this.pendingBoundaries.get(threadId);
    if (!boundaries?.length) {
      this.pendingBoundaries.delete(threadId);
      return;
    }
    if (this.boundariesInFlight.has(threadId)) return;
    // The append carrying the boundary's preceding bytes is not durable yet.
    if (this.inFlightAppends.has(threadId) || this.retrying.has(threadId)) return;
    const writer = this.resolveAsyncWriter();
    if (writer) {
      void this.flushBoundariesAsync(threadId, writer);
      return;
    }
    this.flushBoundariesSync(threadId, boundaries);
  }

  private flushBoundariesSync(threadId: string, boundaries: TerminalGenerationBoundary[]): void {
    while (boundaries.length) {
      const boundary = boundaries[0]!;
      if (!this.boundaryMayFlush(threadId, boundary)) return;
      const result = runRuntimeControlWrite(() => this.markBoundary(threadId, boundary), threadId);
      if (!result.ok) {
        this.scheduleFlush(RETRY_BACKOFF_MS);
        return;
      }
      boundaries.shift();
    }
    this.pendingBoundaries.delete(threadId);
  }

  private async flushBoundariesAsync(
    threadId: string,
    writer: TerminalScrollbackAsyncWriter,
  ): Promise<void> {
    this.boundariesInFlight.add(threadId);
    try {
      while (true) {
        if (this.inFlightAppends.has(threadId) || this.retrying.has(threadId)) return;
        const boundaries = this.pendingBoundaries.get(threadId);
        if (!boundaries?.length) {
          this.pendingBoundaries.delete(threadId);
          return;
        }
        const boundary = boundaries[0]!;
        if (!this.boundaryMayFlush(threadId, boundary)) return;
        try {
          await writer.executeOp("mark_thread_terminal_generation", { threadId, boundary });
        } catch (error) {
          console.error("[db] terminal scrollback boundary write failed; retrying:", error);
          this.scheduleFlush(RETRY_BACKOFF_MS);
          return;
        }
        boundaries.shift();
      }
    } finally {
      this.boundariesInFlight.delete(threadId);
      this.clearIdleTimer();
    }
  }

  /**
   * A boundary may be written once every append whose cursor precedes it is
   * durable, even when newer output is pending. Otherwise a later failed
   * append retry would be older than the boundary and the store would prune it.
   */
  private boundaryMayFlush(threadId: string, boundary: TerminalGenerationBoundary): boolean {
    if (!this.pending.has(threadId)) return true;
    return boundary.fromCursor <= (this.persistedThrough.get(threadId) ?? -1);
  }

  private clearThread(threadId: string, clearEpoch: number): void {
    const writer = this.resolveAsyncWriter();
    if (!writer) {
      runRuntimeControlWrite(() => this.clear(threadId), threadId);
      return;
    }
    void this.clearThroughWriter(threadId, clearEpoch, writer);
  }

  private async clearThroughWriter(
    threadId: string,
    clearEpoch: number,
    writer: TerminalScrollbackAsyncWriter,
  ): Promise<void> {
    try {
      await writer.executeOp("clear_thread_terminal_scrollback", { threadId });
    } catch (error) {
      // A newer reset owns the row now.
      if ((this.clearEpochs.get(threadId) ?? 0) !== clearEpoch) return;
      // A failed clear must not delete output that arrived after it: the next
      // append's cursor mismatch already replaces the stale row.
      if (
        this.pending.has(threadId) ||
        this.inFlightAppends.has(threadId) ||
        this.retrying.has(threadId)
      ) {
        console.error(
          "[db] terminal scrollback clear failed after newer output; the next append resets the row:",
          error,
        );
        return;
      }
      runRuntimeControlWrite(() => this.clear(threadId), threadId);
    }
  }

  private enforceGlobalCap(): void {
    const overflowed: string[] = [];
    for (const [threadId, output] of this.pending) {
      if (this.pendingBytes < this.maxPendingBytes) break;
      this.droppedBytes += output.bytes;
      this.pendingBytes -= output.bytes;
      this.pending.delete(threadId);
      overflowed.push(threadId);
    }
    if (overflowed.length > 0) this.reportOverflow(overflowed);
  }

  private dropPending(threadId: string): void {
    const output = this.pending.get(threadId);
    if (!output) return;
    this.pending.delete(threadId);
    this.pendingBytes -= output.bytes;
  }

  private reportOverflow(threadIds: string[]): void {
    try {
      this.onOverflow?.(threadIds);
    } catch (error) {
      console.error("[db] terminal scrollback overflow handler failed:", error);
    }
  }

  private clearIdleTimer(): void {
    if (!this.timer) return;
    if (
      this.pending.size > 0 ||
      this.retrying.size > 0 ||
      this.pendingBoundaries.size > 0 ||
      this.inFlightAppends.size > 0 ||
      this.boundariesInFlight.size > 0
    ) {
      return;
    }
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private scheduleFlush(delayMs = this.flushIntervalMs): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, delayMs);
    this.timer.unref?.();
  }
}
