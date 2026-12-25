import { useState } from "react";
import { Button, ButtonGroup, Dropdown, Label, Separator } from "@heroui/react";
import { ChevronDown, ChevronRight, FileDiff } from "lucide-react";
import { Trans, useLingui } from "@lingui/react/macro";
import type {
  GitStatusResult,
  PrData,
  Project,
  Thread,
  ThreadPullRequestLink,
} from "@/shared/contracts";
import { buildWorktreeLocation } from "@/shared/worktree";
import { refreshGitStatusForWorktree } from "@/renderer/actions/gitCommandRunner";
import { showGitReviewPanel } from "@/renderer/actions/panelActions";
import { linkThreadPullRequest, unlinkThreadPullRequest } from "@/renderer/actions/threadPrActions";
import {
  executeThreadPrAction,
  repositoriesMatch,
  resolveMatchingForgeSource,
  resolveThreadPrCapabilities,
  useProjectForgeRepository,
  type ThreadPrControlAction,
  type ThreadPrControlActionKind,
} from "@/renderer/actions/threadPrControlActions";
import { readBridge } from "@/renderer/bridge";
import { DiffStat, PixelLoader } from "@/renderer/components/common";
import { PrStateIcon } from "@/renderer/components/common/PrStateIcon";
import { useLinkablePullRequests } from "@/renderer/hooks/useLinkablePullRequests";
import { useScrollFade } from "@/renderer/hooks/useScrollFade";
import { resolvePrKey, useCommitsAhead } from "@/renderer/state/gitSelectors";
import { useProjectRepositoriesStore } from "@/renderer/state/projectRepositories/projectRepositoriesStore";
import type { RepositoryChanges } from "@/renderer/hooks/useThreadRepositories";
import { useGitStore } from "@/renderer/state/gitStore";
import { refreshPrAfterForgeActivity } from "@/renderer/state/gitRefresh";
import { useHostSetting } from "@/renderer/state/pairedHostSettings";
import { useProject, useThread } from "@/renderer/state/useThread";
import { openExternalWithFeedback } from "@/renderer/utils/openExternal";
import { isPrVisible, getPrStatusTone } from "@/renderer/utils/prStatus";
import { ActionPhaseLabel } from "@/renderer/views/GitReviewOverlay/parts/GitReviewSidebar/parts/ActionPhaseLabel";
import { LinkPrModal } from "@/renderer/views/GitReviewOverlay/parts/GitReviewSidebar/parts/LinkPrModal";
import { useThreadPullRequests, type ThreadWorkspacePullRequestItem } from "./ThreadDetailsDocks";
import { ThreadPrRow } from "./ThreadPrRow";
import { useThreadChanges } from "./useThreadChanges";
import {
  ThreadDockBody,
  ThreadDockCollapseButton,
  ThreadDockHeader,
  ThreadDockSection,
} from "./ThreadDockUI";
import { useThreadChangesQuickActions } from "./useThreadChangesQuickActions";
import { openPullRequestReview } from "@/renderer/utils/openPullRequestReview";

const COLLAPSED_PR_LIMIT = 4;

function hasCheckoutGitActivity(status: GitStatusResult | undefined): boolean {
  if (!status) return false;
  return (
    status.totalInsertions > 0 ||
    status.totalDeletions > 0 ||
    status.staged.length > 0 ||
    status.unstaged.length > 0 ||
    status.ahead > 0 ||
    status.behind > 0
  );
}

function useCheckoutStatus(
  projectId: string | undefined,
  worktreePath: string | undefined,
): GitStatusResult | undefined {
  return useGitStore((state) => {
    if (!projectId) return undefined;
    return worktreePath ? state.worktreeStatuses[worktreePath] : state.statuses[projectId];
  });
}

