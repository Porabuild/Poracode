import { useShallow } from "zustand/shallow";
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  ExternalLink,
  FileDiff,
  GitPullRequest,
  RefreshCw,
} from "lucide-react";
import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { GitFileChange, GitStatusResult } from "@/shared/contracts";
import type { SyncAction } from "@/renderer/actions/gitCommandRunner";
import { gitPull, gitPush, gitSync } from "@/renderer/actions/gitActions";
import { isGitActionLeaseHeld } from "@/renderer/actions/gitActionFeedback";
import { openGitReview } from "@/renderer/actions/panelActions";
import { DiffStat } from "@/renderer/components/common";
import { StartTruncatedText } from "@/renderer/components/common/StartTruncatedText";
import { resolvePrKey } from "@/renderer/state/gitSelectors";
import { useGitStore } from "@/renderer/state/gitStore";
import {
  gitReviewActionStoreKey,
  useGitReviewActionStore,
} from "@/renderer/state/gitReviewActionStore";
import { openExternalWithFeedback } from "@/renderer/utils/openExternal";
import {
  combineChecksStatus,
  aggregatePrChecksStatus,
  describePrStatus,
  getPrStatusTone,
  isPrVisible,
  PR_STATUS_LABEL,
  PR_TONE_TEXT_CLASS,
  summarizePrChecks,
} from "@/renderer/utils/prStatus";
import {
  deriveWorktreeActionVisibility,
  formatSyncActionLabel,
} from "@/renderer/views/MainView/parts/Sidebar/parts/useWorktreeActions";
import {
  ThreadToolPreviewAction,
  ThreadToolPreviewActions,
  ThreadToolPreviewCard,
  ThreadToolPreviewItems,
  ThreadToolPreviewNote,
  ThreadToolPreviewRows,
  type ThreadToolPreviewRow,
} from "./ThreadToolPreviewCard";
import { useCloseRailCard } from "./ThreadToolRailButton";

const MAX_CHANGED_FILE_LINES = 3;

/** Changed files once each: conflicted first, then staged, then unstaged. */
export function orderedChangedFiles(status: GitStatusResult): GitFileChange[] {
  const seen = new Set<string>();
  const files: GitFileChange[] = [];
  for (const file of [...(status.conflictFiles ?? []), ...status.staged, ...status.unstaged]) {
    if (seen.has(file.path)) continue;
    seen.add(file.path);
    files.push(file);
  }
  return files;
}

/**
 * The sync command the card offers, or null when there is nothing to push or
 * pull. A worktree follows the sidebar worktree menu (`deriveSyncAction`,
 * including a first push for a branch without an upstream); the main checkout
 * follows the sidebar's project Git menu, which offers only Sync, so it needs
 * an upstream. Either needs a remote to talk to.
 */
export function railGitSyncAction(input: {
  status: GitStatusResult;
  worktreeSyncAction: SyncAction | undefined;
}): SyncAction | null {
  const { status, worktreeSyncAction } = input;
  if (!status.hasRemote) return null;
  const hasTracking = Boolean(status.tracking);
  const diverged = status.ahead > 0 || status.behind > 0;
  if (worktreeSyncAction) return !hasTracking || diverged ? worktreeSyncAction : null;
  return hasTracking && diverged ? "sync" : null;
}

