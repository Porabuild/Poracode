import { isAsyncDatabaseWritesReady, tryExecuteAsyncDatabaseOp } from "@/host/db/asyncWrites";
import { getSqlite } from "@/host/db/connection";
import { assertSelectionJsonReplaceable } from "@/host/db/persistedSelectionData";
import { forgeReviewScopeSchema, type PrWatch } from "@/shared/contracts";
import type { PrWatchRuntimePatch } from "@/host/db/prWatches";
import { msg } from "@/shared/messages";
import type { PrWatchStore } from "./PrWatchService";

/**
 * Cluster 4 PR watch writes go through `poracode-hostdb-writer --serve` when a
 * writer child owns this database. The service API is synchronous, so a ready
 * writer receives the op in the background; without one the authoritative
 * SQLite store runs inline and keeps today's ordering.
 */
function routePrWatchWrite(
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

interface PendingPrWatchWrite {
  generation: number;
  value: PrWatch | null;
}

function prWatchKey(projectId: string, prNumber: number): string {
  return `${projectId}:${prNumber}`;
}

function applyPrWatchRuntimePatch(watch: PrWatch, patch: PrWatchRuntimePatch): PrWatch {
  return {
    ...watch,
    ...(patch.worktreePath !== undefined ? { worktreePath: patch.worktreePath } : {}),
    ...(patch.lastCheckKey !== undefined ? { lastCheckKey: patch.lastCheckKey } : {}),
    ...(patch.activeThreadId !== undefined ? { activeThreadId: patch.activeThreadId } : {}),
    ...(patch.lastError !== undefined ? { lastError: patch.lastError } : {}),
    ...(patch.blockedReason !== undefined ? { blockedReason: patch.blockedReason } : {}),
  };
}

export interface RoutedPrWatchStoreOptions {
  reportError?: (error: unknown) => void;
  /**
   * Caller validation the Rust writer does not reproduce: a full save must
   * never replace stored config bytes that carry unsupported selection data,
   * or an unreadable stored review scope.
   */
  assertReplaceable?: (watch: PrWatch) => void;
}

/**
 * Wrap the authoritative PR watch store so every mutation uses the Rust writer
 * when it is ready and the guarded synchronous store otherwise. A routed write
 * cannot be read back on the next statement, so its pending value is overlaid
 * on reads until the writer receipt settles; execution-admission gates stay
 * direct because they must observe the committed row synchronously.
 */
export function createRoutedPrWatchStore(
  store: PrWatchStore,
  options: RoutedPrWatchStoreOptions = {},
): PrWatchStore {
  const pendingById = new Map<string, PendingPrWatchWrite>();
  let nextGeneration = 0;

  const dispatch = (
    id: string,
    value: PrWatch | null,
    op: string,
    params: Record<string, unknown>,
    fallback: () => void,
  ): void => {
    const generation = ++nextGeneration;
    pendingById.set(id, { generation, value });
    routePrWatchWrite(op, params, fallback, options.reportError, () => {
      if (pendingById.get(id)?.generation === generation) pendingById.delete(id);
    });
  };

  return {
    list: () => {
      if (pendingById.size === 0) return store.list();
      const byId = new Map(
        store.list().map((watch) => [prWatchKey(watch.projectId, watch.prNumber), watch]),
      );
      for (const [id, pending] of pendingById) {
        if (pending.value) byId.set(id, pending.value);
        else byId.delete(id);
      }
      return [...byId.values()];
    },
    get: (projectId, prNumber) => {
      const pending = pendingById.get(prWatchKey(projectId, prNumber));
      return pending ? pending.value : store.get(projectId, prNumber);
    },
    upsert: (watch: PrWatch) => {
      if (isAsyncDatabaseWritesReady()) options.assertReplaceable?.(watch);
      dispatch(
        prWatchKey(watch.projectId, watch.prNumber),
        watch,
        "upsert_pr_watch",
        { watch },
        () => store.upsert(watch),
      );
    },
    delete: (projectId: string, prNumber: number) =>
      dispatch(
        prWatchKey(projectId, prNumber),
        null,
        "delete_pr_watch",
        { projectId, prNumber },
        () => store.delete(projectId, prNumber),
      ),
    readExecutionSnapshot: (projectId, prNumber) =>
      store.readExecutionSnapshot(projectId, prNumber),
    admitExecution: (captured) => store.admitExecution(captured),
    patchRuntime: (projectId: string, prNumber: number, patch: PrWatchRuntimePatch) => {
      const id = prWatchKey(projectId, prNumber);
      const pending = pendingById.get(id);
      const current = pending ? pending.value : store.get(projectId, prNumber);
      dispatch(
        id,
        current ? applyPrWatchRuntimePatch(current, patch) : null,
        "patch_pr_watch_runtime",
        { projectId, prNumber, patch },
        () => store.patchRuntime(projectId, prNumber, patch),
      );
    },
  };
}

/**
 * The guarded full-save checks `dbUpsertPrWatch` performs against the raw
 * previous row. The writer stores the payload verbatim, so the routed caller
 * must refuse replacing unsupported config bytes or an unreadable review scope.
 */
export function assertPrWatchStoredSelectionReplaceable(projectId: string, prNumber: number): void {
  const row = getSqlite()
    .prepare("SELECT config, review_scope FROM pr_watches WHERE project_id = ? AND pr_number = ?")
    .get(projectId, prNumber) as { config: string | null; review_scope: string | null } | undefined;
  assertSelectionJsonReplaceable(row?.config);
  if (row?.review_scope != null && readStoredReviewScope(row.review_scope) === null)
    throw new Error(msg("forge.watchScopeUnsupported"));
}

function readStoredReviewScope(json: string): unknown {
  try {
    const parsed = forgeReviewScopeSchema.safeParse(JSON.parse(json) as unknown);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
