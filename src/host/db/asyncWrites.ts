import { ActivityIndex, type ActivityPatch } from "./activity";
import { usageTimes } from "./runtimeUsageClock";
import { writerResponseLines } from "./writerResponseLines";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { RuntimeEvent } from "@/shared/contracts";
import { extractAdmittedBatchOriginTuples } from "@/shared/runtimePayloadOriginProtocol";
import { bumpProfileDataGeneration } from "./profileConnection";
import { notifyRuntimeItemsCommitted } from "./runtimeItemCommitListeners";
import type { RuntimeWriteBatch } from "./runtimeWriteQueue";
import type { SerializedStorageError } from "./databaseWriteProtocol";
import { tryResolveHostDbWriterBinary } from "./rustWriter";

export type AsyncBatchWriteOutcome =
  | { readonly kind: "committed" }
  | { readonly kind: "rolled-back"; readonly error: Error }
  | { readonly kind: "thrown"; readonly error: Error };

function reviveStorageError(serialized: SerializedStorageError): Error {
  const error = new Error(serialized.message) as Error & { code?: string };
  if (serialized.name) error.name = serialized.name;
  if (serialized.code) error.code = serialized.code;
  return error;
}

function readSerializedError(value: unknown): SerializedStorageError {
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.message === "string") {
      return {
        message: record.message,
        ...(typeof record.name === "string" ? { name: record.name } : {}),
        ...(typeof record.code === "string" ? { code: record.code } : {}),
      };
    }
  }
  return { message: "Database writer failed." };
}

function noteCommittedHostSideEffects(
  batches: readonly RuntimeWriteBatch[],
  result: Record<string, unknown>,
): void {
  const failed = result.usageFailed === true;
  if (failed)
    console.warn("[backend] Runtime counters could not be recorded. The transcript was committed.");
  let hasUsageSpent = result.usageRecorded === true;
  for (const batch of batches) {
    notifyRuntimeItemsCommitted(batch.threadId, batch.events);
    if (!hasUsageSpent && batch.events.some((event) => event.type === "usage.spent")) {
      hasUsageSpent = true;
    }
  }
  if (hasUsageSpent) bumpProfileDataGeneration();
}

type WriterJobKind =
  | "write-batches"
  | "write-single"
  | "ping"
  | "shutdown"
  // Any other value is a read-only op forwarded by `executeOp`. Only the
  // write kinds own custody; a read's receipt is not a write commitment.
  | (string & {});

interface WriterResponse {
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: SerializedStorageError;
}

interface PendingJob {
  readonly snapshotReady?: () => void;
  readonly kind: WriterJobKind;
  readonly settled: Promise<void>;
  readonly resolve: (response: WriterResponse) => void;
  readonly reject: (error: Error) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The response a pending job expects. A shape mismatch is a protocol failure:
 * the write's outcome is unconfirmed, so write jobs stay reserved (never
 * settled) exactly as they did when the outcome arrived over a worker port.
 */
function matchesExpectedResponse(kind: WriterJobKind, response: WriterResponse): boolean {
  if (!response.ok) return true;
  const result = response.result;
  switch (kind) {
    case "ping":
      return isRecord(result) && result.pong === true;
    case "shutdown":
      return true;
    case "write-batches":
      return (
        isRecord(result) &&
        (result.outcome === "committed" ||
          result.outcome === "rolled-back" ||
          result.outcome === "thrown")
      );
    case "write-single":
      return isRecord(result) && (result.outcome === "committed" || result.outcome === "failed");
    default:
      // Read-only ops (`executeOp`) answer with op-specific shapes and own no
      // write custody, so any successful receipt is accepted.
      return true;
  }
}

export class AsyncDatabaseWrites {
  private child: ChildProcessWithoutNullStreams | null = null;
  private ready = false;
  private closing = false;
  private closePromise: Promise<void> | null = null;
  private nextId = 1;
  private stderrTail = "";
  private exitPromise: Promise<void> = Promise.resolve();
  private readonly pending = new Map<number, PendingJob>();
  private readonly workerFailure = Promise.withResolvers<Error>();

  activity: ActivityIndex | undefined;
  private startup: Promise<void> | undefined;

  constructor(
    private readonly dbPath: string,
    private readonly binaryPathOverride?: string,
    private readonly managedArgs?: string[],
    readonly imagePreviews = false,
    private readonly admittedChild?: ChildProcessWithoutNullStreams,
  ) {
    this.spawn();
  }

