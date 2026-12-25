import { useCallback, useRef, useState, type ReactNode } from "react";
import {
  ArrowUp,
  ArrowUpDown,
  GitBranch,
  GitBranchPlus,
  GitMerge,
  GitPullRequest,
  Link2,
} from "lucide-react";
import { Button, Modal } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import type {
  GitBranchInfo,
  GitStatusResult,
  PrCreateMode,
  Project,
  PrStackHeadPin,
  ThreadPullRequestLink,
} from "@/shared/contracts";
import { branchNameFromRemoteRef } from "@/shared/gitUtils";
import { useAppStore } from "@/renderer/state/appStore";
import { findExperimentByWorktree } from "@/renderer/state/experimentStore";
import { gitReviewActionStoreKey } from "@/renderer/state/gitReviewActionStore";
import { repositoryScopeOf } from "@/renderer/state/projectRepositories/repositoryScope";
import { useGitStore } from "@/renderer/state/gitStore";
import {
  buildBranchPrKey,
  isPrLookupBlocked,
  useCommitsAhead,
  useHasPr,
  usePrBaseBranch,
  usePrHeadSha,
  usePrNumber,
  usePrState,
  useSourceAhead,
  useSourceBranch,
} from "@/renderer/state/gitSelectors";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { useHostSetting } from "@/renderer/state/pairedHostSettings";
import { linkThreadPullRequest, unlinkThreadPullRequest } from "@/renderer/actions/threadPrActions";
import {
  executeThreadPrAction,
  repositoriesMatch,
  resolveMatchingForgeSource,
  resolveThreadPrCapabilities,
  useProjectForgeRepository,
  type ThreadPrControlAction,
} from "@/renderer/actions/threadPrControlActions";
import { PixelLoader } from "@/renderer/components/common";
import { useLinkablePullRequests } from "@/renderer/hooks/useLinkablePullRequests";
import { useScrollFade } from "@/renderer/hooks/useScrollFade";
import { isPrActive } from "@/renderer/utils/prStatus";
import { useSidebar } from "@/renderer/views/MainView/parts/AppShell/AppShell";
import {
  gitReviewColumnClass,
  gitReviewSidebarListScrollClass,
} from "@/renderer/components/layout/sidebarChrome";
import { useDiffTheme } from "../diffBuildClient";

import { ConflictGroup } from "./parts/ConflictGroup";
import { FileGroup } from "./parts/FileGroup";
import { useGitReviewActions } from "./parts/useGitReviewActions";
import { useSourceBranchData } from "./parts/useSourceBranchData";
import { useConflictResolver, type ConflictResolverLaunchInput } from "./parts/useConflictResolver";
import { ConflictResolutionActions } from "./parts/ConflictResolutionActions";
import { CommitPanel } from "./parts/CommitPanel";
import { PanelMenu } from "./parts/PanelMenu";
import { PrActions } from "./parts/PrActions";
import type { PanelAction } from "./parts/PanelActionPopover";
import { SplitActionButton } from "./parts/SplitActionButton";
import { formatSyncCounts, SyncControl } from "./parts/SyncControl";
import { resolveGitPanelStep } from "./parts/gitPanelStep";
import { usePrPanelStack } from "./parts/usePrPanelStack";
import { RestackConfirmModal } from "@/renderer/views/PullRequestsOverlay/detail/RestackConfirmModal";
import { PrSection } from "./parts/PrSection";
import { ThreadPrListSection } from "./parts/ThreadPrListSection";
import { LinkPrModal } from "./parts/LinkPrModal";
import { GithubPollingNotice } from "@/renderer/components/common/GithubPollingNotice";
import { CreatePrModal } from "./parts/CreatePrModal";
import { ActionPhaseLabel } from "./parts/ActionPhaseLabel";
import { GitReviewSection } from "./parts/GitReviewSection";
import { GitReviewFooterNav, GitReviewIconRail } from "./parts/GitReviewSidebarNav";
import { withRepositoryName } from "./parts/repositoryActionLabel";
import { GitReviewPadXProvider } from "./gitReviewPadXContext";
import { MergeStackConfirmDialog } from "@/renderer/views/PullRequestsOverlay/detail/MergeStackConfirmDialog";

const EMPTY_BRANCHES: readonly GitBranchInfo[] = [];

/** Branch-row controls the sidebar owns; a host with its own toolbar places them there. */
export interface GitBranchRowControls {
  sync: ReactNode;
  worktreeActions: readonly PanelAction[];
}

