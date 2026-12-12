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
  DatabaseReadUnavailableError,
  databaseReadWorkerMessageSchema,
} from "./databaseReadProtocol";
import type { DbTraySnapshot } from "./projectsThreads";

const READ_WORKERS = 2;
const WARM_READ_WORKERS = 1;
// Bursts get both workers; once reads go quiet, all idle workers retire.
const IDLE_READ_WORKERS = 0;
const IDLE_WORKER_RETIREMENT_MS = 60_000;
const MAX_READS = 64;
// Complete or cancel before the runtime fence's five-second maximum hold.
const READ_DEADLINE_MS = 4_000;

/**
 * The narrow Rust-writer surface a read needs. The live writer child owns the
 * same database connection and serializes reads and writes, so a catalog read
 * served here never boots a second 53 MB Node read-worker process.
 */
export interface RustReadWriter {
  readonly isReady: boolean;
  executeOp<T>(op: string, params: Record<string, unknown>): Promise<T>;
}

interface RustReadRoute {
  readonly op: string;
  readonly params: (args: readonly unknown[]) => Record<string, unknown>;
  readonly decode?: (result: unknown, args: readonly unknown[]) => unknown;
  /**
   * The reader refuses provider-owned payload projections it cannot reproduce
   * (payload origins, externalized inline images) with this marker so the read
   * falls back to the Node worker instead of returning a wrong payload.
   */
  readonly fallbackToWorker?: boolean;
}

const RUST_READ_FALLBACK_KEY = "$poracodeRustReadFallback";
const RUST_READ_CURSOR_ERROR_KEY = "$poracodeCursorError";

function rustReadFallbackReason(result: unknown): string | null {
  if (typeof result !== "object" || result === null || Array.isArray(result)) return null;
  const reason = (result as Record<string, unknown>)[RUST_READ_FALLBACK_KEY];
  return typeof reason === "string" ? reason : null;
}

/**
 * The reader owns conversation-search cursor validation; a mismatched cursor
 * comes back as a marker so the typed error keeps its class contract.
 */
function decodeConversationSearchResult(result: unknown): unknown {
  if (typeof result === "object" && result !== null && !Array.isArray(result)) {
    const message = (result as Record<string, unknown>)[RUST_READ_CURSOR_ERROR_KEY];
    if (typeof message === "string") {
      const error = new Error(message);
      error.name = "ConversationSearchCursorError";
      throw error;
    }
  }
  return result;
}

/** A `Map` cannot cross the JSON bridge, so the reader tags one as `{$map}`. */
function reviveTaggedMap(value: unknown): Map<unknown, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Database writer returned an invalid profile rollup map.");
  }
  const pairs = (value as Record<string, unknown>).$map;
  if (!Array.isArray(pairs)) {
    throw new Error("Database writer returned an invalid profile rollup map.");
  }
  return new Map(pairs as Array<[unknown, unknown]>);
}

/** Rebuild the nested `Map`s of a `CoreRollupSnapshot` decoded from Rust. */
function reviveCoreRollupSnapshot(result: unknown): unknown {
  if (typeof result !== "object" || result === null || Array.isArray(result)) return result;
  const snapshot = result as Record<string, unknown>;
  if (!Array.isArray(snapshot.buckets)) return snapshot;
  for (const bucket of snapshot.buckets) {
    if (typeof bucket !== "object" || bucket === null || Array.isArray(bucket)) continue;
    const record = bucket as Record<string, unknown>;
    for (const key of [
      "modeCounts",
      "hourCounts",
      "modelCounts",
      "effortCounts",
      "skillCounts",
      "mcpCounts",
    ]) {
      record[key] = reviveTaggedMap(record[key]);
    }
    const actions = reviveTaggedMap(record.aiActions) as Map<string, Record<string, unknown>>;
    for (const action of actions.values()) {
      action.providers = reviveTaggedMap(action.providers);
      action.models = reviveTaggedMap(action.models);
    }
    record.aiActions = actions;
  }
  return snapshot;
}

