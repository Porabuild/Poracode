// Offline oracle for parity and deadline tests. Never imported by a host entry point.
import { vi } from "vitest";
import { fork, type ChildProcess } from "node:child_process";
import type { ScheduledTask } from "@/shared/contracts";
import { cacheImagePreview, readImagePreviewSnapshot } from "../remote/server/imagePreview";
import { getAsyncDatabaseWrites } from "./asyncWrites";
import { decodeDatabaseReadFailure } from "./databaseReadErrors";
import type {
  DatabaseReadArguments,
  DatabaseReadOperation,
  DatabaseReadResult,
} from "./databaseReadOperations";
import {
  DATABASE_READ_WORKER_PROTOCOL_VERSION,
  databaseReadWorkerMessageSchema,
} from "./databaseReadWorkerProtocol.testFixtures";
import { DatabaseReadUnavailableError } from "./databaseReadProtocol";
import type { DbTraySnapshot } from "./projectsThreads";
import * as nativeReads from "./asyncReads";
import type { RustReadWriter } from "./asyncReads";

const READ_WORKERS = 2;
const WARM_READ_WORKERS = 1;
// Bursts get both workers; once reads go quiet, all idle workers retire.
const IDLE_READ_WORKERS = 0;
const IDLE_WORKER_RETIREMENT_MS = 60_000;
const MAX_READS = 64;
// Complete or cancel before the runtime fence's five-second maximum hold.
const READ_DEADLINE_MS = 4_000;

interface ReadJob {
  readonly id: number;
  readonly operation: DatabaseReadOperation;
  readonly args: unknown[];
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: unknown) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface ReadSlot {
  readonly worker: ChildProcess;
  ready: boolean;
  job: ReadJob | null;
}