export function GitReviewSidebar(props: {
  project: Project;
  gitStatus: GitStatusResult | undefined;
  selectedFile: string | null;
  selectedStaged: boolean;
  worktreeBranch?: string | undefined;
  worktreePath?: string | undefined;
  onMergeAndRemove?: (() => void) | undefined;
  refreshKey: number;
  onSelectFile: (path: string | null, staged: boolean) => void;
  onClose: () => void;
  onRefresh: () => void;
  onInitRepository?: (() => void | Promise<void>) | undefined;
  onAddRemote?: ((remote: string, url: string) => boolean | Promise<boolean>) | undefined;
  /** Store key for optimistic updates — worktree statusKey or project.id */
  statusKey?: string | undefined;
  /** The repository's name stands beside the sync button. */
  hideSyncName?: boolean;
  mode?: "overlay" | "panel";
  wrapLines?: boolean;
  /** Hide the desktop "Return to app / Hide sidebar" footer (mobile shells
   * provide their own navigation chrome). */
  hideFooterNav?: boolean;
  /** Override conflict-agent launch for remote/mobile shells that cannot queue
   * local renderer threads directly. */
  onLaunchConflictResolverThread?: ((input: ConflictResolverLaunchInput) => void) | undefined;
  /** Optional explicit thread id for linked pull-request actions. */
  threadId?: string | undefined;
  /** Renders the branch row. Without it the sidebar shows a compact row of its own. */
  renderBranchRow?: ((controls: GitBranchRowControls) => ReactNode) | undefined;
  /** Names the repository on the actions when the project has several. */
  repositoryName?: string | undefined;
  /** Runs after a commit, with everything that was asked to follow it. */
  onCommitted?: () => void;
  /** Shown above the changed files. */
  filesHeader?: ReactNode;
  /** `filesHeader` names and counts the files, so a single group needs no label. */
  hideOnlyGroupHeader?: boolean;
}) {
  const {
    project,
    gitStatus,
    selectedFile,
    selectedStaged,
    worktreeBranch,
    worktreePath,
    onMergeAndRemove,
    refreshKey,
    onSelectFile,
    onClose,
    onRefresh,
    onInitRepository,
    onAddRemote,
    statusKey,
    mode = "overlay",
    wrapLines = false,
    hideFooterNav = false,
    onLaunchConflictResolverThread,
    threadId,
    renderBranchRow,
    repositoryName,
    onCommitted,
    filesHeader,
  } = props;
  const { t } = useLingui();
  const storeKey = gitReviewActionStoreKey(project.id, statusKey);
  const isWorktreeStatus = Boolean(statusKey);
  const { isCollapsed } = useSidebar();
  const diffTheme = useDiffTheme();
  const scrollContentRef = useRef<HTMLDivElement>(null);
  const [scrollContentElement, setScrollContentElement] = useState<HTMLDivElement | null>(null);
  const setScrollContent = useCallback((element: HTMLDivElement | null) => {
    scrollContentRef.current = element;
    setScrollContentElement(element);
  }, []);
  const { setScrollContainer, scrollEl, scrollFadeStyle } = useScrollFade<HTMLDivElement>({
    contentRef: scrollContentRef,
    maxFadePx: 10,
  });
  const prCreateMode = useSharedSettings((s) => s.prCreateMode);
  const setPrCreateMode = useSharedSettings((s) => s.setPrCreateMode);
  const commitDefaultAction = useSharedSettings((s) => s.commitDefaultAction);
  const setCommitDefaultAction = useSharedSettings((s) => s.setCommitDefaultAction);

  const supportsReviews = gitStatus?.hasRemote ?? false;
  const ghAvailable = useGitStore((s) => s.ghAvailable[project.id] ?? false);
  const effectiveBranch = worktreeBranch ?? gitStatus?.branch;
  const effectivePrKey =
    worktreePath ?? (gitStatus?.branch ? buildBranchPrKey(project.id) : undefined);
  const activeThread = useAppStore((s) => {
    const explicitThread = threadId ? s.threads.find((item) => item.id === threadId) : undefined;
    if (
      explicitThread &&
      explicitThread.projectId === project.id &&
      explicitThread.worktreePath === worktreePath
    ) {
      return explicitThread;
    }
    if (s.view.kind === "thread") {
      const focused =
        s.focusedPaneId && s.view.panes.includes(s.focusedPaneId)
          ? s.focusedPaneId
          : s.view.panes[0];
      const focusedThread = focused ? s.threads.find((item) => item.id === focused) : undefined;
      if (
        focusedThread &&
        focusedThread.projectId === project.id &&
        focusedThread.worktreePath === worktreePath
      ) {
        return focusedThread;
      }
    }
    if (worktreePath) {
      return s.threads.find(
        (item) =>
          !item.archived && item.projectId === project.id && item.worktreePath === worktreePath,
      );
    }
    return undefined;
  });
  const mainProjectLocation =
    useAppStore((s) => s.projects.find((p) => p.id === project.id)?.location) ?? project.location;
  const activePrSource = useGitStore((s) =>
    effectivePrKey ? s.prData[effectivePrKey]?.source : undefined,
  );
  const preferredMergeMethod = useHostSetting(mainProjectLocation.remoteServerId, "prMergeMethod");
  const projectForgeSource = useProjectForgeRepository(
    mainProjectLocation,
    Boolean(supportsReviews && (activeThread?.pullRequests?.length ?? 0) > 0 && !activePrSource),
  );
  const linkedPrForgeSource = activePrSource ?? projectForgeSource;
  const linkedPrRepository =
    linkedPrForgeSource?.repository ??
    (gitStatus?.remoteInfo?.owner && gitStatus?.remoteInfo?.repo
      ? `${gitStatus.remoteInfo.owner}/${gitStatus.remoteInfo.repo}`
      : undefined);
  const linkedPrCapabilities = resolveThreadPrCapabilities(linkedPrForgeSource);
  const [linkPrModalOpen, setLinkPrModalOpen] = useState(false);
  const linkable = useLinkablePullRequests(
    project,
    linkPrModalOpen && supportsReviews && ghAvailable,
  );
  // Null means the host looked and found none; a failed or pending lookup stays undefined.
  const isPrKnownMissing = useGitStore((s) =>
    effectivePrKey ? s.prData[effectivePrKey] === null : false,
  );
  const hasPr = useHasPr(effectivePrKey);
  const prLookupBlocked = useGitStore((s) => isPrLookupBlocked(s, project.id, effectiveBranch));
  const prNumber = usePrNumber(effectivePrKey);
  const prState = usePrState(effectivePrKey);
  const prHeadSha = usePrHeadSha(effectivePrKey);
  const prBaseBranch = usePrBaseBranch(effectivePrKey);
  const sourceBranch = useSourceBranch(effectivePrKey) ?? null;
  const commitsAhead = useCommitsAhead(effectivePrKey);
  const sourceAhead = useSourceAhead(effectivePrKey);
  const showPrSection = Boolean(supportsReviews && effectiveBranch);

  const mergeConflicting = gitStatus?.mergeInProgress ?? false;
  const mergeConflictFiles = gitStatus?.conflictFiles ?? [];

  const { sourceBranches } = useSourceBranchData({
    project,
    effectiveBranch,
    effectivePrKey,
    supportsReviews,
    ghAvailable,
    preferredSourceBranch: prBaseBranch,
    refreshKey,
    headSha: gitStatus?.headSha,
  });
  const prBranchList = sourceBranches ?? EMPTY_BRANCHES;
  const defaultPrTargetBranch =
    sourceBranch && sourceBranches ? branchNameFromRemoteRef(sourceBranch, sourceBranches) : null;

  const {
    commitMessage,
    setCommitMessage,
    canGenerateMessage,
    isCommitting,
    isGenerating,
    isSyncing,
    isMerging,
    isPullingFromSource,
    isAbortingMerge,
    pullStashCommit,
    prTitle,
    setPrTitle,
    prBody,
    setPrBody,
    prTargetBranch,
    setPrTargetBranch,
    createdPrWatch,
    clearCreatedPrWatch,
    prLoading,
    prPendingAction,
    isGeneratingPr,
    actionPhase,
    handleCommit,
    handleGenerateMessage,
    handleSyncAction,
    handlePushAndCreatePr,
    handleMergeOnly,
    handleMergeAndRemove,
    handlePullFromSource,
    handleAbortMerge,
    handleCreatePr,
    handleCommitAndCreatePr,
    handleMergePr,
    handleEnqueuePr,
    handleDequeuePr,
    handleClosePr,
    handleMarkPrReady,
    handleUpdatePrBranch,
    handleRestackPr,
    handleMergePrStack,
    handleRefreshPr,
    isRefreshingPr,
    handleGeneratePrSummary,
  } = useGitReviewActions({
    project,
    gitStatus,
    worktreeBranch,
    worktreePath,
    storeKey,
    isWorktreeStatus,
    onRefresh,
    onMergeAndRemove,
    effectiveBranch,
    effectivePrKey,
    sourceBranch,
    defaultPrTargetBranch,
    ...(activeThread ? { threadId: activeThread.id } : {}),
  });

  const hidesGroupHeaders =
    props.hideOnlyGroupHeader === true &&
    mergeConflictFiles.length === 0 &&
    ((gitStatus?.staged.length ?? 0) === 0 || (gitStatus?.unstaged.length ?? 0) === 0);

  const { canResolveWithAgent, handleResolveWithAgent } = useConflictResolver({
    project,
    mergeConflictFiles,
    worktreePath,
    worktreeBranch,
    onLaunchResolverThread: onLaunchConflictResolverThread,
  });

  const hasStagedChanges = (gitStatus?.staged.length ?? 0) > 0;
  const hasAnyChanges = hasStagedChanges || (gitStatus?.unstaged.length ?? 0) > 0;
  // Committing stages everything when nothing is staged, which would mark files that
  // still hold conflict markers as resolved.
  const canCommitStaged =
    hasAnyChanges && mergeConflictFiles.length === 0 && !isCommitting && !isGenerating;
  const hasRemote = gitStatus?.hasRemote ?? false;
  const hasTracking = Boolean(gitStatus?.tracking);
  const ahead = gitStatus?.ahead ?? 0;
  const behind = gitStatus?.behind ?? 0;

  // Experiment candidate worktrees merge/pull through the experiment crown
  // flow only — the review surface is view/commit-only for them.
  const isExperimentWorktree = Boolean(
    worktreePath && findExperimentByWorktree(project.id, worktreePath),
  );
  const showMergeActions = Boolean(
    worktreeBranch &&
    worktreePath &&
    !hasAnyChanges &&
    sourceBranch &&
    commitsAhead > 0 &&
    !isExperimentWorktree,
  );
  const showPullFromSource = Boolean(
    effectiveBranch && sourceBranch && sourceAhead > 0 && !isExperimentWorktree,
  );
  // A merged PR only becomes eligible for a follow-up PR after the branch moves
  // past the commit that was last included in that PR. Comparing commit IDs is
  // important here: ahead/behind counts are misleading after squash merges.
  const hasCommitsAfterMergedPr = Boolean(
    prState !== "merged" || (gitStatus?.headSha && prHeadSha && gitStatus.headSha !== prHeadSha),
  );
  const prEligible = Boolean(
    showPrSection &&
    ghAvailable &&
    !prLookupBlocked &&
    sourceBranch &&
    defaultPrTargetBranch &&
    !isPrActive(prState) &&
    hasCommitsAfterMergedPr,
  );
  const showActivePr = Boolean(showPrSection && ghAvailable && hasPr && effectivePrKey);
  const hasActivePr = showActivePr && isPrActive(prState);
  const step = resolveGitPanelStep({
    hasAnyChanges,
    hasRemote,
    hasTracking,
    ahead,
    behind,
    commitsAhead,
    prEligible,
    hasActivePr,
  });
  const prCacheKey = prNumber !== undefined ? `${project.id}#${prNumber}` : undefined;
  // The PR refresh leaves `refreshKey` alone, yet it must renew the stack pins too.
  const [stackRefreshKey, setStackRefreshKey] = useState(0);
  usePrPanelStack({
    enabled: hasActivePr,
    cacheKey: prCacheKey,
    prNumber,
    headSha: prHeadSha,
    baseBranch: prBaseBranch,
    source: activePrSource,
    projectLocation: project.location,
    refreshKey: `${refreshKey}:${stackRefreshKey}`,
  });
  const [bypassPrKey, setBypassPrKey] = useState<string | null>(null);
  const bypassPr = prCacheKey !== undefined && bypassPrKey === prCacheKey;
  const [pendingRestack, setPendingRestack] = useState<PrStackHeadPin[] | null>(null);
  const [pendingStackMerge, setPendingStackMerge] = useState<Parameters<
    typeof handleMergePrStack
  > | null>(null);
  const [createPrModalOpen, setCreatePrModalOpen] = useState(false);
  // In "auto" mode the Create PR button skips the dialog: it auto-generates the
  // title/body and creates the PR in one click (handleCreatePr handles the
  // empty-title generation), showing a spinner meanwhile. Otherwise it opens
  // the dialog as before.
  const isAutoPrMode = prCreateMode === "auto";
  // The button reports the live step of any create-PR flow, not just the
  // one-click mode: the dialog can be dismissed while its summary generation
  // or creation is still running, and this button is then the only control
  // left to show it.
  const createPrPhase =
    actionPhase === "generating-pr-summary" || actionPhase === "creating-pr" ? actionPhase : null;
  const createPrPending = (isAutoPrMode && prLoading) || createPrPhase !== null;
  const runPrMode = (prMode: PrCreateMode) => {
    if (actionPhase) return;
    if (prMode === "auto") void handleCreatePr(false);
    else setCreatePrModalOpen(true);
  };
  // Picking the other mode from the split-button menu both runs it and makes
  // it the sticky default (the same field the Git settings select drives).
  const selectPrMode = (prMode: PrCreateMode) => {
    if (actionPhase) return;
    setPrCreateMode(prMode);
    runPrMode(prMode);
  };
  const initialPrWatch = createdPrWatch?.prNumber === prNumber ? createdPrWatch : undefined;
  const [isInitializingRepo, setIsInitializingRepo] = useState(false);
  const [addRemoteOpen, setAddRemoteOpen] = useState(false);
  const [remoteName, setRemoteName] = useState("origin");
  const [remoteUrl, setRemoteUrl] = useState("");
  const [isAddingRemote, setIsAddingRemote] = useState(false);

  async function handleInitRepository() {
    if (!onInitRepository || isInitializingRepo) return;
    setIsInitializingRepo(true);
    try {
      await onInitRepository();
    } finally {
      setIsInitializingRepo(false);
    }
  }

  async function handleAddRemote() {
    if (!onAddRemote || isAddingRemote) return;
    const remote = remoteName.trim();
    const url = remoteUrl.trim();
    if (!remote || !url) return;

    setIsAddingRemote(true);
    try {
      const ok = await onAddRemote(remote, url);
      if (ok) {
        setAddRemoteOpen(false);
        setRemoteName("origin");
        setRemoteUrl("");
      }
    } finally {
      setIsAddingRemote(false);
    }
  }

  const linkedPullRequests = activeThread?.pullRequests ?? [];
  const showLinkedPrList =
    linkedPullRequests.length > 0 &&
    !(
      linkedPullRequests.length === 1 &&
      showActivePr &&
      linkedPullRequests[0]!.number === prNumber
    );
  const canLinkPr = Boolean(activeThread && supportsReviews && ghAvailable);
  // Every action here works on the same checkout or its remote branch, so they take turns.
  const isBusy = prLoading || actionPhase !== null || isMerging || isAbortingMerge;
  const prActionProps = {
    projectId: project.id,
    prLoading: isBusy,
    pendingAction: prPendingAction,
    bypass: bypassPr,
    handleMergePr,
    handleEnqueuePr,
    handleDequeuePr,
    handleClosePr,
    handleMarkPrReady,
    handleUpdatePrBranch,
    handleRestack: (pins: PrStackHeadPin[]) => {
      if (pins.length > 1) setPendingRestack(pins);
      else void handleRestackPr(pins);
    },
    handleMergeStack: async (...merge: Parameters<typeof handleMergePrStack>) => {
      if (merge[0].length > 1) setPendingStackMerge(merge);
      else await handleMergePrStack(...merge);
    },
  };

  // The commit chain and this one both create the PR directly; with the dialog
  // preference the branch is pushed first and the dialog then opens for review.
  async function pushThenOpenPrDialog() {
    if (await handleSyncAction("push")) setCreatePrModalOpen(true);
  }

  function runLinkedPrAction(link: ThreadPullRequestLink, action: ThreadPrControlAction) {
    const cachedSource =
      useGitStore.getState().prDetails[`${link.projectId}#${link.number}`]?.source;
    const source = resolveMatchingForgeSource(
      link.repository,
      cachedSource,
      activePrSource,
      projectForgeSource,
    );
    const headSha =
      link.number === prNumber && repositoriesMatch(link.repository, activePrSource?.repository)
        ? prHeadSha
        : undefined;
    return executeThreadPrAction({
      projectId: project.id,
      projectLocation: mainProjectLocation,
      prNumber: link.number,
      repository: link.repository,
      ...(linkedPrRepository ? { projectRepository: linkedPrRepository } : {}),
      ...(effectivePrKey ? { prKey: effectivePrKey } : {}),
      ...(headSha ? { headSha } : {}),
      ...(source ? { source } : {}),
      action,
      onAfterAction: () => onRefresh(),
    });
  }

  const footerShowsSync = isSyncing && (step === "sync" || step === "push" || step === "push-pr");
  const branchRowControls: GitBranchRowControls = {
    sync: (
      <SyncControl
        repositoryName={repositoryName}
        hideName={props.hideSyncName ?? false}
        hasRemote={hasRemote}
        hasTracking={hasTracking}
        ahead={ahead}
        behind={behind}
        isSyncing={isSyncing}
        isPullingFromSource={isPullingFromSource}
        actionPhase={actionPhase}
        isBusy={isBusy}
        showPhase={!footerShowsSync}
        {...(showPullFromSource && sourceBranch
          ? { pullSource: { branch: sourceBranch, ahead: sourceAhead } }
          : {})}
        handleSyncAction={handleSyncAction}
        handlePullFromSource={handlePullFromSource}
      />
    ),
    worktreeActions: showMergeActions
      ? [
          {
            id: "merge-only",
            label: t`Merge Worktree`,
            icon: <GitMerge className="size-3.5" />,
            isDisabled: isBusy,
            isPending: isMerging,
            onAction: () => void handleMergeOnly(),
          },
          {
            id: "merge-and-remove",
            label: t`Merge Locally & Remove Worktree`,
            icon: <GitMerge className="size-3.5" />,
            isDisabled: isBusy,
            isPending: isMerging,
            onAction: () => void handleMergeAndRemove(),
          },
        ]
      : [],
  };

  const pushAction: PanelAction = {
    id: "push",
    label: withRepositoryName(ahead > 0 ? t`Push (${ahead})` : t`Push`, repositoryName),
    icon: <ArrowUp className="size-3.5" />,
    isDisabled: isBusy,
    onAction: () => void handleSyncAction("push"),
  };
  const createPrAction: PanelAction = {
    id: "create-pr",
    label: withRepositoryName(isAutoPrMode ? t`Create PR (Auto)` : t`Create PR`, repositoryName),
    icon: <GitPullRequest className="size-3.5" />,
    isDisabled: isBusy,
    isPending: createPrPending,
    onAction: () => runPrMode(prCreateMode),
  };
  const altCreatePrAction: PanelAction = {
    id: "pr-mode",
    label: withRepositoryName(isAutoPrMode ? t`Create PR…` : t`Create PR (Auto)`, repositoryName),
    icon: <GitPullRequest className="size-3.5" />,
    isDisabled: createPrAction.isDisabled,
    onAction: () => selectPrMode(isAutoPrMode ? "dialog" : "auto"),
  };

  function renderStep(): ReactNode {
    if (step === "commit") {
      return (
        <CommitPanel
          hasPendingPullStash={Boolean(pullStashCommit)}
          hasStagedChanges={hasStagedChanges}
          hasRemote={hasRemote}
          commitMessage={commitMessage}
          setCommitMessage={setCommitMessage}
          canCommitStaged={canCommitStaged}
          canGenerateMessage={canGenerateMessage}
          canCreatePr={prEligible}
          commitDefaultAction={commitDefaultAction}
          setCommitDefaultAction={setCommitDefaultAction}
          isCommitting={isCommitting}
          isGenerating={isGenerating}
          prLoading={prLoading}
          actionPhase={actionPhase}
          isBusy={isBusy}
          repositoryName={repositoryName}
          otherSteps={
            prEligible && hasTracking && ahead === 0 ? [createPrAction, altCreatePrAction] : []
          }
          handleCommit={async (addAll, pushAfter) => {
            const committed = await handleCommit(addAll, pushAfter);
            if (committed) onCommitted?.();
            return committed;
          }}
          handleCommitAndCreatePr={async (addAll) => {
            if (await handleCommitAndCreatePr(addAll)) onCommitted?.();
          }}
          handleGenerateMessage={handleGenerateMessage}
        />
      );
    }
    if (step === "pull-request") {
      return <PrActions prKey={effectivePrKey!} {...prActionProps} />;
    }
    if (step === null) return null;
    if (step === "create-pr") {
      return (
        <GitReviewSection>
          <SplitActionButton
            primary={createPrAction}
            status={createPrPhase ? <ActionPhaseLabel phase={createPrPhase} /> : undefined}
            alternatives={[altCreatePrAction]}
            menuLabel={t`Pull request options`}
            menuTriggerLabel={t`More pull request options`}
            isMenuDisabled={createPrAction.isDisabled}
          />
        </GitReviewSection>
      );
    }
    const publishActions: Record<typeof step, PanelAction> = {
      "push-pr": {
        ...pushAction,
        id: "push-pr",
        label: withRepositoryName(t`Push & Create PR`, repositoryName),
        icon: <GitPullRequest className="size-3.5" />,
        onAction: () => void (isAutoPrMode ? handlePushAndCreatePr() : pushThenOpenPrDialog()),
      },
      push: pushAction,
      sync: {
        ...pushAction,
        id: "sync",
        label: withRepositoryName(`${t`Sync`} ${formatSyncCounts(ahead, behind)}`, repositoryName),
        icon: <ArrowUpDown className="size-3.5" />,
        onAction: () => void handleSyncAction("sync"),
      },
    };
    return (
      <GitReviewSection>
        <SplitActionButton
          primary={{ ...publishActions[step], isPending: isSyncing }}
          status={isSyncing && actionPhase ? <ActionPhaseLabel phase={actionPhase} /> : undefined}
          alternatives={step === "push-pr" ? [pushAction] : []}
          menuLabel={t`Sync options`}
          menuTriggerLabel={t`More sync options`}
          isMenuDisabled={pushAction.isDisabled}
        />
      </GitReviewSection>
    );
  }

  return (
    <GitReviewPadXProvider rowPadX="px-2" sectionPadX={mode === "panel" ? "px-2" : "px-0"}>
      <div className="relative h-full">
        {/* Collapsed icon rail */}
        {isCollapsed && <GitReviewIconRail showNav={mode !== "panel"} onClose={onClose} />}

        {/* Expanded: shared git-review column + list scroll (see sidebarChrome) */}
        <div
          className={`${gitReviewColumnClass(mode)} m-git-review-column transition-opacity duration-150 ${isCollapsed ? "invisible opacity-0" : "opacity-100 delay-100"}`}
        >
          {renderBranchRow ? (
            renderBranchRow(branchRowControls)
          ) : gitStatus?.isRepo ? (
            <div
              className={`flex min-h-7 shrink-0 items-center gap-1.5 text-xs text-muted ${mode === "panel" ? "px-2" : ""}`}
            >
              <GitBranch className="size-3 shrink-0" aria-hidden />
              <span className="min-w-0 flex-1 truncate" title={gitStatus.branch}>
                {gitStatus.branch}
              </span>
              {branchRowControls.sync}
              <PanelMenu
                label={t`More branch options`}
                groups={[branchRowControls.worktreeActions]}
              />
            </div>
          ) : null}
          {showActivePr && effectivePrKey ? (
            <PrSection
              prKey={effectivePrKey}
              worktreePath={worktreePath}
              opensInApp={repositoryScopeOf(project) === undefined}
              {...prActionProps}
              footerOwnsNextStep={step === "pull-request"}
              onBypassChange={(bypass) => setBypassPrKey(bypass ? (prCacheKey ?? null) : null)}
              onRefreshPr={handleRefreshPr}
              onRefreshStack={() => setStackRefreshKey((key) => key + 1)}
              isRefreshingPr={isRefreshingPr}
              {...(canLinkPr && !showLinkedPrList
                ? { onLinkPr: () => setLinkPrModalOpen(true) }
                : {})}
              {...(initialPrWatch
                ? { initialWatch: initialPrWatch.watch, onInitialWatchUsed: clearCreatedPrWatch }
                : {})}
            />
          ) : canLinkPr && !showLinkedPrList ? (
            <GitReviewSection>
              <div className="flex items-center gap-2 text-xs text-muted">
                <GitPullRequest className="size-3.5 shrink-0" aria-hidden />
                <span className="min-w-0 flex-1 truncate">
                  {isPrKnownMissing ? <Trans>No pull request</Trans> : <Trans>Pull request</Trans>}
                </span>
                <Button
                  size="sm"
                  variant="tertiary"
                  className="h-6 min-h-0 shrink-0 gap-1 px-2 text-[11px] font-medium"
                  onPress={() => setLinkPrModalOpen(true)}
                >
                  <Link2 className="size-3" />
                  <Trans>Link PR…</Trans>
                </Button>
              </div>
            </GitReviewSection>
          ) : null}
          {showLinkedPrList && activeThread ? (
            <ThreadPrListSection
              projectId={project.id}
              currentRepository={linkedPrRepository}
              worktreePath={worktreePath}
              pullRequests={linkedPullRequests}
              activePrNumber={showActivePr ? prNumber : undefined}
              onLinkPr={canLinkPr ? () => setLinkPrModalOpen(true) : undefined}
              supportsMergeQueue={
                linkedPrCapabilities.supportsMergeQueue ||
                linkedPullRequests.some(
                  (item) => item.isInMergeQueue || item.mergeQueue !== undefined,
                )
              }
              mergeMethods={linkedPrCapabilities.mergeMethods}
              preferredMergeMethod={preferredMergeMethod}
              onUnlink={async (link: ThreadPullRequestLink) => {
                await unlinkThreadPullRequest({
                  threadId: activeThread.id,
                  projectId: link.projectId,
                  repository: link.repository,
                  prNumber: link.number,
                });
              }}
              onMarkReady={
                linkedPrCapabilities.canMarkReady
                  ? (link) => runLinkedPrAction(link, { kind: "ready" })
                  : undefined
              }
              onConvertToDraft={
                linkedPrCapabilities.canConvertToDraft
                  ? (link) => runLinkedPrAction(link, { kind: "draft" })
                  : undefined
              }
              onClose={(link) => runLinkedPrAction(link, { kind: "close" })}
              onReopen={
                linkedPrCapabilities.canReopen
                  ? (link) => runLinkedPrAction(link, { kind: "reopen" })
                  : undefined
              }
              onUpdateBranch={
                linkedPrCapabilities.canUpdateBranch
                  ? (link) =>
                      runLinkedPrAction(link, {
                        kind: "update-branch",
                        rebase: linkedPrCapabilities.updateBranchWithRebase,
                      })
                  : undefined
              }
              onMerge={
                linkedPrCapabilities.mergeMethods.length > 0
                  ? (link, method) => runLinkedPrAction(link, { kind: "merge", method })
                  : undefined
              }
              onEnqueue={(link) => runLinkedPrAction(link, { kind: "enqueue" })}
              onDequeue={(link) => runLinkedPrAction(link, { kind: "dequeue" })}
            />
          ) : null}

          <div
            ref={setScrollContainer}
            className={`${gitReviewSidebarListScrollClass()}`}
            style={scrollFadeStyle}
          >
            <div ref={setScrollContent} className="relative min-h-full space-y-2">
              {filesHeader}
              {mergeConflicting && mergeConflictFiles.length > 0 && (
                <ConflictGroup
                  files={mergeConflictFiles}
                  project={project}
                  selectedFile={selectedFile}
                  worktreePath={worktreePath}
                  worktreeBranch={worktreeBranch}
                  onSelectFile={onSelectFile}
                  onRefresh={onRefresh}
                  storeKey={storeKey}
                  isWorktree={isWorktreeStatus}
                  mode={mode}
                  diffTheme={diffTheme}
                  wrapLines={wrapLines}
                  scrollElement={scrollEl}
                  scrollContentElement={scrollContentElement}
                />
              )}
              {gitStatus && gitStatus.staged.length > 0 && (
                <FileGroup
                  title={t`Staged`}
                  repositoryName={repositoryName}
                  hideHeader={hidesGroupHeaders}
                  count={gitStatus.staged.length}
                  staged
                  files={gitStatus.staged}
                  project={project}
                  selectedFile={selectedStaged ? selectedFile : null}
                  onSelectFile={onSelectFile}
                  onRefresh={onRefresh}
                  storeKey={storeKey}
                  isWorktree={isWorktreeStatus}
                  worktreePath={worktreePath}
                  worktreeBranch={worktreeBranch}
                  mode={mode}
                  diffTheme={diffTheme}
                  wrapLines={wrapLines}
                  scrollElement={scrollEl}
                  scrollContentElement={scrollContentElement}
                />
              )}
              {gitStatus && gitStatus.unstaged.length > 0 && (
                <FileGroup
                  title={t`Changes`}
                  repositoryName={repositoryName}
                  hideHeader={hidesGroupHeaders}
                  count={gitStatus.unstaged.length}
                  staged={false}
                  files={gitStatus.unstaged}
                  project={project}
                  selectedFile={!selectedStaged ? selectedFile : null}
                  onSelectFile={onSelectFile}
                  onRefresh={onRefresh}
                  storeKey={storeKey}
                  isWorktree={isWorktreeStatus}
                  worktreePath={worktreePath}
                  worktreeBranch={worktreeBranch}
                  mode={mode}
                  diffTheme={diffTheme}
                  wrapLines={wrapLines}
                  scrollElement={scrollEl}
                  scrollContentElement={scrollContentElement}
                />
              )}
              {gitStatus && !gitStatus.isRepo && (
                <div
                  className={`absolute inset-0 flex flex-col items-center justify-center gap-3 text-center text-xs text-muted/60 ${mode === "panel" ? "px-4" : "px-2"}`}
                >
                  <span>
                    <Trans>Not a git repository</Trans>
                  </span>
                  {onInitRepository && (
                    <Button
                      size="sm"
                      variant="tertiary"
                      className="justify-center"
                      isDisabled={isInitializingRepo}
                      isPending={isInitializingRepo}
                      onPress={() => void handleInitRepository()}
                    >
                      {({ isPending }) =>
                        isPending ? (
                          <PixelLoader size="xs" />
                        ) : (
                          <>
                            <GitBranchPlus className="size-3.5" />
                            <Trans>Initialize Repository</Trans>
                          </>
                        )
                      }
                    </Button>
                  )}
                </div>
              )}
              {gitStatus &&
                gitStatus.isRepo &&
                gitStatus.staged.length === 0 &&
                gitStatus.unstaged.length === 0 &&
                !mergeConflicting && (
                  <div
                    className={`absolute inset-0 flex flex-col items-center justify-center gap-1 text-center text-xs text-muted/60 ${mode === "panel" ? "px-4" : "px-2"}`}
                  >
                    <span className="text-foreground/80">
                      <Trans>Working tree clean</Trans>
                    </span>
                    <span>
                      {hasRemote ? (
                        <Trans>File changes will appear here.</Trans>
                      ) : (
                        <Trans>No remote configured. Add a remote to enable push and pull.</Trans>
                      )}
                    </span>
                    {!hasRemote && onAddRemote && (
                      <Button
                        size="sm"
                        variant="tertiary"
                        className="mt-2 justify-center"
                        onPress={() => setAddRemoteOpen(true)}
                      >
                        <Link2 className="size-3.5" />
                        <Trans>Add Remote</Trans>
                      </Button>
                    )}
                  </div>
                )}
            </div>
          </div>

          {mergeConflicting && mergeConflictFiles.length > 0 && (
            <ConflictResolutionActions
              canResolveWithAgent={canResolveWithAgent}
              isAbortingMerge={isAbortingMerge}
              onResolveWithAgent={handleResolveWithAgent}
              onAbortMerge={handleAbortMerge}
            />
          )}

          <GithubPollingNotice
            project={project}
            branch={showPrSection && ghAvailable ? effectiveBranch : undefined}
            onRecovered={onRefresh}
          />
          {renderStep()}
          {pendingRestack ? (
            <RestackConfirmModal
              isOpen
              onOpenChange={(isOpen) => {
                if (!isOpen) setPendingRestack(null);
              }}
              layerCount={pendingRestack.length}
              onConfirm={() => void handleRestackPr(pendingRestack)}
            />
          ) : null}
          {pendingStackMerge ? (
            <MergeStackConfirmDialog
              isOpen
              onClose={() => setPendingStackMerge(null)}
              layerCount={pendingStackMerge[0].length}
              method={pendingStackMerge[1]}
              onConfirm={() => void handleMergePrStack(...pendingStackMerge)}
            />
          ) : null}

          {activeThread && linkPrModalOpen && (
            <LinkPrModal
              isOpen={linkPrModalOpen}
              onOpenChange={setLinkPrModalOpen}
              project={project}
              repository={activePrSource?.repository}
              linkable={linkable}
              linkedNumbers={new Set((activeThread.pullRequests ?? []).map((item) => item.number))}
              onLink={async (link) => {
                await linkThreadPullRequest(activeThread.id, link, { force: true });
              }}
            />
          )}

          <CreatePrModal
            isOpen={createPrModalOpen}
            onOpenChange={setCreatePrModalOpen}
            effectiveBranch={effectiveBranch}
            defaultTargetBranch={defaultPrTargetBranch}
            prTitle={prTitle}
            setPrTitle={setPrTitle}
            prBody={prBody}
            setPrBody={setPrBody}
            prTargetBranch={prTargetBranch}
            setPrTargetBranch={setPrTargetBranch}
            prLoading={prLoading}
            isGeneratingPr={isGeneratingPr}
            actionPhase={actionPhase}
            canGenerateMessage={canGenerateMessage}
            branchList={prBranchList}
            handleCreatePr={handleCreatePr}
            handleGeneratePrSummary={handleGeneratePrSummary}
          />

          {addRemoteOpen && (
            <Modal.Backdrop isOpen={addRemoteOpen} onOpenChange={setAddRemoteOpen}>
              <Modal.Container>
                <Modal.Dialog className="sm:max-w-[420px]">
                  <Modal.CloseTrigger />
                  <Modal.Header>
                    <Modal.Heading>
                      <Trans>Add Remote</Trans>
                    </Modal.Heading>
                  </Modal.Header>
                  <Modal.Body className="p-4">
                    <div className="flex flex-col gap-3">
                      <label
                        htmlFor="git-add-remote-name"
                        className="flex flex-col gap-1 text-xs text-muted"
                      >
                        <span>
                          <Trans>Remote name</Trans>
                        </span>
                        <input
                          id="git-add-remote-name"
                          aria-label={t`Remote name`}
                          className="h-8 rounded-md form-field px-2 text-xs text-foreground outline-none transition-colors placeholder:text-field-placeholder"
                          value={remoteName}
                          onChange={(event) => setRemoteName(event.target.value)}
                        />
                      </label>
                      <label
                        htmlFor="git-add-remote-url"
                        className="flex flex-col gap-1 text-xs text-muted"
                      >
                        <span>
                          <Trans>Remote URL</Trans>
                        </span>
                        <input
                          id="git-add-remote-url"
                          aria-label={t`Remote URL`}
                          className="h-8 rounded-md form-field px-2 text-xs text-foreground outline-none transition-colors placeholder:text-field-placeholder"
                          placeholder="git@github.com:owner/repo.git"
                          value={remoteUrl}
                          onChange={(event) => setRemoteUrl(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === "Enter") {
                              event.preventDefault();
                              void handleAddRemote();
                            }
                          }}
                        />
                      </label>
                    </div>
                  </Modal.Body>
                  <Modal.Footer>
                    <Button slot="close" variant="ghost" className="text-muted">
                      <Trans>Cancel</Trans>
                    </Button>
                    <Button
                      variant="tertiary"
                      isDisabled={isAddingRemote || !remoteName.trim() || !remoteUrl.trim()}
                      isPending={isAddingRemote}
                      onPress={() => void handleAddRemote()}
                    >
                      {({ isPending }) => (
                        <>
                          {isPending ? <PixelLoader size="xs" /> : <Link2 className="size-3.5" />}
                          <Trans>Add Remote</Trans>
                        </>
                      )}
                    </Button>
                  </Modal.Footer>
                </Modal.Dialog>
              </Modal.Container>
            </Modal.Backdrop>
          )}

          {mode !== "panel" && !hideFooterNav && <GitReviewFooterNav onClose={onClose} />}
        </div>
      </div>
    </GitReviewPadXProvider>
  );
}
