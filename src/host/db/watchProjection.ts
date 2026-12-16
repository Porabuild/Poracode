import {
  prWatchSchema,
  forgeReviewScopeSchema,
  type PrWatch,
  type PrWatchBlockedReason,
} from "@/shared/contracts";
import { projectPersistedSelectionBinding } from "@/shared/persistedSelectionBinding";

export interface PrWatchRow {
  project_id: string;
  pr_number: number;
  head_branch: string;
  worktree_path: string | null;
  watch_enabled: number;
  auto_merge: number;
  agent_kind: string | null;
  config: string | null;
  last_comment_cursor: string | null;
  last_review_comment_cursor: string | null;
  last_review_cursor: string | null;
  last_check_key: string | null;
  active_thread_id: string | null;
  last_error: string | null;
  blocked_reason: string | null;
  review_scope: string | null;
}

export function fromRow(row: PrWatchRow): PrWatch {
  const scope = row.review_scope !== null ? readReviewScope(row.review_scope) : undefined;
  return prWatchSchema.parse({
    ...(scope?.success
      ? { reviewScope: scope.data }
      : scope
        ? { reviewScopeUnsupported: true }
        : {}),
    projectId: row.project_id,
    prNumber: row.pr_number,
    headBranch: row.head_branch,
    ...(row.worktree_path ? { worktreePath: row.worktree_path } : {}),
    watchEnabled: row.watch_enabled === 1,
    autoMerge: row.auto_merge === 1,
    ...(row.agent_kind ? { agentKind: row.agent_kind } : {}),
    ...(row.config ? { config: projectPersistedSelectionBinding(JSON.parse(row.config)) } : {}),
    lastCommentCursor: row.last_comment_cursor,
    lastReviewCommentCursor: row.last_review_comment_cursor,
    lastReviewCursor: row.last_review_cursor,
    lastCheckKey: row.last_check_key,
    activeThreadId: row.active_thread_id,
    lastError: row.last_error,
    blockedReason: row.blocked_reason,
  });
}

export function readReviewScope(json: string) {
  try {
    return forgeReviewScopeSchema.safeParse(JSON.parse(json) as unknown);
  } catch {
    return forgeReviewScopeSchema.safeParse(null);
  }
}

/**
 * The runtime-bookkeeping fields a watch's own lifecycle may change in place:
 * status-only columns. Everything execution-defining — `head_branch`,
 * `watch_enabled`, `auto_merge`, `agent_kind`, `config`, `review_scope` — is absent, so
 * startup normalization, settlement, blocks, error recording, and launch
 * results write through the native patch operation and stored config
 * bytes — including unsupported raw metadata the guarded full save would
 * refuse to overwrite — remain exact.
 */
export interface PrWatchRuntimePatch {
  worktreePath?: string;
  lastCheckKey?: string | null;
  activeThreadId?: string | null;
  lastError?: string | null;
  blockedReason?: PrWatchBlockedReason | null;
}
