import type { RemoteGitSummaries, RemoteThreadGitSummary } from "@/shared/remote";
import type { GitStatusResult } from "@/shared/contracts";
import { useAppStore } from "@/renderer/state/appStore";
import { useGitStore } from "@/renderer/state/gitStore";

type AppliedSummary = {
  readonly worktreePath: string | undefined;
  readonly summary: RemoteThreadGitSummary;
};

/** Last summary applied per connection, keyed by host thread id. */
const appliedSummaries = new Map<string, Map<string, AppliedSummary>>();

function isSameAppliedSummary(
  previous: AppliedSummary | undefined,
  worktreePath: string | undefined,
  summary: RemoteThreadGitSummary,
): boolean {
  if (!previous || previous.worktreePath !== worktreePath) return false;
  const prev = previous.summary;
  if (prev === summary) return true;
  return (
    prev.isRepo === summary.isRepo &&
    prev.branch === summary.branch &&
    prev.ahead === summary.ahead &&
    prev.behind === summary.behind &&
    prev.totalInsertions === summary.totalInsertions &&
    prev.totalDeletions === summary.totalDeletions &&
    Boolean(prev.remoteFetchProblem) === Boolean(summary.remoteFetchProblem) &&
    prev.remoteFetchProblem?.remote === summary.remoteFetchProblem?.remote &&
    prev.remoteFetchProblem?.message === summary.remoteFetchProblem?.message &&
    prev.remoteFetchProblem?.failedAt === summary.remoteFetchProblem?.failedAt
  );
}

/**
 * Project the host's per-thread summaries into the git store.
 *
 * Broadcasts and catalog pages re-send every thread's summary, including ones
 * that have not changed. Re-applying an unchanged summary would overwrite a
 * newer direct status read for that checkout (for example after the panel
 * refreshed a worktree the host summary has not caught up with), so a thread's
 * summary is applied only when it differs from the last one applied, or when
 * the store has no status for it.
 */
export function syncRemoteGitSummaries(desktopId: string, summaries: RemoteGitSummaries): void {
  const app = useAppStore.getState();
  const git = useGitStore.getState();
  const threadsByRemoteId = new Map(
    app.threads
      .filter((thread) => thread.remoteServerId === desktopId && thread.remoteId)
      .map((thread) => [thread.remoteId!, thread]),
  );
  let applied = appliedSummaries.get(desktopId);
  if (!applied) {
    applied = new Map();
    appliedSummaries.set(desktopId, applied);
  }
  for (const [remoteThreadId, summary] of Object.entries(summaries)) {
    const thread = threadsByRemoteId.get(remoteThreadId);
    if (!thread) continue;
    const current = thread.worktreePath
      ? git.worktreeStatuses[thread.worktreePath]
      : git.statuses[thread.projectId];
    if (
      current !== undefined &&
      isSameAppliedSummary(applied.get(remoteThreadId), thread.worktreePath, summary)
    ) {
      continue;
    }
    applied.set(remoteThreadId, { worktreePath: thread.worktreePath, summary });
    const files = current ? [...current.staged, ...current.unstaged] : [];
    const detailedInsertions = files.reduce((total, file) => total + file.insertions, 0);
    const detailedDeletions = files.reduce((total, file) => total + file.deletions, 0);
    const detailsMatchSummary =
      current !== undefined &&
      current.isRepo === summary.isRepo &&
      current.branch === summary.branch &&
      detailedInsertions === summary.totalInsertions &&
      detailedDeletions === summary.totalDeletions;
    const status: GitStatusResult = {
      ...(detailsMatchSummary
        ? current?.detail !== undefined
          ? { detail: current.detail }
          : {}
        : { detail: "summary" as const }),
      isRepo: summary.isRepo,
      branch: summary.branch,
      tracking: current?.tracking ?? "",
      hasRemote: current?.hasRemote ?? false,
      remoteInfo: current?.remoteInfo ?? null,
      ahead: summary.ahead,
      behind: summary.behind,
      staged: current?.staged ?? [],
      unstaged: current?.unstaged ?? [],
      totalInsertions: summary.totalInsertions,
      totalDeletions: summary.totalDeletions,
      ...(current?.headSha !== undefined ? { headSha: current.headSha } : {}),
      ...(current?.mergeInProgress !== undefined
        ? { mergeInProgress: current.mergeInProgress }
        : {}),
      ...(current?.mergeMessage !== undefined ? { mergeMessage: current.mergeMessage } : {}),
      ...(current?.conflictFiles !== undefined ? { conflictFiles: current.conflictFiles } : {}),
      // The host attaches its own fetch outcome to the summary; it is authoritative for the
      // warning, so a summary without it clears a stale one.
      ...(summary.remoteFetchProblem
        ? { remoteFetchProblem: { ...summary.remoteFetchProblem } }
        : {}),
    };
    if (thread.worktreePath) {
      git.setRemoteWorktreeSummary(thread.worktreePath, status);
    } else {
      git.setRemoteStatusSummary(thread.projectId, status);
    }
  }
  if (applied.size > threadsByRemoteId.size) {
    for (const id of applied.keys()) {
      if (!threadsByRemoteId.has(id)) applied.delete(id);
    }
  }
}

/** Forget applied summaries so the next connection's first summaries apply in full. */
export function clearRemoteGitSummaries(desktopId?: string): void {
  if (desktopId) appliedSummaries.delete(desktopId);
  else appliedSummaries.clear();
}
