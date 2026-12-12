import { isAsyncDatabaseWritesReady, tryExecuteAsyncDatabaseOp } from "@/host/db/asyncWrites";
import { getSqlite } from "@/host/db/connection";
import { assertSelectionJsonReplaceable } from "@/host/db/persistedSelectionData";
import type { ScheduleRunPatch } from "@/host/db/scheduleRuns";
import type { ScheduleRuntimePatch } from "@/host/db/schedules";
import {
  scheduleRunResultSchema,
  type ScheduledTask,
  type ScheduledTaskRun,
  type UpdateScheduleRunStatePayload,
} from "@/shared/contracts";
import type { ScheduleStore } from "./ScheduleService";

/**
 * Cluster 4 schedule writes go through `poracode-hostdb-writer --serve` when a
 * writer child owns this database. The awaited form is for work that already
 * suspends: a `routed: false` answer means no writer is active (in-memory and
 * test databases), so the synchronous SQLite store runs as the fallback.
 */
export async function routeScheduleWrite(
  op: string,
  params: Record<string, unknown>,
  fallback: () => void,
): Promise<void> {
  const routed = await tryExecuteAsyncDatabaseOp(op, params);
  if (!routed.routed) fallback();
}

/**
 * The synchronous service API cannot await a writer receipt, so it must decide
 * before returning: with no ready writer the SQLite fallback runs inline and
 * preserves today's ordering; with a ready writer the op is posted and a
 * writer that disappears before taking it falls back once the routing answer
 * arrives. A failed receipt is reported rather than replayed — the writer's
 * outcome is unconfirmed, and a blind SQLite retry could duplicate a commit.
 */
export function routeScheduleWriteInBackground(
  op: string,
  params: Record<string, unknown>,
  fallback: () => void,
  reportError?: (error: unknown) => void,
  onSettled?: () => void,
): void {
  if (!isAsyncDatabaseWritesReady()) {
    fallback();
    onSettled?.();
    return;
  }
  void tryExecuteAsyncDatabaseOp(op, params)
    .then((routed) => {
      if (!routed.routed) fallback();
    })
    .catch((error: unknown) => {
      try {
        reportError?.(error);
      } catch {
        /* Reporting a refused receipt never changes write custody. */
      }
    })
    .finally(() => onSettled?.());
}

interface PendingScheduleWrite {
  generation: number;
  value: ScheduledTask | null;
}

function applyScheduleRuntimePatch(
  task: ScheduledTask,
  patch: ScheduleRuntimePatch,
): ScheduledTask {
  return {
    ...task,
    ...(patch.iterationCount !== undefined ? { iterationCount: patch.iterationCount } : {}),
    ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
    ...(patch.nextRunAt !== undefined ? { nextRunAt: patch.nextRunAt } : {}),
    ...(patch.lastRunAt !== undefined ? { lastRunAt: patch.lastRunAt } : {}),
    ...(patch.lastCompletedAt !== undefined ? { lastCompletedAt: patch.lastCompletedAt } : {}),
    ...(patch.lastStatus !== undefined ? { lastStatus: patch.lastStatus } : {}),
    ...(patch.lastResult !== undefined ? { lastResult: patch.lastResult } : {}),
    ...(patch.lastError !== undefined ? { lastError: patch.lastError } : {}),
    updatedAt: patch.updatedAt,
  };
}

export interface RoutedScheduleStoreOptions {
  reportError?: (scheduleId: string, error: unknown) => void;
  /**
   * Caller validation the Rust writer does not reproduce: a full save must
   * never replace stored config bytes that carry unsupported selection data.
   */
  assertReplaceable?: (task: ScheduledTask) => void;
}

/**
 * Wrap the authoritative schedule store so every mutation uses the Rust
 * writer when it is ready and the guarded synchronous store otherwise. A
 * routed write cannot be read back on the next statement, so its pending
 * value is overlaid on reads until the writer receipt settles. A delete
 * overlay holds `null`, including for a patch of a row already pending
 * deletion, which keeps the synchronous store's no-op semantics.
 */
export function createRoutedScheduleStore(
  store: ScheduleStore,
  options: RoutedScheduleStoreOptions = {},
): ScheduleStore {
  const pendingById = new Map<string, PendingScheduleWrite>();
  let nextGeneration = 0;

  const dispatch = (
    id: string,
    value: ScheduledTask | null,
    op: string,
    params: Record<string, unknown>,
    fallback: () => void,
  ): void => {
    const generation = ++nextGeneration;
    pendingById.set(id, { generation, value });
    routeScheduleWriteInBackground(
      op,
      params,
      fallback,
      (error) => options.reportError?.(id, error),
      () => {
        if (pendingById.get(id)?.generation === generation) pendingById.delete(id);
      },
    );
  };

  return {
    list: () => {
      if (pendingById.size === 0) return store.list();
      const byId = new Map(store.list().map((task) => [task.id, task]));
      for (const [id, pending] of pendingById) {
        if (pending.value) byId.set(id, pending.value);
        else byId.delete(id);
      }
      return [...byId.values()];
    },
    get: (id) => {
      const pending = pendingById.get(id);
      return pending ? pending.value : store.get(id);
    },
    upsert: (task: ScheduledTask) => {
      if (isAsyncDatabaseWritesReady()) options.assertReplaceable?.(task);
      dispatch(task.id, task, "upsert_schedule", { task }, () => store.upsert(task));
    },
    patchRuntime: (id: string, patch: ScheduleRuntimePatch) => {
      const pending = pendingById.get(id);
      const current = pending ? pending.value : store.get(id);
      dispatch(
        id,
        current ? applyScheduleRuntimePatch(current, patch) : null,
        "patch_schedule_runtime",
        { id, patch },
        () => store.patchRuntime(id, patch),
      );
    },
    delete: (id: string) => dispatch(id, null, "delete_schedule", { id }, () => store.delete(id)),
  };
}