export function GitToolPreview(props: {
  threadId: string;
  projectId: string;
  worktreePath?: string | undefined;
}) {
  const { threadId, projectId, worktreePath } = props;
  const { t } = useLingui();
  const closeCard = useCloseRailCard();
  const status = useGitStore((s) =>
    worktreePath ? s.worktreeStatuses[worktreePath] : s.statuses[projectId],
  );
  const sourceInfo = useGitStore((s) =>
    worktreePath ? s.worktreeSourceInfo[worktreePath] : undefined,
  );
  const pr = useGitStore((s) => s.prData[resolvePrKey(projectId, worktreePath)] ?? undefined);
  const checks = useGitStore((s) =>
    pr?.number ? s.prDetails[`${projectId}#${pr.number}`]?.checks : undefined,
  );
  const headBranch = useGitStore((s) =>
    pr?.number ? s.prDetails[`${projectId}#${pr.number}`]?.headBranch : undefined,
  );
  const visibility = useGitStore(
    useShallow((s) =>
      worktreePath ? deriveWorktreeActionVisibility(s, projectId, worktreePath) : null,
    ),
  );
  const busy = useGitReviewActionStore((s) =>
    isGitActionLeaseHeld(s.panels[gitReviewActionStoreKey(projectId, worktreePath)]),
  );
  const title = t`Git`;
  if (status && !status.isRepo) {
    return <ThreadToolPreviewCard icon={FileDiff} title={title} empty={t`Not a Git repository`} />;
  }

  const topRows: ThreadToolPreviewRow[] = [];
  const bottomRows: ThreadToolPreviewRow[] = [];
  const changed = status ? orderedChangedFiles(status) : [];
  if (status) {
    if (status.branch) {
      topRows.push({
        key: "branch",
        label: t`Branch`,
        value: status.branch,
        mono: true,
        truncateValue: true,
        copyValue: status.branch,
      });
    }
    if (sourceInfo?.sourceBranch) {
      const ahead = sourceInfo.commitsAhead;
      const behind = sourceInfo.sourceAhead;
      topRows.push({
        key: "base",
        label: t`Base`,
        value: (
          <span className="flex min-w-0 items-baseline justify-end">
            <span className="min-w-0 truncate font-mono">{sourceInfo.sourceBranch}</span>
            {ahead > 0 ? (
              <span className="shrink-0 whitespace-pre text-muted">{` · ${t`${ahead} ahead`}`}</span>
            ) : null}
            {behind > 0 ? (
              <span className="shrink-0 whitespace-pre text-muted">{` · ${t`${behind} behind`}`}</span>
            ) : null}
          </span>
        ),
      });
    }
    topRows.push({
      key: "changes",
      label: t`Changes`,
      value:
        changed.length > 0 ? (
          <span className="inline-flex items-center gap-1.5">
            <span>{t`${plural(changed.length, { one: "# file", other: "# files" })}`}</span>
            <DiffStat insertions={status.totalInsertions} deletions={status.totalDeletions} />
          </span>
        ) : (
          t`Clean`
        ),
    });
    if (status.ahead > 0 || status.behind > 0) {
      const sync = [
        ...(status.ahead > 0 ? [`↑${status.ahead}`] : []),
        ...(status.behind > 0 ? [`↓${status.behind}`] : []),
      ].join(" ");
      bottomRows.push({ key: "sync", label: t`Sync`, value: sync });
    }
    const conflicts = status.conflictFiles?.length ?? 0;
    if (conflicts > 0) {
      bottomRows.push({ key: "conflicts", label: t`Conflicts`, value: String(conflicts) });
    } else if (status.mergeInProgress) {
      bottomRows.push({ key: "merge", label: t`Merge in progress` });
    }
  }
  const shownFiles = changed.slice(0, MAX_CHANGED_FILE_LINES);
  const hidden = changed.length - shownFiles.length;
  const fetchProblem = status?.remoteFetchProblem;

  const hasVisiblePr = pr !== undefined && isPrVisible(pr.state, worktreePath !== undefined);
  let prBlock = null;
  if (pr && hasVisiblePr) {
    const checksStatus = combineChecksStatus(aggregatePrChecksStatus(checks), pr.checksStatus);
    const mergeStatus = {
      reviewDecision: pr.reviewDecision,
      mergeable: pr.mergeable,
      mergeStateStatus: pr.mergeStateStatus,
    };
    const tone = getPrStatusTone(pr.state, checksStatus, mergeStatus);
    const phrase = describePrStatus(pr.state, checksStatus, mergeStatus);
    const counts = checks && checks.length > 0 ? summarizePrChecks(checks) : undefined;
    const checksLine = counts
      ? [
          ...(counts.passed > 0
            ? [t`${plural(counts.passed, { one: "# passed", other: "# passed" })}`]
            : []),
          ...(counts.failed > 0
            ? [t`${plural(counts.failed, { one: "# failed", other: "# failed" })}`]
            : []),
          ...(counts.active > 0
            ? [t`${plural(counts.active, { one: "# running", other: "# running" })}`]
            : []),
        ].join(" · ")
      : "";
    const head = headBranch ?? status?.branch;
    prBlock = (
      <div className="space-y-0.5">
        <ThreadToolPreviewRows
          rows={[
            {
              key: "pr",
              label: t`Pull request`,
              value: (
                <>
                  #{pr.number}{" "}
                  <span className={PR_TONE_TEXT_CLASS[tone]}>{t(PR_STATUS_LABEL[phrase])}</span>
                </>
              ),
            },
          ]}
        />
        {pr.title ? (
          <p className="truncate text-[11px] leading-4 text-foreground/90" title={pr.title}>
            {pr.title}
          </p>
        ) : null}
        {pr.baseBranch && head ? (
          <p className="truncate font-mono text-[11px] leading-4 text-muted">
            {pr.baseBranch} ← {head}
          </p>
        ) : null}
        {checksLine ? <ThreadToolPreviewNote>{checksLine}</ThreadToolPreviewNote> : null}
      </div>
    );
  }

  const syncAction = status
    ? railGitSyncAction({ status, worktreeSyncAction: visibility?.syncAction })
    : null;
  const runSync = () => {
    if (busy) return;
    if (!worktreePath) {
      gitSync(projectId);
      return;
    }
    if (syncAction === "push") gitPush(projectId, worktreePath);
    else if (syncAction === "pull") gitPull(projectId, worktreePath);
    else gitSync(projectId, worktreePath);
  };
  const ahead = status?.ahead ?? 0;
  const behind = status?.behind ?? 0;
  const syncLabel =
    worktreePath && syncAction ? formatSyncActionLabel(syncAction, ahead, behind) : t`Sync`;
  const syncIcon =
    worktreePath && syncAction === "push"
      ? ArrowUpFromLine
      : worktreePath && syncAction === "pull"
        ? ArrowDownToLine
        : RefreshCw;
  const prUrl = pr && hasVisiblePr ? pr.url : undefined;
  const showCreatePr = !prUrl && worktreePath !== undefined && visibility?.showCreatePr === true;
  const hasActions = syncAction !== null || prUrl !== undefined || showCreatePr;

  return (
    <ThreadToolPreviewCard icon={FileDiff} title={title}>
      <ThreadToolPreviewRows rows={topRows} />
      {shownFiles.length > 0 ? (
        <ThreadToolPreviewItems
          items={[
            ...shownFiles.map((file) => ({
              key: file.path,
              label: (
                <StartTruncatedText className="block font-mono">{file.path}</StartTruncatedText>
              ),
              detail: <DiffStat insertions={file.insertions} deletions={file.deletions} />,
            })),
            ...(hidden > 0
              ? [{ key: "more", label: <span className="text-muted">{t`+${hidden} more`}</span> }]
              : []),
          ]}
        />
      ) : null}
      <ThreadToolPreviewRows rows={bottomRows} />
      {fetchProblem ? (
        <ThreadToolPreviewNote>{t`Couldn't fetch from ${fetchProblem.remote}`}</ThreadToolPreviewNote>
      ) : null}
      {prBlock}
      {hasActions ? (
        <ThreadToolPreviewActions>
          {syncAction !== null ? (
            <ThreadToolPreviewAction
              icon={syncIcon}
              label={syncLabel}
              isPending={busy}
              onPress={runSync}
            />
          ) : null}
          {prUrl && pr ? (
            <ThreadToolPreviewAction
              icon={ExternalLink}
              label={t`Open PR #${pr.number}`}
              onPress={() => {
                openExternalWithFeedback(prUrl);
                closeCard();
              }}
            />
          ) : showCreatePr ? (
            <ThreadToolPreviewAction
              icon={GitPullRequest}
              label={t`Create Pull Request`}
              onPress={() => {
                openGitReview(projectId, worktreePath, threadId);
                closeCard();
              }}
            />
          ) : null}
        </ThreadToolPreviewActions>
      ) : null}
    </ThreadToolPreviewCard>
  );
}
