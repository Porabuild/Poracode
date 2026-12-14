import { getSqlite } from "./connection";
import {
  snapshotFromRow,
  admitWatch,
  type PrWatchExecutionRow,
  type PrWatchExecutionSnapshot,
} from "./watchAdmission";
const EXECUTION_SELECT =
  "SELECT head_branch, worktree_path, watch_enabled, auto_merge, agent_kind, config, review_scope " +
  "FROM pr_watches WHERE project_id = ? AND pr_number = ?";

/**
 * Read the current raw execution identity of one watch, or null when the row
 * is gone. Throws {@link PrWatchExecutionAdmissionError} with reason
 * "unsupported" when the raw config carries unsupported selection data, so a
 * launch identity can never be captured from it.
 */
export function dbReadPrWatchExecutionSnapshot(
  projectId: string,
  prNumber: number,
): PrWatchExecutionSnapshot | null {
  const row = getSqlite().prepare(EXECUTION_SELECT).get(projectId, prNumber) as
    | PrWatchExecutionRow
    | undefined;
  return snapshotFromRow(projectId, prNumber, row);
}

export function dbAdmitPrWatchExecution(
  projectId: string,
  prNumber: number,
  captured: PrWatchExecutionSnapshot,
): void {
  const row = getSqlite().prepare(EXECUTION_SELECT).get(projectId, prNumber) as
    | PrWatchExecutionRow
    | undefined;
  admitWatch(captured, row);
}