export function useHasThreadChangesDock(threadId: string): boolean {
  const thread = useThread(threadId);
  const project = useProject(thread?.projectId);
  const projectId = thread?.projectId;
  const worktreePath = thread?.worktreePath;
  const { insertions, deletions } = useThreadChanges(projectId, worktreePath);
  const status = useCheckoutStatus(projectId, worktreePath);
  const commitsAhead = useCommitsAhead(
    projectId ? resolvePrKey(projectId, worktreePath) : undefined,
  );
  const livePrState = useGitStore((state) =>
    projectId ? state.prData[resolvePrKey(projectId, worktreePath)]?.state : undefined,
  );
  if (!project) return false;
  if (insertions > 0 || deletions > 0 || hasCheckoutGitActivity(status) || commitsAhead > 0) {
    return true;
  }
  if ((thread?.pullRequests?.length ?? 0) > 0) return true;
  return isPrVisible(livePrState, Boolean(worktreePath));
}

function ThreadChangesExpandedContent(props: {
  threadId: string;
  thread: Thread | undefined;
  project: Project;
  projectId: string;
  worktreePath: string | undefined;
  branch: string | undefined;
  livePr: PrData | null | undefined;
  pullRequests: readonly ThreadWorkspacePullRequestItem[];
  repositories: readonly RepositoryChanges[];
  status: GitStatusResult | undefined;
  insertions: number;
  deletions: number;
  hasChanges: boolean;
}) {
  const {
    threadId,
    thread,
    project,
    projectId,
    worktreePath,
    branch,
    livePr,
    pullRequests,
    repositories,
    status,
    insertions,
    deletions,
    hasChanges,
  } = props;
  const { t } = useLingui();
  const [showMore, setShowMore] = useState(false);
  const [linkPrModalOpen, setLinkPrModalOpen] = useState(false);
  const [observedMergeQueueProjectId, setObservedMergeQueueProjectId] = useState<string | null>(
    null,
  );
  const { setScrollContainer, scrollFadeStyle } = useScrollFade({ maxFadePx: 18 });

  const ghAvailable = useGitStore((state) => state.ghAvailable[projectId] ?? false);
  const remoteInfo = status?.remoteInfo;
  const remotePlatform = remoteInfo?.platform;
  const supportsReviews =
    remotePlatform === undefined ||
    remotePlatform === "github" ||
    remotePlatform === "gitlab" ||
    remotePlatform === "bitbucket" ||
    livePr?.source !== undefined;
  const activePrSource = livePr?.source;
  const hasKnownSource =
    Boolean(activePrSource) || pullRequests.some((item) => item.source !== undefined);
  const projectForgeSource = useProjectForgeRepository(
    project.location,
    Boolean(supportsReviews && pullRequests.length > 0 && !hasKnownSource),
  );
  const projectRepository =
    activePrSource?.repository ??
    projectForgeSource?.repository ??
    (remoteInfo?.owner && remoteInfo?.repo ? `${remoteInfo.owner}/${remoteInfo.repo}` : undefined);
  const preferredMergeMethod = useHostSetting(project.location.remoteServerId, "prMergeMethod");
  const supportsMergeQueue =
    activePrSource?.capabilities.mergeQueue ??
    projectForgeSource?.capabilities.mergeQueue ??
    (observedMergeQueueProjectId === projectId ||
      pullRequests.some(
        (item) =>
          item.isInMergeQueue ||
          item.mergeQueue !== undefined ||
          item.mergeQueueRemoval !== undefined,
      ));

  const linkable = useLinkablePullRequests(
    project,
    linkPrModalOpen && supportsReviews && ghAvailable,
  );

  function openGitPanel() {
    showGitReviewPanel(projectId, worktreePath, threadId);
  }

  function openPullRequest(item: ThreadWorkspacePullRequestItem) {
    if (item.projectId === projectId && item.number > 0) {
      openPullRequestReview({ projectId: item.projectId, worktreePath, prNumber: item.number });
      return;
    }
    if (item.url) openExternalWithFeedback(item.url);
  }

  function refreshGitBranch(action: ThreadPrControlActionKind | "refresh") {
    refreshPrAfterForgeActivity({
      projectId,
      ...(worktreePath ? { worktreePath } : {}),
      action,
    });
  }

  function refreshCheckoutAndPr() {
    refreshGitBranch("refresh");
    const bridge = readBridge();
    if (worktreePath) {
      if (typeof bridge.getGitStatus === "function") {
        void refreshGitStatusForWorktree(
          buildWorktreeLocation(project.location, worktreePath),
          worktreePath,
        ).catch(() => undefined);
      }
      return;
    }
    if (typeof bridge.getGitStatus === "function") {
      void bridge
        .getGitStatus({ projectLocation: project.location })
        .then((nextStatus) => useGitStore.getState().setStatus(projectId, nextStatus))
        .catch(() => undefined);
    }
  }

  function runPullRequestAction(
    item: ThreadWorkspacePullRequestItem,
    action: ThreadPrControlAction,
  ) {
    if (action.kind === "dequeue" || action.kind === "enqueue") {
      setObservedMergeQueueProjectId(projectId);
    }
    const itemSource =
      item.projectId === projectId
        ? resolveMatchingForgeSource(
            item.repository,
            item.source,
            activePrSource,
            projectForgeSource,
          )
        : undefined;
    return executeThreadPrAction({
      projectId,
      projectLocation: project.location,
      prNumber: item.number,
      repository: item.repository,
      ...(projectRepository ? { projectRepository } : {}),
      prKey: resolvePrKey(projectId, worktreePath),
      ...(item.headSha ? { headSha: item.headSha } : {}),
      ...(itemSource ? { source: itemSource } : {}),
      action,
      onAfterAction: refreshGitBranch,
    });
  }

  const quickActions = useThreadChangesQuickActions({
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
    onOpenGit: openGitPanel,
    onLinkPr: () => setLinkPrModalOpen(true),
    onRefreshGit: refreshCheckoutAndPr,
  });

  const hasPrOverflow = pullRequests.length > COLLAPSED_PR_LIMIT;
  const visiblePrs =
    showMore || !hasPrOverflow ? pullRequests : pullRequests.slice(0, COLLAPSED_PR_LIMIT);
  const linkedNumbers = new Set(pullRequests.map((item) => item.number));
  const defaultRepo = projectRepository ?? pullRequests.find((item) => item.repository)?.repository;
  const distinctRepos = new Set(
    pullRequests.map((item) => item.repository.trim().toLowerCase()).filter(Boolean),
  );
  const showRepoOnRows =
    distinctRepos.size > 1 ||
    (Boolean(projectRepository) &&
      pullRequests.some(
        (item) => item.repository && !repositoriesMatch(item.repository, projectRepository),
      ));

  return (
    <>
      <ThreadDockBody padding="compact" className="min-w-0">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={openGitPanel}
            className="flex min-w-0 flex-1 items-center gap-1.5 rounded-3xl px-2 py-1.5 text-left text-xs transition-colors hover:bg-[var(--row-hover)] focus-visible:bg-[var(--row-hover)] focus-visible:outline-none"
          >
            <FileDiff className="size-3.5 shrink-0 text-muted" aria-hidden="true" />
            <span className="truncate font-medium text-foreground">{project.name}</span>
            {hasChanges ? (
              <DiffStat
                className="ml-0.5 flex shrink-0 items-center gap-1 text-[11px] font-medium tabular-nums"
                insertions={insertions}
                deletions={deletions}
              />
            ) : null}
          </button>
          {quickActions.menuItems.length > 0 ? (
            <ButtonGroup className="shrink-0">
              <Button
                size="sm"
                variant="tertiary"
                className="h-6 min-w-0 gap-1 px-2 text-[11px] font-medium"
                isDisabled={quickActions.isBusy}
                onPress={quickActions.primary.onPress}
              >
                {quickActions.isBusy ? (
                  <>
                    <PixelLoader size="xxs" />
                    {quickActions.actionPhase ? (
                      <ActionPhaseLabel phase={quickActions.actionPhase} />
                    ) : (
                      quickActions.primary.label
                    )}
                  </>
                ) : (
                  quickActions.primary.label
                )}
              </Button>
              <Dropdown>
                <Button
                  isIconOnly
                  size="sm"
                  variant="tertiary"
                  className="h-6 w-6 min-w-6"
                  isDisabled={quickActions.isBusy}
                  aria-label={t`More actions`}
                >
                  <ButtonGroup.Separator />
                  <ChevronDown className="size-3" />
                </Button>
                <Dropdown.Popover placement="bottom end">
                  <Dropdown.Menu
                    aria-label={t`More actions`}
                    onAction={(key) => {
                      const chosen = quickActions.menuItems.find(
                        (entry) => !("type" in entry) && entry.id === String(key),
                      );
                      if (chosen && !("type" in chosen)) chosen.onPress();
                    }}
                  >
                    {quickActions.menuItems.map((entry) =>
                      "type" in entry ? (
                        <Separator key={entry.id} />
                      ) : (
                        <Dropdown.Item
                          key={entry.id}
                          id={entry.id}
                          textValue={entry.label}
                          {...(entry.variant === "danger" ? { variant: "danger" as const } : {})}
                        >
                          {entry.icon}
                          <Label>{entry.label}</Label>
                        </Dropdown.Item>
                      ),
                    )}
                  </Dropdown.Menu>
                </Dropdown.Popover>
              </Dropdown>
            </ButtonGroup>
          ) : (
            <Button
              size="sm"
              variant="tertiary"
              className="h-6 shrink-0 px-2 text-[11px] font-medium"
              isDisabled={quickActions.isBusy}
              onPress={quickActions.primary.onPress}
            >
              {quickActions.primary.label}
            </Button>
          )}
        </div>

        {repositories.length > 0 ? (
          <ul aria-label={t`Repositories`} className="mt-0.5 flex flex-col gap-0.5">
            {repositories.map((entry) => (
              <li key={entry.repository.id}>
                <button
                  type="button"
                  onClick={() => {
                    useProjectRepositoriesStore
                      .getState()
                      .setFilter(projectId, entry.repository.id);
                    openGitPanel();
                  }}
                  className="flex w-full min-w-0 items-center gap-1.5 rounded-3xl py-1 pr-2 pl-7 text-left text-xs text-muted transition-colors hover:bg-[var(--row-hover)] hover:text-foreground focus-visible:bg-[var(--row-hover)] focus-visible:outline-none"
                >
                  <span className="min-w-0 truncate">{entry.repository.name}</span>
                  <DiffStat
                    className="ml-auto flex shrink-0 items-center gap-1 text-[11px] font-medium tabular-nums"
                    insertions={entry.status?.totalInsertions ?? 0}
                    deletions={entry.status?.totalDeletions ?? 0}
                  />
                </button>
              </li>
            ))}
          </ul>
        ) : null}

        {pullRequests.length > 0 ? (
          <div className="mt-1.5">
            <div
              ref={showMore ? setScrollContainer : undefined}
              style={showMore ? scrollFadeStyle : undefined}
              className={
                showMore
                  ? "flex max-h-64 flex-col gap-0.5 overflow-y-auto overflow-x-hidden"
                  : "flex flex-col gap-0.5"
              }
            >
              {visiblePrs.map((item, index) => {
                const prevItem = index > 0 ? visiblePrs[index - 1] : undefined;
                const nextItem = index + 1 < visiblePrs.length ? visiblePrs[index + 1] : undefined;
                const stackConnectTop = Boolean(
                  item.stack &&
                  prevItem?.stack &&
                  item.stack.size === prevItem.stack.size &&
                  item.stack.position === prevItem.stack.position + 1 &&
                  repositoriesMatch(item.repository, prevItem.repository),
                );
                const stackConnectBottom = Boolean(
                  item.stack &&
                  nextItem?.stack &&
                  item.stack.size === nextItem.stack.size &&
                  nextItem.stack.position === item.stack.position + 1 &&
                  repositoriesMatch(item.repository, nextItem.repository),
                );
                const canControlRow =
                  item.projectId === projectId &&
                  repositoriesMatch(item.repository, projectRepository);
                const itemSource = canControlRow
                  ? resolveMatchingForgeSource(
                      item.repository,
                      item.source,
                      activePrSource,
                      projectForgeSource,
                    )
                  : undefined;
                const caps = resolveThreadPrCapabilities(itemSource);
                const rowSupportsMergeQueue = itemSource
                  ? caps.supportsMergeQueue
                  : Boolean(supportsMergeQueue);
                const runItemAction = (action: ThreadPrControlAction) =>
                  runPullRequestAction(item, action);
                return (
                  <ThreadPrRow
                    key={`${item.projectId}:${item.repository}#${item.number}`}
                    item={item}
                    currentProjectId={projectId}
                    currentRepository={projectRepository}
                    showRepository={showRepoOnRows}
                    stackConnectTop={stackConnectTop}
                    stackConnectBottom={stackConnectBottom}
                    inlineActionControl
                    supportsMergeQueue={rowSupportsMergeQueue}
                    mergeMethods={caps.mergeMethods}
                    preferredMergeMethod={preferredMergeMethod}
                    showStatusWhenNoDiff
                    showChecksRatio
                    onOpen={() => openPullRequest(item)}
                    onMarkReady={
                      canControlRow && caps.canMarkReady
                        ? () => runItemAction({ kind: "ready" })
                        : undefined
                    }
                    onConvertToDraft={
                      canControlRow && caps.canConvertToDraft
                        ? () => runItemAction({ kind: "draft" })
                        : undefined
                    }
                    onClose={canControlRow ? () => runItemAction({ kind: "close" }) : undefined}
                    onReopen={
                      canControlRow && caps.canReopen
                        ? () => runItemAction({ kind: "reopen" })
                        : undefined
                    }
                    onUpdateBranch={
                      canControlRow && caps.canUpdateBranch
                        ? () =>
                            runItemAction({
                              kind: "update-branch",
                              rebase: caps.updateBranchWithRebase,
                            })
                        : undefined
                    }
                    onMerge={
                      canControlRow && caps.mergeMethods.length > 0
                        ? (method) => runItemAction({ kind: "merge", method })
                        : undefined
                    }
                    onEnqueue={canControlRow ? () => runItemAction({ kind: "enqueue" }) : undefined}
                    onDequeue={canControlRow ? () => runItemAction({ kind: "dequeue" }) : undefined}
                    onUnlink={
                      item.canUnlink
                        ? () =>
                            unlinkThreadPullRequest({
                              threadId,
                              projectId: item.projectId,
                              repository: item.repository,
                              prNumber: item.number,
                            })
                        : undefined
                    }
                  />
                );
              })}
            </div>
            {hasPrOverflow ? (
              <button
                type="button"
                onClick={() => setShowMore((prev) => !prev)}
                className="mt-1 flex w-full cursor-pointer items-center gap-1 rounded-3xl px-2 py-1 text-left text-[11px] font-medium text-muted transition-colors hover:bg-[var(--row-hover)] hover:text-foreground"
              >
                <ChevronRight
                  aria-hidden="true"
                  className={`size-3 shrink-0 transition-transform ${showMore ? "rotate-90" : ""}`}
                />
                {showMore ? (
                  <Trans>Show less</Trans>
                ) : (
                  <>
                    <Trans>Show more</Trans>
                    <span aria-hidden="true">·</span>
                    <span className="tabular-nums">{pullRequests.length - COLLAPSED_PR_LIMIT}</span>
                  </>
                )}
              </button>
            ) : null}
          </div>
        ) : null}
      </ThreadDockBody>

      {thread && linkPrModalOpen ? (
        <LinkPrModal
          isOpen={linkPrModalOpen}
          onOpenChange={setLinkPrModalOpen}
          project={project}
          repository={defaultRepo}
          linkable={linkable}
          linkedNumbers={linkedNumbers}
          onLink={async (link: ThreadPullRequestLink) => {
            await linkThreadPullRequest(thread.id, link);
          }}
        />
      ) : null}
    </>
  );
}

