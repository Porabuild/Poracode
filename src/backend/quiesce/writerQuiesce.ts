/**
 * Phase-5 rehearsal quiesce: stop every writer, drain every bounded queue,
 * checkpoint, close SQLite, and prove the profile is safe to hand to a probe.
 *
 * This is not a live writer transfer and it does not grant custody to Rust.
 * It is the reusable "source side" of the future handoff fence, extracted from
 * the shutdown ordering BackendHostCore already performs so the rehearsal and
 * the eventual handoff share one implementation instead of a copy.
 */
import { existsSync } from "node:fs";
import { getSqlite } from "@/host/db/connection";
import { closeAsyncDatabaseReads } from "@/host/db/asyncReads";
import { closeAsyncDatabaseWrites, getAsyncDatabaseWrites } from "@/host/db/asyncWrites";
import {
  getRuntimePersistenceShutdownReport,
  hasPendingRuntimeWrites,
  pendingRuntimeThreadIds,
  runtimePersistenceController,
} from "@/host/db/runtimePersistenceRuntime";
import type { RuntimeShutdownReport } from "@/host/db/runtimePersistenceTypes";

export const WRITER_QUIESCE_SIDECAR_SUFFIXES = ["-wal", "-shm", "-journal"] as const;

export interface WriterQuiesceEvidence {
  readonly checkpointed: boolean;
  readonly writersClosed: boolean;
  readonly readersClosed: boolean;
  readonly runtimeQueueEmpty: boolean;
  readonly controlQueueEmpty: boolean;
  readonly sidecarsAbsent: boolean;
}

export interface WriterQuiesceResult {
  readonly state: "quiesced";
  readonly databasePath: string;
  readonly shutdown: RuntimeShutdownReport;
  readonly evidence: WriterQuiesceEvidence;
  readonly sidecars: readonly string[];
}

export interface WriterQuiescePort {
  /** Stop new commands/events before touching any producer. */
  closeAdmission(): void | Promise<void>;
  /** Stop timers, schedulers, pollers and background workers. */
  stopBackgroundServices(): void | Promise<void>;
  /** Join supervisor/agent event producers. */
  retireProducers(): void | Promise<void>;
  /** Flush scrollback, usage and any process-local buffers. */
  flushPersistence(): void | Promise<void>;
  /** Defaults to the process-wide async write worker close. */
  closeAsyncWriters?(): Promise<void>;
  /** Defaults to the process-wide async read pool close. */
  closeAsyncReaders?(): Promise<void>;
  /** Must run the database's documented before-close hook path. */
  closeDatabase(): void;
}

export interface WriterQuiesceOptions {
  readonly databasePath: string;
}

export class WriterQuiesceRefusedError extends Error {
  readonly code = "WRITER_QUIESCE_REFUSED";
  constructor(
    message: string,
    readonly detail?: string,
  ) {
    super(message);
    this.name = "WriterQuiesceRefusedError";
  }
}

/**
 * The admission gate every quiesce-aware writer must consult. It is closed
 * synchronously before any asynchronous drain begins, so a write attempted
 * during quiesce fails with a typed, loud error rather than racing the close.
 */
export class WriteAdmissionGate {
  private state: "open" | "closing" | "quiesced" = "open";

  close(): void {
    if (this.state === "open") this.state = "closing";
  }

  markQuiesced(): void {
    this.state = "quiesced";
  }

  get status(): "open" | "closing" | "quiesced" {
    return this.state;
  }

  get isOpen(): boolean {
    return this.state === "open";
  }

  assertOpen(operation = "write"): void {
    if (this.state !== "open") {
      throw new WriterQuiesceRefusedError(
        `Refusing ${operation}: the host writer is ${this.state}.`,
        `admission=${this.state}`,
      );
    }
  }
}

function databaseSidecars(databasePath: string): string[] {
  return WRITER_QUIESCE_SIDECAR_SUFFIXES.filter((suffix) =>
    existsSync(`${databasePath}${suffix}`),
  ).map((suffix) => `${databasePath}${suffix}`);
}

function assertDatabaseClosed(): void {
  try {
    getSqlite();
  } catch {
    return;
  }
  throw new WriterQuiesceRefusedError(
    "Refusing quiesce completion: SQLite still has an open handle.",
  );
}

/**
 * Orchestrate the source side of a handoff. Each step is explicit and ordered;
 * a failure leaves the handle open when SQLite's before-close contract refuses
 * the drain, exactly like process shutdown.
 */
export class WriterQuiesceController {
  readonly admission = new WriteAdmissionGate();
  private quiescing: Promise<WriterQuiesceResult> | null = null;

  constructor(
    private readonly port: WriterQuiescePort,
    private readonly options: WriterQuiesceOptions,
  ) {}

  quiesce(): Promise<WriterQuiesceResult> {
    if (!this.quiescing) this.quiescing = this.performQuiesce();
    return this.quiescing;
  }

  private async performQuiesce(): Promise<WriterQuiesceResult> {
    this.admission.close();
    await this.port.closeAdmission();
    await this.port.stopBackgroundServices();
    await this.port.retireProducers();
    await this.port.flushPersistence();

    const shutdown = runtimePersistenceController.shutdown();
    if (shutdown.kind === "incomplete") {
      throw new WriterQuiesceRefusedError(
        "Refusing quiesce: accepted runtime events remain uncommitted.",
        shutdown.message,
      );
    }
    const controlOperations = runtimePersistenceController.pendingControlOperations();
    if (controlOperations !== 0) {
      throw new WriterQuiesceRefusedError(
        `Refusing quiesce: ${controlOperations} control-operation retries remain queued.`,
      );
    }
    runtimePersistenceController.finalizeDurableGapClose();

    await (this.port.closeAsyncWriters ?? closeAsyncDatabaseWrites)();
    await (this.port.closeAsyncReaders ?? closeAsyncDatabaseReads)();
    if (getAsyncDatabaseWrites() !== null) {
      throw new WriterQuiesceRefusedError(
        "Refusing quiesce: the async database writer is still ready.",
      );
    }
    if (hasPendingRuntimeWrites()) {
      throw new WriterQuiesceRefusedError(
        "Refusing quiesce: runtime writes remain pending after the drain.",
      );
    }
    const pendingThreads = pendingRuntimeThreadIds();
    if (pendingThreads.length > 0) {
      throw new WriterQuiesceRefusedError(
        `Refusing quiesce: runtime writes remain pending for ${pendingThreads.length} thread(s).`,
        pendingThreads.join(", "),
      );
    }

    this.port.closeDatabase();
    assertDatabaseClosed();

    const sidecars = databaseSidecars(this.options.databasePath);
    if (sidecars.length > 0) {
      throw new WriterQuiesceRefusedError(
        "Refusing quiesce: SQLite sidecars remain after close.",
        sidecars.join(", "),
      );
    }
    this.admission.markQuiesced();
    const evidence: WriterQuiesceEvidence = {
      checkpointed: true,
      writersClosed: true,
      readersClosed: true,
      runtimeQueueEmpty: true,
      controlQueueEmpty: true,
      sidecarsAbsent: true,
    };
    return {
      state: "quiesced",
      databasePath: this.options.databasePath,
      shutdown,
      evidence,
      sidecars,
    };
  }

  /** Last drain report, including a failed close, for diagnostics. */
  getShutdownReport(): RuntimeShutdownReport | null {
    return getRuntimePersistenceShutdownReport();
  }
}
