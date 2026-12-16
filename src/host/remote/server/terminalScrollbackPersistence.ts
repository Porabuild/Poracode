import type { SupervisorEvent } from "@/shared/ipc";
import {
  knownTerminalColumns,
  TerminalColumnHistory,
  type TerminalColumnChange,
} from "@/shared/terminalColumnHistory";
import type { TerminalGenerationBoundary } from "@/shared/contracts/thread";
import {
  MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS,
  type StreamCommitRef,
} from "@/host/db/terminalScrollbackStore";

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

interface PendingOutput {
  chunks: string[];
  chunkBytes: number[];
  headIndex: number;
  headOffset: number;
  chars: number;
  lastCodeUnit: number;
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
  /** Captured at host open. Retries and delayed clears never resolve a new owner. */
  writer: TerminalScrollbackAsyncWriter;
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
}

/** Coalesce rebuildable PTY output for the owning Rust writer. A failed
 * append is retried separately, ahead of newer output. Excess queued bytes
 * are shed with a resynchronization request. Chat events never use this queue. */
export class TerminalScrollbackPersistence {
  private readonly pending = new Map<string, PendingOutput>();
  private readonly pendingBoundaries = new Map<string, TerminalGenerationBoundary[]>();
  /**
   * Async appends currently posted to the writer. One batch per thread is in
   * flight; newer output coalesces into a fresh `pending` entry so a batch is
   * never mutated after it has been serialized.
   */
  private readonly receipts = new Map<Promise<void>, string>();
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
  /** Replacement output waits behind the reset, including after retries
   * are exhausted. Only a confirmed reset releases this thread's queue. */
  private readonly clears = new Map<string, "pending" | "posted">();
  /** Boundary writes currently posted for this thread. */
  private readonly boundariesInFlight = new Set<string>();
  /** Threads whose async failure has already been logged (avoids retry spam). */
  private readonly failedAsyncThreads = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly writer: TerminalScrollbackAsyncWriter;
  private readonly flushIntervalMs: number;
  private readonly maxPendingBytes: number;
  private readonly maxPendingBytesPerThread: number;
  private readonly onOverflow: TerminalScrollbackPersistenceOptions["onOverflow"];
  private readonly onStreamCommitted: TerminalScrollbackPersistenceOptions["onStreamCommitted"];
  private pendingBytes = 0;
  private droppedBytes = 0;