/**
 * Standalone right-panel `Changes` dock block: shows workspace diff totals with
 * a contextual next-action split button (commit, push, create PR, PR controls,
 * or opt-in `Open Git`), followed by linked and branch pull requests with
 * queue position, stack chip, check ratio, ejection alerts, and right-click controls.
 */
export function ThreadChangesDock({ threadId }: { threadId: string }) {
  const { t } = useLingui();
  const [collapsed, setCollapsed] = useState(false);

  const { thread, project, projectId, worktreePath, branch, livePr, pullRequests } =
    useThreadPullRequests(threadId);
  const { insertions, deletions, repositories } = useThreadChanges(projectId, worktreePath);
  const status = useCheckoutStatus(projectId, worktreePath);
  const commitsAhead = useCommitsAhead(
    projectId ? resolvePrKey(projectId, worktreePath) : undefined,
  );

  if (!project || !projectId) return null;
  const hasChanges = insertions > 0 || deletions > 0;
  if (
    !hasChanges &&
    !hasCheckoutGitActivity(status) &&
    commitsAhead === 0 &&
    pullRequests.length === 0
  ) {
    return null;
  }

  const primaryPr = pullRequests[0];
  const label = t`Changes`;

  return (
    <ThreadDockSection placement="right" collapsed={collapsed} ariaLabel={label}>
      <ThreadDockHeader
        icon={FileDiff}
        title={label}
        collapse={{ collapsed, onToggle: () => setCollapsed(!collapsed) }}
        actions={
          <ThreadDockCollapseButton
            collapsed={collapsed}
            label={collapsed ? t`Expand ${label}` : t`Collapse ${label}`}
            onPress={() => setCollapsed(!collapsed)}
          />
        }
      >
        {collapsed ? (
          <span className="ml-auto flex min-w-0 items-center gap-1.5">
            {primaryPr ? (
              <span className="inline-flex shrink-0 items-center gap-0.5 text-[10px] font-medium tabular-nums text-muted">
                <PrStateIcon
                  state={primaryPr.state}
                  isDraft={primaryPr.isDraft}
                  isInMergeQueue={primaryPr.isInMergeQueue && primaryPr.state === "open"}
                  tone={getPrStatusTone(
                    primaryPr.state,
                    primaryPr.checksStatus,
                    primaryPr,
                    primaryPr.isInMergeQueue && primaryPr.state === "open",
                  )}
                  size={12}
                />
                {pullRequests.length > 1 ? <span>{pullRequests.length}</span> : null}
              </span>
            ) : null}
            {hasChanges ? (
              <DiffStat
                className="flex items-center gap-0.5 text-[10px] font-medium tabular-nums"
                insertions={insertions}
                deletions={deletions}
              />
            ) : null}
          </span>
        ) : null}
      </ThreadDockHeader>

      {!collapsed ? (
        <ThreadChangesExpandedContent
          threadId={threadId}
          thread={thread}
          project={project}
          projectId={projectId}
          worktreePath={worktreePath}
          branch={branch}
          livePr={livePr}
          pullRequests={pullRequests}
          repositories={repositories}
          status={status}
          insertions={insertions}
          deletions={deletions}
          hasChanges={hasChanges}
        />
      ) : null}
    </ThreadDockSection>
  );
}
