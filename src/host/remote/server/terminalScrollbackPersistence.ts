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

const FLUSH_INTERVAL_MS = 250;
const FLUSH_BATCH_CHARS = 64 * 1024;
const DEFAULT_MAX_PENDING_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_PENDING_BYTES_PER_THREAD = 2 * 1024 * 1024;
const RETRY_BACKOFF_MS = 250;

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
}

/**
 * Coalesces PTY output before SQLite so terminal-heavy agents cannot turn the
 * backend event loop into a per-chunk database writer.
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
   * Newest stream generation observed per execution. Generations cut over
   * cleanly (never interleave), so arrival order tracks succession. A retry
   * batch whose generation has been superseded must not commit its
   * high-water: the replacement generation's replay already covers those
   * bytes, and a stale ledger row would corrupt the re-adoption truth.
   */
  private readonly latestStreamGenerations = new Map<string, string>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly append: NonNullable<TerminalScrollbackPersistenceOptions["append"]>;
  private readonly clear: NonNullable<TerminalScrollbackPersistenceOptions["clear"]>;
  private readonly markBoundary: NonNullable<TerminalScrollbackPersistenceOptions["markBoundary"]>;
  private readonly flushIntervalMs: number;
  private readonly maxPendingBytes: number;
  private readonly maxPendingBytesPerThread: number;
  private readonly onOverflow: TerminalScrollbackPersistenceOptions["onOverflow"];
  private readonly onStreamCommitted: TerminalScrollbackPersistenceOptions["onStreamCommitted"];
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
      this.pendingBoundaries.delete(event.threadId);
      runRuntimeControlWrite(() => this.clear(event.threadId), event.threadId);
      return;
    }
    if (event.type === "thread-exited") this.flushThread(event.threadId);
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    for (const threadId of [...this.pending.keys()]) this.flushThread(threadId);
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
      const previousBytes = existing.bytes;
      existing.data += data;
      existing.outputLength = outputLength;
      // A surrogate pair can cross output chunks: encoding the halves
      // separately overcounts the combined batch and leaves phantom bytes.
      existing.bytes = Buffer.byteLength(existing.data, "utf8");
      this.pendingBytes += existing.bytes - previousBytes;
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
    if (this.pending.size > 0) this.scheduleFlush();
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

  private flushThread(threadId: string): void {
    let output = this.pending.get(threadId);
    if (!output) return;
    this.pending.delete(threadId);
    this.pendingBytes -= output.bytes;
    if (
      output.streamCommit &&
      this.latestStreamGenerations.get(output.streamCommit.executionGenerationId) !==
        output.streamCommit.streamGenerationId
    ) {
      // Superseded generation: persist the text as history but never commit
      // the stale high-water — see latestStreamGenerations.
      output = { ...output };
      delete output.streamCommit;
    }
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
    if (columnChanges !== undefined || output.streamCommit !== undefined) {
      args.push(columnChanges);
      if (output.streamCommit !== undefined) args.push(output.streamCommit);
    }
    const result = runRuntimeControlWrite(() => this.append(...args), threadId);
    if (result.ok) {
      if (output.streamCommit) {
        try {
          this.onStreamCommitted?.(threadId, output.streamCommit);
        } catch (error) {
          console.error("[db] stream commit hook failed:", error);
        }
      }
      this.flushBoundaries(threadId);
      if (this.pending.size === 0 && this.pendingBoundaries.size === 0 && this.timer) {
        clearTimeout(this.timer);
        this.timer = undefined;
      }
      return;
    }
    // Retain the batch for a backoff retry; the controller owns classification.
    const bytes = output.bytes;
    if (bytes > this.maxPendingBytesPerThread) {
      this.droppedBytes += bytes;
      this.reportOverflow([threadId]);
      return;
    }
    this.pending.set(threadId, output);
    this.pendingBytes += bytes;
    this.scheduleFlush(RETRY_BACKOFF_MS);
  }

  private flushBoundaries(threadId: string): void {
    if (this.pending.has(threadId)) return;
    const boundaries = this.pendingBoundaries.get(threadId);
    if (!boundaries) return;
    while (boundaries.length) {
      const boundary = boundaries[0]!;
      const result = runRuntimeControlWrite(() => this.markBoundary(threadId, boundary), threadId);
      if (!result.ok) {
        this.scheduleFlush(RETRY_BACKOFF_MS);
        return;
      }
      boundaries.shift();
    }
    this.pendingBoundaries.delete(threadId);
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

  private scheduleFlush(delayMs = this.flushIntervalMs): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, delayMs);
    this.timer.unref?.();
  }
}
