/** Offline parity and seeding only. */
import { prWatchSchema, prWatchBlockedReasonSchema, type PrWatch } from "@/shared/contracts";
import { getSqlite } from "./connection";
import {
  fromRow,
  readReviewScope,
  type PrWatchRow,
  type PrWatchRuntimePatch,
} from "./watchProjection";
import { assertSelectionJsonReplaceable } from "./persistedSelectionData";
import { msg } from "@/shared/messages";

export function dbGetPrWatches(): PrWatch[] {
  return (
    getSqlite()
      .prepare("SELECT * FROM pr_watches ORDER BY project_id, pr_number")
      .all() as PrWatchRow[]
  ).map(fromRow);
}

export function dbGetPrWatch(projectId: string, prNumber: number): PrWatch | null {
  const row = getSqlite()
    .prepare("SELECT * FROM pr_watches WHERE project_id = ? AND pr_number = ?")
    .get(projectId, prNumber) as PrWatchRow | undefined;
  return row ? fromRow(row) : null;
}

export function dbUpsertPrWatch(watch: PrWatch): void {
  const parsed = prWatchSchema.parse(watch);
  const sqlite = getSqlite();
  sqlite
    .transaction(() => {
      const previous = sqlite
        .prepare(
          "SELECT config, review_scope FROM pr_watches WHERE project_id = ? AND pr_number = ?",
        )
        .get(parsed.projectId, parsed.prNumber) as
        | { config: string | null; review_scope: string | null }
        | undefined;
      assertSelectionJsonReplaceable(previous?.config);
      if (previous?.review_scope != null && !readReviewScope(previous.review_scope).success)
        throw new Error(msg("forge.watchScopeUnsupported"));
      sqlite
        .prepare(
          `INSERT INTO pr_watches (
        project_id, pr_number, head_branch, worktree_path, watch_enabled,
        auto_merge, agent_kind, config, last_comment_cursor,
        last_review_comment_cursor, last_review_cursor, last_check_key,
        active_thread_id, last_error, blocked_reason, review_scope
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(project_id, pr_number) DO UPDATE SET
        head_branch = excluded.head_branch,
        worktree_path = excluded.worktree_path,
        watch_enabled = excluded.watch_enabled,
        auto_merge = excluded.auto_merge,
        agent_kind = excluded.agent_kind,
        config = excluded.config,
        last_comment_cursor = excluded.last_comment_cursor,
        last_review_comment_cursor = excluded.last_review_comment_cursor,
        last_review_cursor = excluded.last_review_cursor,
        last_check_key = excluded.last_check_key,
        active_thread_id = excluded.active_thread_id,
        last_error = excluded.last_error,
        blocked_reason = excluded.blocked_reason,
        review_scope = COALESCE(excluded.review_scope, pr_watches.review_scope)`,
        )
        .run(
          parsed.projectId,
          parsed.prNumber,
          parsed.headBranch,
          parsed.worktreePath ?? null,
          parsed.watchEnabled ? 1 : 0,
          parsed.autoMerge ? 1 : 0,
          parsed.agentKind ?? null,
          parsed.config ? JSON.stringify(parsed.config) : null,
          parsed.lastCommentCursor,
          parsed.lastReviewCommentCursor,
          parsed.lastReviewCursor,
          parsed.lastCheckKey,
          parsed.activeThreadId,
          parsed.lastError,
          parsed.blockedReason,
          parsed.reviewScope ? JSON.stringify(parsed.reviewScope) : null,
        );
    })
    .immediate();
}

export function dbDeletePrWatch(projectId: string, prNumber: number): void {
  getSqlite()
    .prepare("DELETE FROM pr_watches WHERE project_id = ? AND pr_number = ?")
    .run(projectId, prNumber);
}

const PR_WATCH_RUNTIME_COLUMN_NAMES: Record<keyof PrWatchRuntimePatch, string> = {
  worktreePath: "worktree_path",
  lastCheckKey: "last_check_key",
  activeThreadId: "active_thread_id",
  lastError: "last_error",
  blockedReason: "blocked_reason",
};

/**
 * Update only the runtime-bookkeeping columns of one watch. A missing row is
 * a no-op (no insert), the guarded full-save checks do not apply because the
 * patch never replaces the config column, and an unknown blocked reason is
 * rejected instead of silently depending on the readers' tolerant catch.
 */
export function dbPatchPrWatchRuntime(
  projectId: string,
  prNumber: number,
  patch: PrWatchRuntimePatch,
): void {
  const assignments: string[] = [];
  const values: (string | null)[] = [];
  for (const field of Object.keys(PR_WATCH_RUNTIME_COLUMN_NAMES) as (keyof PrWatchRuntimePatch)[]) {
    const value = patch[field];
    if (value === undefined) continue;
    if (field === "blockedReason" && value !== null) prWatchBlockedReasonSchema.parse(value);
    assignments.push(`${PR_WATCH_RUNTIME_COLUMN_NAMES[field]} = ?`);
    values.push(value);
  }
  if (assignments.length === 0) return;
  getSqlite()
    .prepare(
      `UPDATE pr_watches SET ${assignments.join(", ")} WHERE project_id = ? AND pr_number = ?`,
    )
    .run(...values, projectId, prNumber);
}