/**
 * The guarded full-save check `dbUpsertSchedule` performs against the raw
 * previous row. The writer stores the payload verbatim, so the routed caller
 * must refuse replacing unsupported stored selection metadata itself.
 */
export function assertScheduleStoredSelectionReplaceable(id: string): void {
  const row = getSqlite().prepare("SELECT config FROM scheduled_tasks WHERE id = ?").get(id) as
    | { config: string }
    | undefined;
  assertSelectionJsonReplaceable(row?.config);
}

/**
 * Route a schedule run ledger write from a path that can await its receipt.
 * Settlement uses this so a refused or failed write still surfaces as the
 * persistence failure the retry ledger expects.
 */
export function routeScheduleRunInsert(run: ScheduledTaskRun, fallback: () => void): Promise<void> {
  return routeScheduleWrite("insert_schedule_run", { run }, fallback);
}

export function routeScheduleRunUpdate(
  id: string,
  patch: ScheduleRunPatch,
  fallback: () => void,
): Promise<void> {
  return routeScheduleWrite("update_schedule_run", { id, patch }, fallback);
}

/**
 * Synchronous run-ledger writes (supervisor event bookkeeping, skipped-run
 * recording) post to the writer when it is ready and keep the direct store
 * otherwise.
 */
export function routeScheduleRunInsertInBackground(
  run: ScheduledTaskRun,
  fallback: () => void,
  reportError?: (error: unknown) => void,
): void {
  routeScheduleWriteInBackground("insert_schedule_run", { run }, fallback, reportError);
}

export function routeScheduleRunUpdateInBackground(
  id: string,
  patch: ScheduleRunPatch,
  fallback: () => void,
  reportError?: (error: unknown) => void,
): void {
  routeScheduleWriteInBackground("update_schedule_run", { id, patch }, fallback, reportError);
}

/** Startup normalization force-fails dangling runs for every schedule. */
export function routeScheduleRunsInterrupt(
  scheduleId: string,
  completedAt: string,
  fallback: () => void,
  reportError?: (error: unknown) => void,
): void {
  routeScheduleWriteInBackground(
    "interrupt_schedule_runs",
    { scheduleId, completedAt },
    fallback,
    reportError,
  );
}

/**
 * The unread/archive transition is a pure projection of the current run, so a
 * synchronous caller can return the same row the SQLite store would have
 * returned while the writer applies the authoritative read-modify-write.
 */
export function projectScheduleRunState(
  current: ScheduledTaskRun,
  payload: UpdateScheduleRunStatePayload,
  archivedAt: string,
): ScheduledTaskRun {
  const currentResult = current.result ?? {
    outcome: "unknown",
    summary: current.summary,
    severity: current.error ? "error" : "info",
    unread: false,
    archivedAt: null,
    changedFiles: [],
    stopReason: null,
  };
  const result = scheduleRunResultSchema.parse({
    ...currentResult,
    unread: payload.archived === true ? false : (payload.unread ?? currentResult.unread),
    archivedAt:
      payload.archived === undefined
        ? currentResult.archivedAt
        : payload.archived
          ? archivedAt
          : null,
  });
  return { ...current, result };
}

export interface RoutedScheduleRunStateOptions {
  fallback: () => ScheduledTaskRun | null;
  current: () => ScheduledTaskRun | null;
  now: () => string;
  reportError?: (scheduleId: string, error: unknown) => void;
}

/**
 * `update_schedule_run_state` returns the updated row, which a synchronous
 * caller cannot await. With a writer active the caller gets the local
 * projection and the writer applies the same transition against its
 * authoritative row; without one the SQLite read-modify-write runs unchanged.
 */
export function routeScheduleRunState(
  payload: UpdateScheduleRunStatePayload,
  options: RoutedScheduleRunStateOptions,
): ScheduledTaskRun | null {
  if (!isAsyncDatabaseWritesReady()) return options.fallback();
  const snapshot = options.current();
  const archivedAt = options.now();
  void tryExecuteAsyncDatabaseOp("update_schedule_run_state", {
    ...payload,
    ...(payload.archived !== undefined ? { archivedAt } : {}),
  })
    .then((routed) => {
      // The writer disappeared before taking the op: persist through SQLite.
      if (!routed.routed) options.fallback();
    })
    .catch((error: unknown) => {
      try {
        options.reportError?.(snapshot?.scheduleId ?? payload.id, error);
      } catch {
        /* Reporting a refused receipt never changes write custody. */
      }
    });
  return snapshot ? projectScheduleRunState(snapshot, payload, archivedAt) : null;
}
