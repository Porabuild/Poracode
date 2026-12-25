import { useState, type ReactNode } from "react";
import {
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  Eye,
  FileDiff,
  GitCommitHorizontal,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  Link2,
  RefreshCw,
} from "lucide-react";
import { useLingui } from "@lingui/react/macro";
import type { ForgeRepository, PrData, Project, Thread } from "@/shared/contracts";
import { buildWorktreeLocation } from "@/shared/worktree";
import {
  repositoriesMatch,
  resolveMatchingForgeSource,
  resolveThreadPrCapabilities,
  type ThreadPrControlAction,
} from "@/renderer/actions/threadPrControlActions";
import { PrStateIcon } from "@/renderer/components/common/PrStateIcon";
import {
  isPrLookupBlocked,
  resolvePrKey,
  useCommitsAhead,
  useSourceBranch,
} from "@/renderer/state/gitSelectors";
import { useGitStore } from "@/renderer/state/gitStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { derivePrControlFlags, isPrActive } from "@/renderer/utils/prStatus";
import { resolveGitPanelStep } from "@/renderer/views/GitReviewOverlay/parts/GitReviewSidebar/parts/gitPanelStep";
import { useGitReviewActions } from "@/renderer/views/GitReviewOverlay/parts/GitReviewSidebar/parts/useGitReviewActions";
import { useSourceBranchData } from "@/renderer/views/GitReviewOverlay/parts/GitReviewSidebar/parts/useSourceBranchData";
import type { ThreadWorkspacePullRequestItem } from "./ThreadDetailsDocks";

export interface ThreadChangesQuickAction {
  id: string;
  label: string;
  icon?: ReactNode;
  variant?: "danger";
  onPress: () => void;
}

export type ThreadChangesMenuEntry = ThreadChangesQuickAction | { type: "separator"; id: string };

export interface UseThreadChangesQuickActionsArgs {
  threadId: string;
  thread: Thread | undefined;
  project: Project;
  projectId: string;
  worktreePath: string | undefined;
  branch: string | undefined;
  livePr: PrData | null | undefined;
  pullRequests: readonly ThreadWorkspacePullRequestItem[];
  supportsReviews: boolean;
  ghAvailable: boolean;
  projectForgeSource: ForgeRepository | undefined;
  projectRepository: string | undefined;
  insertions: number;
  deletions: number;
  onOpenGit: () => void;
  onOpenPr: (item: ThreadWorkspacePullRequestItem) => void;
  onRunPrAction: (
    item: ThreadWorkspacePullRequestItem,
    action: ThreadPrControlAction,
  ) => Promise<void>;
  onLinkPr: () => void;
  onRefreshGit: () => void;
}

/**
 * Derives the Thread info Changes dock's contextual next-action split button
 * and dropdown menu from the shared Git/PR step logic.
 */
