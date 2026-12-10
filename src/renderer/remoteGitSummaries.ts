import { readBridge } from "@/renderer/bridge";
import { useAppStore } from "@/renderer/state/appStore";
import { useGitStore } from "@/renderer/state/gitStore";
import { resolvePrKey } from "@/renderer/state/gitSelectors";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import type { GitStatusResult } from "@/shared/contracts";
import type { RemoteGitSummaries } from "@/shared/remote";
import { toRemoteThreadGitSummary } from "@/shared/remote/gitSummaries";

/**
 * Mirrors compact per-thread git/PR summaries to the host so paired browser
 * clients can show diff stats and PR status for checkouts the host
 * `GitStateService` does not cover yet. The host merges these as supplemental
 * entries (its own projection takes precedence) and drops them once no desktop
 * window is mounted. Debounced and deduplicated.
 */

const PUBLISH_DEBOUNCE_MS = 500;

/**
 * True when a summary-detail poll reports a dirty tree with 0/0 totals. Summary
 * polls never run numstat, so those totals are unmeasured — broadcasting them
 * would flash a remote sidebar's +/- counts to zero until a full status lands.
 * A genuinely clean tree (no dirty rows) is measured and must still publish.
 */
function isUnmeasuredSummaryStatus(status: GitStatusResult): boolean {
  return (
    status.detail === "summary" &&
    status.isRepo &&
    status.totalInsertions === 0 &&
    status.totalDeletions === 0 &&
    (status.staged.length > 0 || status.unstaged.length > 0)
  );
}

function buildSummaries(previousSummaries: RemoteGitSummaries): RemoteGitSummaries {
  const git = useGitStore.getState();
  const threads = useAppStore.getState().threads;
  const summaries: RemoteGitSummaries = {};
  for (const thread of threads) {
    if (thread.archived) continue;
    const status = thread.worktreePath
      ? git.worktreeStatuses[thread.worktreePath]
      : git.statuses[thread.projectId];
    if (!status) continue;
    const pr = git.prData[resolvePrKey(thread.projectId, thread.worktreePath)] ?? null;
    if (isUnmeasuredSummaryStatus(status)) {
      const previous = previousSummaries[thread.id];
      if (previous && previous.isRepo === status.isRepo && previous.branch === status.branch) {
        summaries[thread.id] = {
          ...toRemoteThreadGitSummary(status, pr),
          totalInsertions: previous.totalInsertions,
          totalDeletions: previous.totalDeletions,
        };
      }
      // With no prior summary for this repo/branch there is no reliable +/- to
      // publish; wait for a measured status instead of emitting a fake 0/0.
      continue;
    }
    summaries[thread.id] = toRemoteThreadGitSummary(status, pr);
  }
  return summaries;
}

function buildThreadsSummaryKey(
  threads: ReturnType<typeof useAppStore.getState>["threads"],
): string {
  const parts: string[] = [];
  for (const thread of threads) {
    if (thread.archived) continue;
    parts.push(`${thread.id}\0${thread.projectId}\0${thread.worktreePath ?? ""}`);
  }
  return parts.join("\u0001");
}

export function installRemoteGitSummaryPublisher(): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastPublished = "";
  let lastPublishedSummaries: RemoteGitSummaries = {};
  let lastThreadsKey = buildThreadsSummaryKey(useAppStore.getState().threads);

  const publish = () => {
    timer = null;
    if (!useSharedSettings.getState().remoteAccessEnabled) return;
    const summaries = buildSummaries(lastPublishedSummaries);
    const serialized = JSON.stringify(summaries);
    if (serialized === lastPublished) return;
    lastPublished = serialized;
    lastPublishedSummaries = summaries;
    readBridge()
      .publishRemoteGitSummaries({ summaries })
      .catch(() => {});
  };

  const schedule = () => {
    if (!useSharedSettings.getState().remoteAccessEnabled) return;
    if (timer !== null) return;
    timer = setTimeout(publish, PUBLISH_DEBOUNCE_MS);
  };

  const unsubGit = useGitStore.subscribe((state, prev) => {
    if (
      state.statuses !== prev.statuses ||
      state.worktreeStatuses !== prev.worktreeStatuses ||
      state.prData !== prev.prData
    ) {
      schedule();
    }
  });
  const unsubApp = useAppStore.subscribe((state, prev) => {
    if (state.threads === prev.threads) return;
    const nextKey = buildThreadsSummaryKey(state.threads);
    if (nextKey === lastThreadsKey) return;
    lastThreadsKey = nextKey;
    schedule();
  });
  const unsubSettings = useSharedSettings.subscribe((state, prev) => {
    if (state.remoteAccessEnabled && !prev.remoteAccessEnabled) {
      schedule();
    } else if (!state.remoteAccessEnabled && prev.remoteAccessEnabled) {
      // Re-enabling must not reuse totals or the dedupe key from before the
      // toggle: a stale lastPublishedSummaries would replay pre-toggle counts.
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      lastPublished = "";
      lastPublishedSummaries = {};
    }
  });
  schedule();

  return () => {
    unsubGit();
    unsubApp();
    unsubSettings();
    if (timer !== null) clearTimeout(timer);
  };
}