/** Bounded worker pool: a slow query never occupies the host event loop. */
export class AsyncDatabaseReads {
  private readonly slots = new Set<ReadSlot>();
  private readonly queued: ReadJob[] = [];
  private readonly terminating = new Set<Promise<void>>();
  private nextId = 0;
  private closed = false;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly dbPath: string,
    private readonly workerPath: string,
    private readonly imagePreviews = false,
    private readonly idleRetirementMs = IDLE_WORKER_RETIREMENT_MS,
    private readonly resolveRustWriter: () => RustReadWriter | null = getAsyncDatabaseWrites,
  ) {}

  read<K extends DatabaseReadOperation>(
    operation: K,
    args: DatabaseReadArguments<K>,
  ): Promise<DatabaseReadResult<K>> {
    if (this.closed) {
      return Promise.reject(
        new DatabaseReadUnavailableError("Database read capacity is unavailable. Retry shortly."),
      );
    }
    const owner = this.resolveRustWriter();
    return owner?.isReady
      ? nativeReads.readThroughRustWriter(owner, operation, args, this.imagePreviews)
      : this.readThroughWorker(operation, args);
  }

  private readThroughWorker<K extends DatabaseReadOperation>(
    operation: K,
    args: DatabaseReadArguments<K>,
  ): Promise<DatabaseReadResult<K>> {
    if (this.closed) {
      return Promise.reject(
        new DatabaseReadUnavailableError("Database read capacity is unavailable. Retry shortly."),
      );
    }
    if (this.queued.length + [...this.slots].filter((slot) => slot.job).length >= MAX_READS) {
      return Promise.reject(
        new DatabaseReadUnavailableError("Database read capacity is unavailable. Retry shortly."),
      );
    }
    this.noteActivity();
    return new Promise<DatabaseReadResult<K>>((resolve, reject) => {
      const id = ++this.nextId;
      const timer = setTimeout(() => this.expire(id), READ_DEADLINE_MS);
      this.queued.push({
        id,
        operation,
        args,
        resolve: (value) => resolve(value as DatabaseReadResult<K>),
        reject,
        timer,
      });
      this.dispatch();
    });
  }

  /** Tray projection through the Rust writer; direct owner read when absent. */
  readTraySnapshot(directRead: () => DbTraySnapshot): Promise<DbTraySnapshot> {
    return this.readRustOrDirect("read_tray_snapshot", {}, directRead);
  }

  /** Schedule list through the Rust writer; direct owner read when absent. */
  readSchedules(directRead: () => ScheduledTask[]): Promise<ScheduledTask[]> {
    return this.readRustOrDirect("read_schedules", {}, directRead);
  }

  private readRustOrDirect<T>(
    op: string,
    params: Record<string, unknown>,
    directRead: () => T,
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(new DatabaseReadUnavailableError("Database reader is closing."));
    }
    const writer = this.resolveRustWriter();
    return writer?.isReady
      ? Promise.resolve().then(() => writer.executeOp<T>(op, params))
      : Promise.resolve().then(directRead);
  }

  private dispatch(): void {
    if (this.closed) return;
    for (const slot of this.slots) {
      if (!slot.ready || slot.job || this.queued.length === 0) continue;
      slot.job = this.queued.shift()!;
      slot.worker.ref();
      slot.worker.channel?.ref();
      try {
        slot.worker.send({
          version: DATABASE_READ_WORKER_PROTOCOL_VERSION,
          id: slot.job.id,
          operation: slot.job.operation,
          args: slot.job.args,
          ...(this.imagePreviews &&
          (slot.job.operation === "boundedSnapshot" || slot.job.operation === "boundedItems")
            ? {
                imagePreviews: readImagePreviewSnapshot(
                  slot.job.operation === "boundedSnapshot"
                    ? (slot.job.args[0] as string)
                    : (slot.job.args[0] as { threadId: string }).threadId,
                ),
              }
            : {}),
        });
      } catch (error) {
        this.failSlot(slot, error);
      }
    }
    while (
      this.queued.length > [...this.slots].filter((candidate) => !candidate.ready).length &&
      this.slots.size + this.terminating.size < READ_WORKERS
    ) {
      if (!this.spawnWorker()) return;
    }
  }

  /**
   * Start one worker before the first read needs it. A worker is a forked
   * process that loads SQLite and opens the database, which took ~250 ms on
   * Windows, so the first catalog read after launch would otherwise wait.
   */
  warm(): void {
    // A ready Rust writer serves the catalog/state reads that warm exists for.
    if (this.resolveRustWriter()?.isReady) return;
    while (!this.closed && this.slots.size + this.terminating.size < WARM_READ_WORKERS) {
      if (!this.spawnWorker()) return;
    }
  }

  private spawnWorker(): boolean {
    let worker: ChildProcess;
    try {
      worker = fork(this.workerPath, [], {
        execArgv: [],
        serialization: "advanced",
        stdio: ["ignore", "ignore", "ignore", "ipc"],
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      });
    } catch (error) {
      this.rejectQueued(error);
      return false;
    }
    const slot: ReadSlot = { worker, ready: false, job: null };
    this.slots.add(slot);
    worker.on("message", (message: unknown) => this.receive(slot, message));
    worker.on("error", () =>
      this.failSlot(
        slot,
        new DatabaseReadUnavailableError("Database read worker is unavailable. Retry shortly."),
      ),
    );
    worker.on("close", (code) => {
      if (this.slots.has(slot))
        this.failSlot(
          slot,
          new DatabaseReadUnavailableError(`Database read worker exited (${code}).`),
        );
    });
    worker.send({
      kind: "initialize",
      version: DATABASE_READ_WORKER_PROTOCOL_VERSION,
      dbPath: this.dbPath,
      imagePreviews: this.imagePreviews,
    });
    return true;
  }

  private receive(slot: ReadSlot, frame: unknown): void {
    if (!this.slots.has(slot)) return;
    const parsed = databaseReadWorkerMessageSchema.safeParse(frame);
    if (!parsed.success) {
      this.failSlot(
        slot,
        new DatabaseReadUnavailableError("Database read worker protocol is incompatible."),
      );
      return;
    }
    const message = parsed.data;
    if (message.kind === "image-preview") {
      if (!this.imagePreviews || !slot.ready) {
        this.failSlot(slot, new DatabaseReadUnavailableError("Unexpected image preview."));
        return;
      }
      cacheImagePreview(message.entry);
      return;
    }
    if (message.kind === "ready") {
      if (slot.ready) {
        this.failSlot(
          slot,
          new DatabaseReadUnavailableError("Database read worker repeated its handshake."),
        );
        return;
      }
      slot.ready = true;
      slot.worker.unref();
      slot.worker.channel?.unref();
      this.dispatch();
      this.noteActivity();
      return;
    }
    const job = slot.job;
    if (!job || message.id !== job.id) {
      this.failSlot(
        slot,
        new DatabaseReadUnavailableError("Database read worker returned an unexpected response."),
      );
      return;
    }
    slot.job = null;
    clearTimeout(job.timer);
    slot.worker.unref();
    slot.worker.channel?.unref();
    if (message.kind === "result") job.resolve(message.value);
    else {
      job.reject(decodeDatabaseReadFailure(message.error));
    }
    this.dispatch();
    this.noteActivity();
  }

  /** Each forked worker holds its own runtime and SQLite cache; idle extras leave. */
  private noteActivity(): void {
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    if (this.closed || this.slots.size <= IDLE_READ_WORKERS) return;
    this.idleTimer = setTimeout(() => this.retireIdleWorkers(), this.idleRetirementMs);
    this.idleTimer.unref();
  }

  private retireIdleWorkers(): void {
    this.idleTimer = undefined;
    if (this.closed || this.queued.length > 0) return;
    for (const slot of [...this.slots]) {
      if (this.slots.size <= IDLE_READ_WORKERS) return;
      if (!slot.ready || slot.job) continue;
      this.slots.delete(slot);
      this.terminate(slot);
    }
  }

  private expire(id: number): void {
    const error = new DatabaseReadUnavailableError(
      "Database read deadline elapsed. Retry shortly.",
    );
    const index = this.queued.findIndex((job) => job.id === id);
    if (index !== -1) {
      this.queued.splice(index, 1)[0]!.reject(error);
      if (this.queued.length === 0) {
        for (const slot of [...this.slots]) if (!slot.ready) this.failSlot(slot, error);
      }
      return;
    }
    const slot = [...this.slots].find((candidate) => candidate.job?.id === id);
    if (slot) this.failSlot(slot, error);
  }

  private failSlot(slot: ReadSlot, error: unknown): void {
    if (!this.slots.delete(slot)) return;
    if (slot.job) {
      clearTimeout(slot.job.timer);
      slot.job.reject(error);
      slot.job = null;
    } else {
      // Startup failed. Settle queued callers rather than continually respawning.
      this.rejectQueued(error);
    }
    this.terminate(slot);
  }

  private terminate(slot: ReadSlot): void {
    // OS process retirement interrupts native sqlite3_step as well as JS.
    // Worker.terminate() alone cannot provide that deadline guarantee.
    const termination =
      slot.worker.exitCode !== null || slot.worker.signalCode !== null
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            slot.worker.once("close", () => resolve());
            slot.worker.kill("SIGKILL");
          });
    this.terminating.add(termination);
    void termination.finally(() => {
      this.terminating.delete(termination);
      this.dispatch();
    });
  }

  private rejectQueued(error: unknown): void {
    for (const job of this.queued.splice(0)) {
      clearTimeout(job.timer);
      job.reject(error);
    }
  }

  get hasPendingReads(): boolean {
    return (
      this.queued.length > 0 ||
      [...this.slots].some((slot) => slot.job !== null) ||
      this.terminating.size > 0
    );
  }

  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.idleTimer);
    const error = new DatabaseReadUnavailableError("Database reader is closing.");
    this.rejectQueued(error);
    for (const slot of [...this.slots]) this.failSlot(slot, error);
    await Promise.all(this.terminating);
  }
}

let closePool: (() => Promise<void>) | undefined;

export function enableAsyncDatabaseReads(dbPath: string, workerPath: string): void {
  if (closePool) throw new Error("Database reader is already initialized.");
  const pool = new AsyncDatabaseReads(dbPath, workerPath);
  const direct = nativeReads.readDatabaseAsync;
  function readFixture<K extends DatabaseReadOperation>(
    operation: K,
    args: DatabaseReadArguments<K>,
  ): Promise<DatabaseReadResult<K>> {
    return operation === "state" ? direct<K>(operation, args) : pool.read<K>(operation, args);
  }
  const spy = vi.spyOn(nativeReads, "readDatabaseAsync").mockImplementation(readFixture);
  closePool = async () => {
    spy.mockRestore();
    await pool.close();
  };
}

export async function closeAsyncDatabaseReads(): Promise<void> {
  const close = closePool;
  closePool = undefined;
  await close?.();
}
