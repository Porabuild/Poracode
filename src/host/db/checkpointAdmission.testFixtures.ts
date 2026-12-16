import { ThreadCheckpointRevertActiveError } from "./checkpointRevertOperations";
import { getSqlite } from "./profileConnection";
/** The delete-blocking running rows for the given threads, if any. */
export function dbFindRunningCheckpointRevertForThreads(threadIds: readonly string[]): {
  threadIds: string[];
  operationKeys: string[];
} {
  if (threadIds.length === 0) return { threadIds: [], operationKeys: [] };
  const rows = getSqlite()
    .prepare(
      `SELECT operation_key, thread_id FROM checkpoint_revert_operations
       WHERE outcome = 'running' AND thread_id IN (${threadIds.map(() => "?").join(", ")})`,
    )
    .all(...threadIds) as { operation_key: string; thread_id: string }[];
  return {
    threadIds: [...new Set(rows.map((row) => row.thread_id))],
    operationKeys: rows.map((row) => row.operation_key),
  };
}

/** Refuses the delete while any of the threads has a running compound revert. */
export function dbAssertNoRunningCheckpointRevert(threadIds: readonly string[]): void {
  const blocked = dbFindRunningCheckpointRevertForThreads(threadIds);
  if (blocked.threadIds.length > 0) {
    throw new ThreadCheckpointRevertActiveError(blocked.threadIds, blocked.operationKeys);
  }
}
