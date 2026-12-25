import { useState, type ReactNode } from "react";
import {
  ArrowDown,
  ArrowUp,
  FileDiff,
  GitCommitHorizontal,
  GitPullRequest,
  GitPullRequestDraft,
  Link2,
  RefreshCw,
} from "lucide-react";
import { useLingui } from "@lingui/react/macro";
import type { PrData, Project, Thread } from "@/shared/contracts";
import { buildWorktreeLocation } from "@/shared/worktree";
import {
  isPrLookupBlocked,
  resolvePrKey,
  useCommitsAhead,
  useSourceBranch,
} from "@/renderer/state/gitSelectors";
import { useGitStore } from "@/renderer/state/gitStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { isPrActive } from "@/renderer/utils/prStatus";
import { resolveGitPanelStep } from "@/renderer/views/GitReviewOverlay/parts/GitReviewSidebar/parts/gitPanelStep";
import { useGitReviewActions } from "@/renderer/views/GitReviewOverlay/parts/GitReviewSidebar/parts/useGitReviewActions";
import { useSourceBranchData } from "@/renderer/views/GitReviewOverlay/parts/GitReviewSidebar/parts/useSourceBranchData";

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
  supportsReviews: boolean;
  ghAvailable: boolean;
  insertions: number;
  deletions: number;
  onOpenGit: () => void;
  onLinkPr: () => void;
  onRefreshGit: () => void;
}

/**
 * Derives the Thread info Changes dock repo row's contextual git/branch next-action
 * split button and dropdown menu. Per-PR lifecycle controls live directly on each
 * PR row so single- and multi-PR threads stay unambiguous without duplicate buttons.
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
    supportsReviews,
    ghAvailable,
    insertions,
    deletions,
    onOpenGit,
    onLinkPr,
    onRefreshGit,
  } = args;
  const { t } = useLingui();
  const [refreshKey, setRefreshKey] = useState(0);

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
  } else {
    primary = openGitItem;
    if (canCreateStandalonePr) menuItems.push(autoCreatePrItem, autoCreateDraftPrItem);
    appendTrailingItems(false);
  }

  const isBusy =
    actions.prLoading || actions.isCommitting || actions.isSyncing || actions.actionPhase !== null;

  return {
    primary,
    menuItems,
    isBusy,
    actionPhase: actions.actionPhase,
  };
}