  constructor(options: TerminalScrollbackPersistenceOptions) {
    this.writer = options.writer;
    this.flushIntervalMs = options.flushIntervalMs ?? FLUSH_INTERVAL_MS;
    this.maxPendingBytes = options.maxPendingBytes ?? DEFAULT_MAX_PENDING_BYTES;
    this.maxPendingBytesPerThread =
      options.maxPendingBytesPerThread ?? DEFAULT_MAX_PENDING_BYTES_PER_THREAD;
    this.onOverflow = options.onOverflow;
    this.onStreamCommitted = options.onStreamCommitted;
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
      this.clears.set(event.threadId, "pending");
      this.flushClear(event.threadId);
      return;
    }
    if (event.type === "thread-exited") this.flushThread(event.threadId);
  }

  /** Post all available batches. Shutdown joins the receipts with drain(). */
  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    for (const threadId of this.clears.keys()) this.flushClear(threadId);
    for (const threadId of [...this.pending.keys()]) this.flushThread(threadId);
    for (const threadId of [...this.retrying.keys()]) this.flushThread(threadId);
    for (const threadId of [...this.pendingBoundaries.keys()]) this.flushBoundaries(threadId);
  }

  private track(threadId: string, receipt: Promise<void>): void {
    this.receipts.set(receipt, threadId);
    void receipt.then(
      () => this.receipts.delete(receipt),
      (error: unknown) => {
        this.receipts.delete(receipt);
        console.error("[db] terminal persistence failed:", error);
      },
    );
  }

  /** Join all writes at shutdown, or just the recovering terminal. A receipt
   * can post another batch or boundary, so recheck the queue after each join. */
  async drain(threadId?: string): Promise<void> {
    const hasPending = (map: ReadonlyMap<string, unknown>) =>
      threadId === undefined ? map.size > 0 : map.has(threadId);
    for (let attempt = 0; attempt < 3; attempt++) {
      if (threadId === undefined) this.flush();
      else {
        this.flushClear(threadId);
        this.flushThread(threadId);
        this.flushBoundaries(threadId);
      }
      while (this.receipts.size) {
        const pending =
          threadId === undefined
            ? [...this.receipts.keys()]
            : [...this.receipts].filter(([, id]) => id === threadId).map(([receipt]) => receipt);
        if (!pending.length) break;
        await Promise.all(pending);
      }
      if (
        !hasPending(this.clears) &&
        !hasPending(this.pending) &&
        !hasPending(this.retrying) &&
        !hasPending(this.pendingBoundaries)
      )
        return;
    }
    throw new Error("Terminal scrollback still has uncommitted output.");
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
        existing.lastCodeUnit >= 0 &&
        isLowSurrogate(data.charCodeAt(0)) &&
        isHighSurrogate(existing.lastCodeUnit);
      const chunkBytes = Buffer.byteLength(data, "utf8");
      const addedBytes = joinsSurrogatePair ? chunkBytes - 2 : chunkBytes;
      if (data.length > 0) {
        existing.chunks.push(data);
        existing.chunkBytes.push(addedBytes);
        existing.chars += data.length;
        existing.lastCodeUnit = data.charCodeAt(data.length - 1);
      }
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
    this.trimPendingToRetention(pending);
    // Posted bytes cannot be withdrawn. Check the caps before moving any
    // more output out of the pending map, even with a stalled native writer.
    const outstanding = this.inFlightAppends.get(threadId)?.output ?? this.retrying.get(threadId);
    if (pending.bytes + (outstanding?.bytes ?? 0) > this.maxPendingBytesPerThread) {
      this.droppedBytes += pending.bytes;
      this.dropPending(threadId);
      this.reportOverflow([threadId]);
      return;
    }
    if (this.pendingBytes >= this.maxPendingBytes) {
      this.enforceGlobalCap();
      this.flush();
      return;
    }
    if (pending.bytes >= FLUSH_BATCH_CHARS || pending.bytes >= this.maxPendingBytesPerThread) {
      this.flushThread(threadId);
      return;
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
      chunks: data.length > 0 ? [data] : [],
      chunkBytes: data.length > 0 ? [bytes] : [],
      headIndex: 0,
      headOffset: 0,
      chars: data.length,
      lastCodeUnit: data.length > 0 ? data.charCodeAt(data.length - 1) : -1,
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
    if (this.clears.has(threadId) || this.inFlightAppends.has(threadId)) return;
    const output = this.retrying.get(threadId) ?? this.pending.get(threadId);
    if (!output) return;
    if (!this.retrying.delete(threadId)) this.pending.delete(threadId);
    const commit = this.activeStreamCommit(output);
    const columnChanges = this.pendingColumnChanges(output);
    const clearEpoch = this.clearEpochs.get(threadId) ?? 0;
    this.inFlightAppends.set(threadId, { output, clearEpoch });
    const data = this.materializePendingData(output);
    const params: Record<string, unknown> = {
      threadId,
      data,
      outputLength: output.outputLength,
      ...(columnChanges !== undefined ? { columnChanges } : {}),
      ...(commit !== undefined ? { streamCommit: commit } : {}),
    };
    this.track(
      threadId,
      this.writer.executeOp("append_thread_terminal_output_v2", params).then(
        (committed) => {
          if (typeof committed !== "boolean") {
            this.failAsyncAppend(
              threadId,
              output,
              clearEpoch,
              new Error("Invalid terminal append receipt."),
            );
            return;
          }
          this.completeAsyncAppend(threadId, output, commit, clearEpoch, committed);
        },
        (error: unknown) => this.failAsyncAppend(threadId, output, clearEpoch, error),
      ),
    );
  }

  private completeAsyncAppend(
    threadId: string,
    output: PendingOutput,
    commit: StreamCommitRef | undefined,
    clearEpoch: number,
    committed: boolean,
  ): void {
    const inFlight = this.inFlightAppends.get(threadId);
    if (inFlight?.output === output) this.inFlightAppends.delete(threadId);
    this.pendingBytes -= output.bytes;
    this.failedAsyncThreads.delete(threadId);
    // A reset superseded this batch's cursor space; its bytes still landed
    // before the clear, but they must not advance the new generation's
    // persisted cursor (boundary ordering reads it).
    // A deleted thread consumes a batch without writing a ledger entry.
    // Only a committed receipt authorizes releasing bytes at the executor.
    if (committed && (this.clearEpochs.get(threadId) ?? 0) === clearEpoch) {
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
    if (this.clears.has(threadId)) return;
    const boundaries = this.pendingBoundaries.get(threadId);
    if (!boundaries?.length) {
      this.pendingBoundaries.delete(threadId);
      return;
    }
    if (this.boundariesInFlight.has(threadId)) return;
    // The append carrying the boundary's preceding bytes is not durable yet.
    if (this.inFlightAppends.has(threadId) || this.retrying.has(threadId)) return;
    this.track(threadId, this.flushBoundariesAsync(threadId));
  }

  private async flushBoundariesAsync(threadId: string): Promise<void> {
    this.boundariesInFlight.add(threadId);
    try {
      while (true) {
        if (
          this.clears.has(threadId) ||
          this.inFlightAppends.has(threadId) ||
          this.retrying.has(threadId)
        )
          return;
        const boundaries = this.pendingBoundaries.get(threadId);
        if (!boundaries?.length) {
          this.pendingBoundaries.delete(threadId);
          return;
        }
        const boundary = boundaries[0]!;
        if (!this.boundaryMayFlush(threadId, boundary)) return;
        try {
          await this.writer.executeOp("mark_thread_terminal_generation", { threadId, boundary });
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

  private flushClear(threadId: string): void {
    if (this.clears.get(threadId) !== "pending") return;
    this.clears.set(threadId, "posted");
    this.track(threadId, this.clearThroughWriter(threadId, this.clearEpochs.get(threadId)!));
  }

  private async clearThroughWriter(threadId: string, epoch: number): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const cleared = await this.writer.executeOp("clear_thread_terminal_scrollback_v2", {
          threadId,
        });
        if (cleared !== true) throw new Error("Invalid terminal reset receipt.");
      } catch (error) {
        if (this.clearEpochs.get(threadId) !== epoch) return;
        if (attempt === 0) continue;
        // A later drain can retry, but cannot expose the previous session
        // or let a late clear overtake its replacement.
        this.clears.set(threadId, "pending");
        throw error;
      }
      if (this.clearEpochs.get(threadId) !== epoch) return;
      this.clears.delete(threadId);
      this.flushThread(threadId);
      this.flushBoundaries(threadId);
      return;
    }
  }

  private materializePendingData(output: PendingOutput): string {
    if (output.headIndex >= output.chunks.length) return "";
    const firstRaw = output.chunks[output.headIndex]!;
    const first = output.headOffset > 0 ? firstRaw.slice(output.headOffset) : firstRaw;
    if (output.headIndex === output.chunks.length - 1) return first;
    return [first, ...output.chunks.slice(output.headIndex + 1)].join("");
  }

  private trimPendingToRetention(pending: PendingOutput): void {
    if (pending.chars <= MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS) return;
    let excess = pending.chars - MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS;
    while (excess > 0 && pending.headIndex < pending.chunks.length) {
      const head = pending.chunks[pending.headIndex]!;
      const avail = head.length - pending.headOffset;
      if (avail <= excess) {
        const droppedBytes = pending.chunkBytes[pending.headIndex]!;
        this.pendingBytes -= droppedBytes;
        pending.bytes -= droppedBytes;
        pending.chars -= avail;
        pending.startCursor += avail;
        excess -= avail;
        pending.headIndex += 1;
        pending.headOffset = 0;
        if (pending.headIndex < pending.chunks.length) {
          const next = pending.chunks[pending.headIndex]!;
          if (
            next.length > 0 &&
            isHighSurrogate(head.charCodeAt(head.length - 1)) &&
            isLowSurrogate(next.charCodeAt(0))
          ) {
            // The dropped chunk owned the high surrogate of a boundary pair, so
            // the next chunk's leading low surrogate was counted with -2 bytes.
            pending.chunkBytes[pending.headIndex]! += 2;
            pending.bytes += 2;
            this.pendingBytes += 2;
            if (excess === 0) {
              // Match string.slice() boundary adjustment: never split a pair.
              const prevBytes = pending.chunkBytes[pending.headIndex]!;
              const nextRetainedBytes = Buffer.byteLength(next.slice(1), "utf8");
              const delta = nextRetainedBytes - prevBytes;
              pending.chunkBytes[pending.headIndex] = nextRetainedBytes;
              pending.bytes += delta;
              this.pendingBytes += delta;
              pending.headOffset = 1;
              pending.chars -= 1;
              pending.startCursor += 1;
            }
          }
        }
        continue;
      }

      let nextOffset = pending.headOffset + excess;
      let drop = excess;
      if (nextOffset < head.length && isLowSurrogate(head.charCodeAt(nextOffset))) {
        drop += 1;
        nextOffset += 1;
      }
      if (nextOffset >= head.length) {
        excess = avail;
        continue;
      }
      const prevBytes = pending.chunkBytes[pending.headIndex]!;
      const nextRetainedBytes = Buffer.byteLength(head.slice(nextOffset), "utf8");
      const delta = nextRetainedBytes - prevBytes;
      pending.chunkBytes[pending.headIndex] = nextRetainedBytes;
      pending.bytes += delta;
      this.pendingBytes += delta;
      pending.headOffset = nextOffset;
      pending.chars -= drop;
      pending.startCursor += drop;
      excess = 0;
    }

    if (pending.headIndex >= pending.chunks.length) {
      pending.chunks.length = 0;
      pending.chunkBytes.length = 0;
      pending.headIndex = 0;
      pending.headOffset = 0;
      pending.lastCodeUnit = -1;
    } else if (pending.headIndex >= 256 && pending.headIndex * 2 >= pending.chunks.length) {
      pending.chunks = pending.chunks.slice(pending.headIndex);
      pending.chunkBytes = pending.chunkBytes.slice(pending.headIndex);
      pending.headIndex = 0;
    }
  }

  private enforceGlobalCap(): void {
    const overflowed: string[] = [];
    for (const [threadId, output] of this.pending) {
      if (this.pendingBytes <= this.maxPendingBytes) break;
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