  async waitUntilReady(): Promise<void> {
    if (!this.startup) throw new Error("Native host could not be started.");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.startup,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Native host startup timed out.")), 120_000);
        }),
      ]);
      if (!this.isReady) throw new Error("Native host refused startup. " + this.stderrTail.trim());
    } finally {
      clearTimeout(timer);
    }
  }

  get managedRoot(): string | undefined {
    return this.managedArgs?.[1];
  }

  get required(): boolean {
    return this.managedArgs !== undefined;
  }

  get isReady(): boolean {
    return !this.closing && this.child !== null && this.ready;
  }

  async writeBatches(batches: readonly RuntimeWriteBatch[]): Promise<AsyncBatchWriteOutcome> {
    if (!this.isReady) {
      return { kind: "thrown", error: new Error("Async database writer is not ready.") };
    }
    const wireBatches: RuntimeWriteBatch[] = batches.map((batch) => ({
      threadId: batch.threadId,
      events: batch.events,
    }));
    const origins = extractAdmittedBatchOriginTuples(wireBatches);
    const times = wireBatches.map((batch) => usageTimes(batch.events));
    const response = await this.request(
      "apply_runtime_event_batches",
      {
        batches: wireBatches,
        ...(times.some(Boolean) ? { usageTimes: times } : {}),
        ...(origins.length > 0 ? { origins } : {}),
      },
      "write-batches",
    );
    if (!response.ok) {
      return { kind: "thrown", error: reviveStorageError(response.error!) };
    }
    const result = response.result as Record<string, unknown>;
    if (result.outcome === "committed") {
      noteCommittedHostSideEffects(batches, result);
      return { kind: "committed" };
    }
    if (result.outcome === "rolled-back") {
      return { kind: "rolled-back", error: reviveStorageError(readSerializedError(result.error)) };
    }
    return { kind: "thrown", error: reviveStorageError(readSerializedError(result.error)) };
  }

  async writeSingle(threadId: string, events: readonly RuntimeEvent[]): Promise<void> {
    if (events.length === 0) return;
    if (!this.isReady) {
      throw new Error("Async database writer is not ready.");
    }
    const origins = extractAdmittedBatchOriginTuples([{ events }]);
    const response = await this.request(
      "apply_thread_runtime_events",
      {
        threadId,
        events,
        ...(usageTimes(events) ? { usageTimes: [usageTimes(events)] } : {}),
        ...(origins.length > 0 ? { origins } : {}),
      },
      "write-single",
    );
    if (!response.ok) {
      throw reviveStorageError(response.error!);
    }
    const result = response.result as Record<string, unknown>;
    if (result.outcome === "failed") {
      throw reviveStorageError(readSerializedError(result.error));
    }
    if (result.outcome !== "committed") {
      throw new Error("Unexpected response from database writer.");
    }
    noteCommittedHostSideEffects([{ threadId, events }], result);
  }

  /**
   * Invoke any `poracode-hostdb-writer --serve` op. Read-only ops own no write
   * custody, so a failed read rejects only this promise and leaves posted
   * writes reserved for their receipts.
   */
  async executeOp<T>(
    op: string,
    params: Record<string, unknown>,
    onLostReply?: (cause: unknown) => Error,
  ): Promise<T> {
    if (!this.isReady) {
      throw new Error("Async database writer is not ready.");
    }
    // A transport failure loses the outcome. A native refusal below
    // retains its original error and retry policy.
    const response = await this.request(op, params, op).catch((cause: unknown) => {
      throw onLostReply ? onLostReply(cause) : cause;
    });
    if (!response.ok) {
      throw reviveStorageError(response.error!);
    }
    return response.result as T;
  }

  async stageThreadTransfer(
    threadId: string,
    itemsGzipPath: string,
    snapshotReady: () => void,
  ): Promise<unknown> {
    if (!this.isReady || !this.required)
      throw new Error("Transfer requires the managed native writer.");
    const response = await this.request(
      "stage_thread_transfer",
      { threadId, itemsGzipPath },
      "stage_thread_transfer",
      snapshotReady,
    );
    if (!response.ok) throw reviveStorageError(response.error!);
    return response.result;
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.closePromise = this.performClose();
    return this.closePromise;
  }

  // Only a receipt releases write custody. A failed child leaves queue
  // reservations intact, but shutdown must surface that failure to the owner.
  joinDrain<T>(work: Promise<T>): Promise<T> {
    return Promise.race([
      work,
      this.workerFailure.promise.then((error) => {
        throw error;
      }),
    ]);
  }

  private async performClose(): Promise<void> {
    if (this.pending.size > 0) {
      await this.joinDrain(Promise.all([...this.pending.values()].map((job) => job.settled)));
    }
    // Let queue callers acknowledge even a receipt received just before close.
    await new Promise<void>((resolve) => setImmediate(resolve));

    const child = this.child;
    if (!child) return;
    let shutdownFailed = false;
    try {
      await this.request("shutdown", {}, "shutdown");
    } catch {
      shutdownFailed = true;
    } finally {
      this.child = null;
      this.ready = false;
      // With early admission, the storage receipt confirms SQLite has closed.
      // The profile owner must retain both locks until service cleanup joins.
      if (!this.admittedChild || shutdownFailed) await this.drainChildExit(child, shutdownFailed);
    }
  }

  terminateSync(): void {
    if (this.admittedChild) throw new Error("Join managed storage before closing its database.");
    if (this.pending.size > 0) {
      throw new Error("Async database writes must join before closing SQLite.");
    }
    this.closing = true;
    const child = this.child;
    this.child = null;
    this.ready = false;
    if (child) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }

  private spawn(): void {
    const binary = this.binaryPathOverride ?? tryResolveHostDbWriterBinary();
    if (!binary) {
      console.error(
        "Async database writer binary not found; writes will fail until a writer is staged. " +
          "Set PORACODE_HOSTDB_WRITER_BIN or stage poracode-hostdb-writer via prepare:hostdb-writer.",
      );
      return;
    }
    let child: ChildProcessWithoutNullStreams;
    try {
      child =
        this.admittedChild ??
        spawn(binary, this.managedArgs ?? ["--serve", "--database", this.dbPath], {
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });
    } catch (error) {
      console.error(
        `Async database writer failed to start (${binary}): ${error instanceof Error ? error.message : String(error)}`,
      );
      this.child = null;
      this.ready = false;
      return;
    }
    this.child = child;
    this.exitPromise = new Promise<void>((resolveExit) => {
      child.once("exit", (code) => {
        resolveExit();
        if (this.child === child) {
          this.child = null;
          this.failWorker(new Error(`Database writer exited (${String(code)}).`));
        }
      });
    });
    child.on("error", (error) => {
      if (this.child === child) {
        this.failWorker(error instanceof Error ? error : new Error(String(error)));
      }
    });
    child.stdin.on("error", (error) => {
      if (this.child === child) {
        this.failWorker(error instanceof Error ? error : new Error(String(error)));
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      // Once admitted, hostd also carries supervisor diagnostics. Keep them
      // out of database failures and preserve the existing parent log stream.
      if (this.required && this.ready) process.stderr.write(chunk);
      else this.stderrTail = (this.stderrTail + chunk).slice(-8192);
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on(
      "data",
      writerResponseLines((line) => this.handleLine(line)),
    );
    this.updateRef();
    this.startup = this.request("ping", this.required ? { activityVersion: 2 } : {}, "ping")
      .then((response) => {
        if (this.child === child && response.ok) {
          this.ready = true;
        }
      })
      .catch(() => {
        this.ready = false;
      });
  }

  async abortStartup(): Promise<void> {
    this.closing = true;
    const child = this.child;
    this.child = null;
    if (child) await this.drainChildExit(child, true);
  }

  private handleLine(line: string): void {
    let parsed: {
      activity?: ActivityPatch;
      snapshotReady?: unknown;
      id?: unknown;
      ok?: unknown;
      result?: unknown;
      error?: { code?: unknown; message?: unknown; name?: unknown };
    };
    try {
      parsed = JSON.parse(line) as typeof parsed;
    } catch {
      return;
    }
    if (typeof parsed.id !== "number") return;
    const job = this.pending.get(parsed.id);
    if (!job) return;
    if (parsed.snapshotReady === true && job.snapshotReady) {
      // An intermediate frame releases the source fence. Keep the request
      // and child alive until the file has been flushed and closed.
      job.snapshotReady();
      return;
    }
    const response: WriterResponse =
      parsed.ok === true
        ? { ok: true, result: parsed.result ?? null }
        : {
            ok: false,
            error: {
              message:
                typeof parsed.error?.message === "string"
                  ? parsed.error.message
                  : "Database writer request failed.",
              ...(typeof parsed.error?.name === "string" ? { name: parsed.error.name } : {}),
              ...(typeof parsed.error?.code === "string" ? { code: parsed.error.code } : {}),
            },
          };
    if (!matchesExpectedResponse(job.kind, response)) {
      // The receipt cannot be trusted: keep write custody reserved.
      this.failWorker(new Error("Unexpected response from database writer."));
      return;
    }
    if (this.required && parsed.activity) {
      try {
        if (job.kind === "ping") this.activity = new ActivityIndex(parsed.activity);
        else this.activity?.apply(parsed.activity);
      } catch {
        this.failWorker(new Error("Invalid native activity projection."));
        return;
      }
    }
    if (job.kind === "ping" && response.ok && this.required && !this.activity) {
      this.failWorker(new Error("Native host does not support activity projection."));
      return;
    }
    this.pending.delete(parsed.id);
    this.updateRef();
    job.resolve(response);
  }

  private request(
    op: string,
    params: Record<string, unknown>,
    kind: WriterJobKind,
    snapshotReady?: () => void,
  ): Promise<WriterResponse> {
    const child = this.child;
    if (!child) {
      return Promise.reject(new Error("Async database writer is unavailable."));
    }
    const id = this.nextId++;
    return new Promise<WriterResponse>((resolve, reject) => {
      const settled = Promise.withResolvers<void>();
      this.pending.set(id, {
        kind,
        ...(snapshotReady ? { snapshotReady } : {}),
        settled: settled.promise,
        resolve: (response) => {
          resolve(response);
          settled.resolve();
        },
        reject: (error) => {
          reject(error);
          settled.resolve();
        },
      });
      this.updateRef();
      try {
        child.stdin.write(`${JSON.stringify({ id, op, params })}\n`, (error) => {
          if (error) {
            const job = this.pending.get(id);
            if (job) {
              this.pending.delete(id);
              this.updateRef();
              job.reject(error instanceof Error ? error : new Error(String(error)));
            }
          }
        });
      } catch (error) {
        this.pending.delete(id);
        this.updateRef();
        settled.resolve();
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private raceChildExit(timeoutMs: number): Promise<boolean> {
    return new Promise<boolean>((resolveRace) => {
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        resolveRace(false);
      }, timeoutMs);
      void this.exitPromise.then(() => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolveRace(true);
      });
    });
  }

  private async drainChildExit(
    child: ChildProcessWithoutNullStreams,
    force: boolean,
  ): Promise<void> {
    if (force) {
      try {
        // A managed owner drains through group SIGTERM. EOF tells it the
        // launcher has no more requests, including after a failed startup.
        if (this.managedArgs) child.stdin.end();
        else child.kill("SIGTERM");
      } catch {
        // Already gone.
      }
    }
    if (await this.raceChildExit(5_000)) return;
    try {
      child.kill("SIGKILL");
    } catch {
      // Already gone.
    }
    await this.raceChildExit(1_000);
  }

  private updateRef(): void {
    if (!this.child) return;
    if (this.pending.size > 0) this.child.ref();
    else this.child.unref();
  }

  private failWorker(error: Error): void {
    this.ready = false;
    const stderrTail = this.stderrTail.trim();
    this.workerFailure.resolve(
      new Error(
        `Database write worker failed; outstanding write outcomes are unconfirmed.${stderrTail ? ` Writer stderr (tail): ${stderrTail}` : ""}`,
        {
          cause: error,
        },
      ),
    );
    for (const [id, job] of this.pending) {
      // Posted writes keep their queue reservations: replay could duplicate a
      // COMMIT whose receipt was lost. A ping/shutdown owns no canonical data.
      if (job.kind === "write-batches" || job.kind === "write-single") continue;
      this.pending.delete(id);
      job.reject(error);
    }
  }
}

let currentWrites: AsyncDatabaseWrites | null = null;

export function enableAsyncDatabaseWrites(
  dbPath: string,
  binaryPathOverride?: string,
): AsyncDatabaseWrites {
  if (currentWrites) {
    currentWrites.terminateSync();
    currentWrites = null;
  }
  currentWrites = new AsyncDatabaseWrites(dbPath, binaryPathOverride);
  return currentWrites;
}

/** Publish the native owner only after it has acquired custody, migrated and answered ping. */
export async function startManagedDatabase(
  dbPath: string,
  binary: string,
  args: string[],
  imagePreviews = false,
  admittedChild?: ChildProcessWithoutNullStreams,
): Promise<void> {
  if (currentWrites) throw new Error("A database writer is already active.");
  const writer = new AsyncDatabaseWrites(dbPath, binary, args, imagePreviews, admittedChild);
  currentWrites = writer;
  try {
    await writer.waitUntilReady();
  } catch (error) {
    await writer.abortStartup();
    if (currentWrites === writer) currentWrites = null;
    throw error;
  }
}

export function getAsyncDatabaseWrites(): AsyncDatabaseWrites | null {
  if (currentWrites?.required && !currentWrites.isReady)
    throw new Error("Native host unavailable. Refusing to switch database writers.");
  return currentWrites?.isReady ? currentWrites : null;
}

export function isAsyncDatabaseWritesReady(): boolean {
  return getAsyncDatabaseWrites() !== null;
}

export function releaseAsyncDatabaseWritesSync(): void {
  if (!currentWrites) return;
  const writer = currentWrites;
  writer.terminateSync();
  currentWrites = null;
}

export async function closeAsyncDatabaseWrites(): Promise<void> {
  if (!currentWrites) return;
  const writer = currentWrites;
  await writer.close();
  if (currentWrites === writer) currentWrites = null;
}