export function useThreadChangesQuickActions(args: UseThreadChangesQuickActionsArgs) {
  const {
    threadId,
    thread,
    project,
    projectId,
    worktreePath,
    branch,
    livePr,
    pullRequests,
    supportsReviews,
    ghAvailable,
    projectForgeSource,
    projectRepository,
    insertions,
    deletions,
    onOpenGit,
    onOpenPr,
    onRunPrAction,
    onLinkPr,
    onRefreshGit,
  } = args;
  const { t } = useLingui();
  const [refreshKey, setRefreshKey] = useState(0);
  const [headerPrPending, setHeaderPrPending] = useState(false);

  const commitDefaultAction = useSharedSettings((s) => s.commitDefaultAction);
  const gitStatus = useGitStore((s) =>
    worktreePath ? s.worktreeStatuses[worktreePath] : s.statuses[projectId],
  );
  const prLookupBlocked = useGitStore((s) => isPrLookupBlocked(s, projectId, branch));

  const prKey = resolvePrKey(projectId, worktreePath);
  const storeKey = worktreePath ?? projectId;
  const effectiveProject: Project = worktreePath
    ? { ...project, location: buildWorktreeLocation(project.location, worktreePath) }
    : project;

  const sourceBranch = useSourceBranch(prKey) ?? null;
  const commitsAhead = useCommitsAhead(prKey);

  useSourceBranchData({
    project: effectiveProject,
    effectiveBranch: branch,
    effectivePrKey: prKey,
    supportsReviews,
    ghAvailable,
    preferredSourceBranch: livePr?.baseBranch,
    fetchBranches: false,
    pollPr: false,
    refreshKey,
    headSha: gitStatus?.headSha,
  });

  const defaultPrTargetBranch = sourceBranch ? sourceBranch.replace(/^origin\//, "") : null;

  function handleRefresh() {
    setRefreshKey((k) => k + 1);
    onRefreshGit();
  }

  const actions = useGitReviewActions({
    project: effectiveProject,
    gitStatus,
    worktreeBranch: thread?.worktreeBranch,
    worktreePath,
    storeKey,
    isWorktreeStatus: Boolean(worktreePath),
    onRefresh: handleRefresh,
    onMergeAndRemove: undefined,
    effectiveBranch: branch,
    effectivePrKey: prKey,
    sourceBranch,
    defaultPrTargetBranch,
    threadId,
  });

  const hasChanges =
    insertions > 0 ||
    deletions > 0 ||
    (gitStatus?.staged.length ?? 0) > 0 ||
    (gitStatus?.unstaged.length ?? 0) > 0;
  const hasMergeConflicts = Boolean(
    gitStatus?.mergeInProgress || (gitStatus?.conflictFiles?.length ?? 0) > 0,
  );
  const canDirectCommit =
    !hasMergeConflicts && (actions.canGenerateMessage || Boolean(actions.commitMessage.trim()));
  const addAll = (gitStatus?.staged.length ?? 0) === 0;
  const hasRemote = gitStatus?.hasRemote ?? false;
  const hasTracking = Boolean(gitStatus?.tracking);
  const ahead = gitStatus?.ahead ?? 0;
  const behind = gitStatus?.behind ?? 0;
  const hasActiveBranchPr = Boolean(livePr && isPrActive(livePr.state));
  const hasCommitsAfterMergedPr =
    livePr?.state !== "merged" ||
    Boolean(gitStatus?.headSha && livePr.headSha && gitStatus.headSha !== livePr.headSha);
  const resolvedTargetBranch = actions.prTargetBranch || defaultPrTargetBranch;
  const prEligible = Boolean(
    supportsReviews &&
    ghAvailable &&
    !prLookupBlocked &&
    hasRemote &&
    branch &&
    !hasActiveBranchPr &&
    hasCommitsAfterMergedPr &&
    resolvedTargetBranch &&
    branch !== resolvedTargetBranch,
  );
  const canCreateStandalonePr = prEligible && commitsAhead > 0;
  const canLinkPr = Boolean(supportsReviews && ghAvailable && thread);
  const step = resolveGitPanelStep({
    hasAnyChanges: hasChanges,
    hasRemote,
    hasTracking,
    ahead,
    behind,
    commitsAhead,
    prEligible,
    hasActivePr: hasActiveBranchPr,
  });

  const activeControllablePrs = pullRequests.filter(
    (item) =>
      item.projectId === projectId &&
      repositoriesMatch(item.repository, projectRepository) &&
      isPrActive(item.state),
  );
  // When a thread tracks 2+ active PRs, keep the repo header focused on git/branch
  // actions (falling back to Open Git when clean) rather than ambiguously mutating
  // one PR — each PR row owns its own inline quick action and controls menu.
  const hasMultipleActivePrs = activeControllablePrs.length > 1;
  const firstPr = pullRequests[0];
  const activePrItem = hasMultipleActivePrs
    ? undefined
    : ((hasActiveBranchPr && livePr
        ? pullRequests.find(
            (item) =>
              item.projectId === projectId &&
              item.number === livePr.number &&
              repositoriesMatch(item.repository, livePr.source?.repository ?? projectRepository),
          )
        : undefined) ??
      (step === null &&
      firstPr &&
      firstPr.projectId === projectId &&
      repositoriesMatch(firstPr.repository, projectRepository) &&
      isPrActive(firstPr.state)
        ? firstPr
        : undefined));

  const activePrSource = activePrItem
    ? resolveMatchingForgeSource(
        activePrItem.repository,
        activePrItem.source,
        livePr?.source,
        projectForgeSource,
      )
    : undefined;
  const activePrCaps = resolveThreadPrCapabilities(activePrSource);
  const activePrFlags = activePrItem ? derivePrControlFlags(activePrItem) : null;
  const activePrSupportsQueue = activePrSource
    ? activePrCaps.supportsMergeQueue
    : Boolean(
        activePrItem &&
        (activePrItem.isInMergeQueue ||
          activePrItem.mergeQueue !== undefined ||
          activePrItem.mergeQueueRemoval !== undefined),
      );

  function runHeaderPrAction(item: ThreadWorkspacePullRequestItem, action: ThreadPrControlAction) {
    if (headerPrPending) return;
    setHeaderPrPending(true);
    void onRunPrAction(item, action).finally(() => setHeaderPrPending(false));
  }

  async function createPrAutomatically(isDraft: boolean) {
    if (!hasTracking || ahead > 0) {
      await actions.handlePushAndCreatePr(isDraft);
      return;
    }
    await actions.handleCreatePr(isDraft);
  }

  const openGitItem: ThreadChangesQuickAction = {
    id: "open-git",
    label: t`Open Git`,
    icon: <FileDiff className="size-3.5" />,
    onPress: onOpenGit,
  };
  const linkPrItem: ThreadChangesQuickAction = {
    id: "link-pr",
    label: t`Link PR…`,
    icon: <Link2 className="size-3.5" />,
    onPress: onLinkPr,
  };
  const autoCreatePrItem: ThreadChangesQuickAction = {
    id: "create-pr",
    label: t`Create PR`,
    icon: <GitPullRequest className="size-3.5" />,
    onPress: () => void createPrAutomatically(false),
  };
  const autoCreateDraftPrItem: ThreadChangesQuickAction = {
    id: "create-draft-pr",
    label: t`Create Draft PR`,
    icon: <GitPullRequestDraft className="size-3.5" />,
    onPress: () => void createPrAutomatically(true),
  };

  let primary: ThreadChangesQuickAction = openGitItem;
  const menuItems: ThreadChangesMenuEntry[] = [];

  function appendTrailingItems(includeOpenGit: boolean) {
    if (canLinkPr) menuItems.push(linkPrItem);
    if (includeOpenGit) {
      if (menuItems.length > 0) menuItems.push({ type: "separator", id: "sep-git" });
      menuItems.push(openGitItem);
    }
  }

  if (step === "commit") {
    if (canDirectCommit) {
      const commitOnly: ThreadChangesQuickAction = {
        id: "commit",
        label: t`Commit`,
        icon: <GitCommitHorizontal className="size-3.5" />,
        onPress: () => void actions.handleCommit(addAll, false),
      };
      const commitPush: ThreadChangesQuickAction = {
        id: "commit-push",
        label: t`Commit & Push`,
        icon: <GitCommitHorizontal className="size-3.5" />,
        onPress: () => void actions.handleCommit(addAll, true),
      };
      const commitPr: ThreadChangesQuickAction = {
        id: "commit-pr",
        label: t`Commit & Create PR`,
        icon: <GitPullRequest className="size-3.5" />,
        onPress: () => void actions.handleCommitAndCreatePr(addAll),
      };
      if (commitDefaultAction === "commit-push-pr" && prEligible) {
        primary = commitPr;
        if (hasRemote) menuItems.push(commitPush);
        menuItems.push(commitOnly);
      } else if (commitDefaultAction === "commit-push" && hasRemote) {
        primary = commitPush;
        if (prEligible) menuItems.push(commitPr);
        menuItems.push(commitOnly);
      } else {
        primary = commitOnly;
        if (hasRemote) menuItems.push(commitPush);
        if (prEligible) menuItems.push(commitPr);
      }
      if (canCreateStandalonePr) menuItems.push(autoCreatePrItem, autoCreateDraftPrItem);
      appendTrailingItems(true);
    } else {
      primary = openGitItem;
      if (canCreateStandalonePr) menuItems.push(autoCreatePrItem, autoCreateDraftPrItem);
      appendTrailingItems(false);
    }
  } else if (step === "push-pr") {
    primary = {
      id: "push-pr",
      label: t`Push & Create PR`,
      icon: <GitPullRequest className="size-3.5" />,
      onPress: () => void actions.handlePushAndCreatePr(),
    };
    menuItems.push(autoCreateDraftPrItem, {
      id: "push",
      label: ahead > 0 ? t`Push (${ahead})` : t`Push`,
      icon: <ArrowUp className="size-3.5" />,
      onPress: () => void actions.handleSyncAction("push"),
    });
    appendTrailingItems(true);
  } else if (step === "create-pr") {
    primary = autoCreatePrItem;
    menuItems.push(autoCreateDraftPrItem);
    appendTrailingItems(true);
  } else if (step === "push") {
    primary = {
      id: "push",
      label: ahead > 0 ? t`Push (${ahead})` : t`Push`,
      icon: <ArrowUp className="size-3.5" />,
      onPress: () => void actions.handleSyncAction("push"),
    };
    if (canCreateStandalonePr) {
      menuItems.push(autoCreatePrItem, autoCreateDraftPrItem);
    }
    if (activePrItem && activePrFlags?.isDraft && activePrCaps.canMarkReady) {
      menuItems.push({
        id: "ready",
        label: t`Ready for review`,
        icon: <CheckCircle2 className="size-3.5" />,
        onPress: () => runHeaderPrAction(activePrItem, { kind: "ready" }),
      });
    }
    appendTrailingItems(true);
  } else if (step === "sync") {
    const isBoth = ahead > 0 && behind > 0;
    primary = {
      id: "sync",
      label: isBoth ? t`Sync` : t`Pull`,
      icon: isBoth ? <RefreshCw className="size-3.5" /> : <ArrowDown className="size-3.5" />,
      onPress: () => void actions.handleSyncAction(isBoth ? "sync" : "pull"),
    };
    if (ahead > 0) {
      menuItems.push({
        id: "push",
        label: t`Push (${ahead})`,
        icon: <ArrowUp className="size-3.5" />,
        onPress: () => void actions.handleSyncAction("push"),
      });
    }
    if (canCreateStandalonePr) menuItems.push(autoCreatePrItem, autoCreateDraftPrItem);
    appendTrailingItems(true);
  } else if (activePrItem && activePrFlags) {
    const openReviewItem: ThreadChangesQuickAction = {
      id: "open-review",
      label: t`Open review`,
      icon: <Eye className="size-3.5" />,
      onPress: () => onOpenPr(activePrItem),
    };
    const closePrItem: ThreadChangesQuickAction = {
      id: "close-pr",
      label: t`Close pull request`,
      icon: <GitPullRequestClosed className="size-3.5" />,
      variant: "danger",
      onPress: () => runHeaderPrAction(activePrItem, { kind: "close" }),
    };
    const enqueueItem: ThreadChangesQuickAction = {
      id: "enqueue",
      label: t`Add to merge queue`,
      icon: <PrStateIcon state="open" isInMergeQueue size={14} />,
      onPress: () => runHeaderPrAction(activePrItem, { kind: "enqueue" }),
    };
    const dequeueItem: ThreadChangesQuickAction = {
      id: "dequeue",
      label: t`Remove from merge queue`,
      icon: <PrStateIcon state="open" isInMergeQueue size={14} />,
      onPress: () => runHeaderPrAction(activePrItem, { kind: "dequeue" }),
    };
    const draftItem: ThreadChangesQuickAction = {
      id: "draft",
      label: t`Convert to draft`,
      icon: <GitPullRequestDraft className="size-3.5" />,
      onPress: () => runHeaderPrAction(activePrItem, { kind: "draft" }),
    };

    if (activePrFlags.isDraft) {
      if (activePrCaps.canMarkReady) {
        primary = {
          id: "ready",
          label: t`Ready for review`,
          icon: <CheckCircle2 className="size-3.5" />,
          onPress: () => runHeaderPrAction(activePrItem, { kind: "ready" }),
        };
        menuItems.push(openReviewItem, closePrItem);
      } else {
        primary = openReviewItem;
        menuItems.push(closePrItem);
      }
    } else if (activePrFlags.isBehind && activePrCaps.canUpdateBranch) {
      primary = {
        id: "update-branch",
        label: t`Update branch`,
        icon: <RefreshCw className="size-3.5" />,
        onPress: () =>
          runHeaderPrAction(activePrItem, {
            kind: "update-branch",
            rebase: activePrCaps.updateBranchWithRebase,
          }),
      };
      menuItems.push(openReviewItem);
      if (activePrSupportsQueue && !activePrFlags.isEnqueueBlocked) menuItems.push(enqueueItem);
      if (activePrCaps.canConvertToDraft) menuItems.push(draftItem);
      menuItems.push(closePrItem);
    } else if (
      activePrSupportsQueue &&
      !activePrFlags.isQueued &&
      !activePrFlags.isEnqueueBlocked &&
      livePr?.isMergeQueueEnabled
    ) {
      primary = enqueueItem;
      menuItems.push(openReviewItem);
      if (activePrCaps.canConvertToDraft) menuItems.push(draftItem);
      menuItems.push(closePrItem);
    } else {
      primary = openReviewItem;
      if (activePrSupportsQueue && activePrFlags.isQueued) {
        menuItems.push(dequeueItem);
      } else if (
        activePrSupportsQueue &&
        !activePrFlags.isQueued &&
        !activePrFlags.isEnqueueBlocked
      ) {
        menuItems.push(enqueueItem);
      }
      if (!activePrFlags.isQueued && activePrCaps.canConvertToDraft) menuItems.push(draftItem);
      menuItems.push(closePrItem);
    }
    appendTrailingItems(true);
  } else {
    primary = openGitItem;
    if (canCreateStandalonePr) menuItems.push(autoCreatePrItem, autoCreateDraftPrItem);
    appendTrailingItems(false);
  }

  const isBusy =
    actions.prLoading ||
    actions.isCommitting ||
    actions.isSyncing ||
    actions.actionPhase !== null ||
    headerPrPending;

  return {
    primary,
    menuItems,
    isBusy,
    actionPhase: actions.actionPhase,
  };
}