/** Read operations the Rust writer can answer today; others keep the worker. */
export const RUST_READ_ROUTES: Partial<Record<DatabaseReadOperation, RustReadRoute>> = {
  projects: { op: "read_projects", params: () => ({}) },
  threads: { op: "read_threads", params: () => ({}) },
  threadsPage: { op: "read_threads_page", params: (args) => ({ query: args[0] }) },
  legacyThreadCatalog: {
    op: "read_legacy_thread_catalog",
    params: (args) => ({ query: args[0] }),
  },
  legacyShellCatalog: {
    op: "read_legacy_shell_catalog",
    params: (args) => ({ query: args[0] }),
    fallbackToWorker: true,
  },
  catalogThreadPage: {
    op: "read_catalog_thread_page",
    params: (args) => ({
      projection: args[0],
      negotiation: args[1],
      ...(args[2] !== undefined ? { cursor: args[2] } : {}),
    }),
    fallbackToWorker: true,
  },
  catalogProjectPage: {
    op: "read_catalog_project_page",
    params: (args) => ({
      negotiation: args[0],
      ...(args[1] !== undefined ? { cursor: args[1] } : {}),
    }),
    fallbackToWorker: true,
  },
  catalogShell: {
    op: "read_catalog_shell",
    params: (args) => ({ projection: args[0], negotiation: args[1] }),
    fallbackToWorker: true,
  },
  boundedSnapshot: {
    op: "read_bounded_snapshot",
    params: (args) => ({ threadId: args[0], input: args[1] }),
    fallbackToWorker: true,
  },
  boundedItems: {
    op: "read_bounded_history_items",
    params: (args) => ({
      input: args[0],
      caps: args[1],
      ...(args[2] !== undefined ? { runtimeNotice: args[2] } : {}),
      compactDetails: args[3],
      ...(args[4] !== undefined ? { deferFileChangeBodies: args[4] } : {}),
      ...(args[5] !== undefined ? { threadTurnActive: args[5] } : {}),
    }),
    fallbackToWorker: true,
  },
  completedTurnPage: {
    op: "read_completed_turn_page",
    params: (args) => ({ input: args[0] }),
    fallbackToWorker: true,
  },
  state: {
    op: "read_state_keys",
    params: (args) => ({ keys: [args[0]] }),
    decode: (result, args) => {
      const key = args[0];
      if (typeof key !== "string") throw new Error("State reads require a string key.");
      if (typeof result !== "object" || result === null || Array.isArray(result)) {
        throw new Error("Database writer returned an invalid state read.");
      }
      const value = (result as Record<string, unknown>)[key];
      return typeof value === "string" ? value : null;
    },
  },
  runtimeCursor: { op: "read_thread_runtime_cursor", params: (args) => ({ threadId: args[0] }) },
  completedTurns: { op: "read_completed_turns", params: (args) => ({ threadId: args[0] }) },
  contextUsage: { op: "read_context_usage", params: (args) => ({ threadId: args[0] }) },
  tokenUsage: { op: "read_token_usage", params: (args) => ({ threadId: args[0] }) },
  notes: { op: "read_project_notes", params: (args) => ({ projectId: args[0] }) },
  promptIndex: {
    op: "read_prompt_index",
    params: (args) => ({
      threadId: args[0],
      ...(typeof args[1] === "number" ? { maxPrompts: args[1] } : {}),
    }),
  },
  scheduleRuns: {
    op: "read_schedule_runs",
    params: (args) => ({
      scheduleId: args[0],
      ...(typeof args[1] === "number" ? { limit: args[1] } : {}),
    }),
  },
  runtimeItems: {
    op: "read_thread_runtime_items",
    params: (args) => ({ threadId: args[0] }),
    fallbackToWorker: true,
  },
  runtimeItemsAfter: {
    op: "read_thread_runtime_items_after",
    params: (args) => ({ threadId: args[0], cursor: args[1] }),
    fallbackToWorker: true,
  },
  runtimeItem: {
    op: "read_thread_runtime_item",
    params: (args) => ({
      threadId: args[0],
      itemId: args[1],
      ...(args[2] !== undefined ? { options: args[2] } : {}),
    }),
    fallbackToWorker: true,
  },
  latestGoal: {
    op: "read_latest_thread_goal",
    params: (args) => ({ threadId: args[0] }),
    fallbackToWorker: true,
  },
  conversationPage: {
    op: "read_thread_conversation_page",
    params: (args) => ({
      threadId: args[0],
      ...(typeof args[1] === "number" ? { beforePosition: args[1] } : {}),
      limit: args[2],
    }),
    fallbackToWorker: true,
  },
  runtimePage: {
    op: "read_thread_runtime_page",
    params: (args) => ({
      threadId: args[0],
      ...(typeof args[1] === "number" ? { beforePosition: args[1] } : {}),
      limit: args[2],
      ...(typeof args[3] === "number" ? { targetTimelineEntryCount: args[3] } : {}),
    }),
    fallbackToWorker: true,
  },
  runtimeSnapshot: {
    op: "read_committed_runtime_snapshot",
    params: (args) => ({ threadId: args[0], options: args[1] ?? {} }),
    fallbackToWorker: true,
  },
  conversationSearch: {
    op: "read_conversation_search",
    params: (args) => ({ query: args[0] }),
    decode: decodeConversationSearchResult,
  },
  conversationSearchBatch: {
    op: "read_conversation_search_batch",
    params: () => ({}),
    fallbackToWorker: true,
  },
  profileCoreRollup: {
    op: "read_profile_core_rollup",
    params: (args) => ({ offset: args[0] }),
    decode: reviveCoreRollupSnapshot,
  },
  profileTokenRollup: {
    op: "read_profile_token_rollup",
    params: (args) => ({ offset: args[0], todayIndex: args[1] }),
  },
};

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
    const rustRead = this.readThroughRustWriter(operation, args);
    if (rustRead) return rustRead;
    return this.readThroughWorker(operation, args);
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

  /**
   * Serve a supported read directly from the Rust writer when its child is
   * ready; null means "use the forked Node read worker as before". A writer
   * that dies between the readiness check and the request rejects this read,
   * matching the worker's own unavailable-receipt path.
   */
  private readThroughRustWriter<K extends DatabaseReadOperation>(
    operation: K,
    args: DatabaseReadArguments<K>,
  ): Promise<DatabaseReadResult<K>> | null {
    const route = RUST_READ_ROUTES[operation];
    if (!route) return null;
    const writer = this.resolveRustWriter();
    if (!writer?.isReady) return null;
    try {
      return writer.executeOp<unknown>(route.op, route.params(args)).then((result) => {
        if (route.fallbackToWorker && rustReadFallbackReason(result) !== null) {
          return this.readThroughWorker(operation, args);
        }
        return (route.decode ? route.decode(result, args) : result) as DatabaseReadResult<K>;
      });
    } catch (error) {
      return Promise.reject(error);
    }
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
    return readWithRustWriterOrDirect(this.resolveRustWriter, op, params, directRead);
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

function readWithRustWriterOrDirect<T>(
  resolveWriter: () => RustReadWriter | null,
  op: string,
  params: Record<string, unknown>,
  directRead: () => T,
): Promise<T> {
  const writer = resolveWriter();
  if (!writer?.isReady) return Promise.resolve().then(directRead);
  try {
    return writer.executeOp<T>(op, params);
  } catch (error) {
    return Promise.reject(error);
  }
}

let currentReads: AsyncDatabaseReads | null = null;

export function enableAsyncDatabaseReads(
  dbPath: string,
  workerPath: string,
  imagePreviews = false,
): void {
  if (currentReads) throw new Error("Database reader is already initialized.");
  currentReads = new AsyncDatabaseReads(dbPath, workerPath, imagePreviews);
}

/** Start the read workers now instead of on the first read (host startup). */
export function warmAsyncDatabaseReads(): void {
  currentReads?.warm();
}

/** Direct/offline database users keep their existing synchronous read contract. */
export function readDatabaseAsync<K extends DatabaseReadOperation>(
  operation: K,
  args: DatabaseReadArguments<K>,
  directRead: () => DatabaseReadResult<K>,
): Promise<DatabaseReadResult<K>> {
  return currentReads ? currentReads.read(operation, args) : Promise.resolve().then(directRead);
}

/** Tray snapshot through the Rust writer; direct owner read when absent. */
export function readTraySnapshotAsync(directRead: () => DbTraySnapshot): Promise<DbTraySnapshot> {
  return currentReads
    ? currentReads.readTraySnapshot(directRead)
    : readWithRustWriterOrDirect(getAsyncDatabaseWrites, "read_tray_snapshot", {}, directRead);
}

/** Schedule list through the Rust writer; direct owner read when absent. */
export function readSchedulesAsync(directRead: () => ScheduledTask[]): Promise<ScheduledTask[]> {
  return currentReads
    ? currentReads.readSchedules(directRead)
    : readWithRustWriterOrDirect(getAsyncDatabaseWrites, "read_schedules", {}, directRead);
}

export async function closeAsyncDatabaseReads(): Promise<void> {
  const reads = currentReads;
  if (reads) await reads.close();
}

export function releaseAsyncDatabaseReads(): void {
  if (currentReads?.hasPendingReads)
    throw new Error("Database read workers must join before closing SQLite.");
  const reads = currentReads;
  currentReads = null;
  if (reads) void reads.close();
}
