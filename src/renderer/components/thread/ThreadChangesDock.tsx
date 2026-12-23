import { useEffect, useState } from "react";
import { Button, ButtonGroup, Dropdown, Label } from "@heroui/react";
import { ChevronDown, ChevronRight, FileDiff, Link2 } from "lucide-react";
import { Trans, useLingui } from "@lingui/react/macro";
import type { PullRequestSummary, ThreadPullRequestLink } from "@/shared/contracts";
import { readBridge } from "@/renderer/bridge";
import { showGitReviewPanel } from "@/renderer/actions/panelActions";
import { linkThreadPullRequest, unlinkThreadPullRequest } from "@/renderer/actions/threadPrActions";
import { DiffStat } from "@/renderer/components/common";
import { PrStateIcon } from "@/renderer/components/common/PrStateIcon";
import { useScrollFade } from "@/renderer/hooks/useScrollFade";
import { resolvePrKey } from "@/renderer/state/gitSelectors";
import { useGitStore } from "@/renderer/state/gitStore";
import { refreshPrAfterForgeActivity } from "@/renderer/state/gitRefresh";
import { usePanelStore } from "@/renderer/state/panelStore";
import { useProject, useThread } from "@/renderer/state/useThread";
import { reviewClient } from "@/renderer/utils/forgeReviews";
import { openExternalWithFeedback } from "@/renderer/utils/openExternal";
import { isPrActive, isPrVisible } from "@/renderer/utils/prStatus";
import { LinkPrModal } from "@/renderer/views/GitReviewOverlay/parts/GitReviewSidebar/parts/LinkPrModal";
import { useThreadPullRequests, type ThreadWorkspacePullRequestItem } from "./ThreadDetailsDocks";
import { ThreadPrRow } from "./ThreadPrRow";
import {
  ThreadDockBody,
  ThreadDockCollapseButton,
  ThreadDockHeader,
  ThreadDockSection,
} from "./ThreadDockUI";

const COLLAPSED_PR_LIMIT = 4;
const EMPTY_PULL_REQUESTS: readonly PullRequestSummary[] = [];

function useThreadChangesTotals(
  projectId: string | undefined,
  worktreePath: string | undefined,
): { insertions: number; deletions: number } {
  const insertions = useGitStore((state) => {
    if (!projectId) return 0;
    const status = worktreePath ? state.worktreeStatuses[worktreePath] : state.statuses[projectId];
    return status?.totalInsertions ?? 0;
  });
  const deletions = useGitStore((state) => {
    if (!projectId) return 0;
    const status = worktreePath ? state.worktreeStatuses[worktreePath] : state.statuses[projectId];
    return status?.totalDeletions ?? 0;
  });
  return { insertions, deletions };
}

export function useHasThreadChangesDock(threadId: string): boolean {
  const thread = useThread(threadId);
  const project = useProject(thread?.projectId);
  const projectId = thread?.projectId;
  const worktreePath = thread?.worktreePath;
  const { insertions, deletions } = useThreadChangesTotals(projectId, worktreePath);
  const livePrState = useGitStore((state) =>
    projectId ? state.prData[resolvePrKey(projectId, worktreePath)]?.state : undefined,
  );
  if (!project) return false;
  if (insertions > 0 || deletions > 0) return true;
  if ((thread?.pullRequests?.length ?? 0) > 0) return true;
  return isPrVisible(livePrState, Boolean(worktreePath));
}

/**
 * Standalone right-panel `Changes` dock block: shows workspace diff totals with
 * a quick `Create PR` / `Open Git` split action, followed by linked and branch
 * pull requests with queue position, stack chip, check ratio, ejection alerts,
 * and whole-row right-click actions.
 */
export function ThreadChangesDock({ threadId }: { threadId: string }) {
  const { t } = useLingui();
  const [collapsed, setCollapsed] = useState(false);
  const [showMore, setShowMore] = useState(false);
  const [linkPrModalOpen, setLinkPrModalOpen] = useState(false);
  const [availablePullRequests, setAvailablePullRequests] =
    useState<readonly PullRequestSummary[]>(EMPTY_PULL_REQUESTS);
  const { setScrollContainer, scrollFadeStyle } = useScrollFade({ maxFadePx: 18 });

  const { thread, project, projectId, worktreePath, livePr, pullRequests } =
    useThreadPullRequests(threadId);
  const { insertions, deletions } = useThreadChangesTotals(projectId, worktreePath);
  const ghAvailable = useGitStore((state) =>
    projectId ? (state.ghAvailable[projectId] ?? false) : false,
  );
  const remotePlatform = useGitStore((state) => {
    if (!projectId) return undefined;
    const status = worktreePath ? state.worktreeStatuses[worktreePath] : state.statuses[projectId];
    return status?.remoteInfo?.platform;
  });
  const supportsReviews =
    remotePlatform === undefined ||
    remotePlatform === "github" ||
    remotePlatform === "gitlab" ||
    remotePlatform === "bitbucket" ||
    livePr?.source !== undefined;
  const activePrSource = livePr?.source;
  const supportsMergeQueue =
    activePrSource?.capabilities.mergeQueue ??
    pullRequests.some((item) => item.isInMergeQueue || item.mergeQueue !== undefined);

  useEffect(() => {
    if (!linkPrModalOpen || !project || !supportsReviews || !ghAvailable) return;
    let cancelled = false;
    void readBridge()
      .forgeListPullRequestsInState({ projectLocation: project.location, state: "all" })
      .then((res) => {
        if (!cancelled) setAvailablePullRequests(res.pullRequests);
      })
      .catch(() => {
        if (!cancelled) setAvailablePullRequests(EMPTY_PULL_REQUESTS);
      });
    return () => {
      cancelled = true;
    };
  }, [ghAvailable, linkPrModalOpen, project, supportsReviews]);

  if (!project || !projectId) return null;
  const hasChanges = insertions > 0 || deletions > 0;
  if (!hasChanges && pullRequests.length === 0) return null;

  const hasActiveBranchPr = Boolean(livePr && isPrActive(livePr.state));
  const hasPrOverflow = pullRequests.length > COLLAPSED_PR_LIMIT;
  const visiblePrs =
    showMore || !hasPrOverflow ? pullRequests : pullRequests.slice(0, COLLAPSED_PR_LIMIT);
  const primaryPr = pullRequests[0];
  const label = t`Changes`;
  const linkedNumbers = new Set(pullRequests.map((item) => item.number));
  const defaultRepo =
    activePrSource?.repository ?? pullRequests.find((item) => item.repository)?.repository;

  function openGitPanel() {
    showGitReviewPanel(projectId!, worktreePath, threadId);
  }

  function openPullRequest(item: ThreadWorkspacePullRequestItem) {
    if (item.projectId === projectId && item.number > 0) {
      usePanelStore.getState().setPrReviewContext({
        projectId: item.projectId,
        ...(worktreePath ? { worktreePath } : {}),
        prNumber: item.number,
      });
      return;
    }
    if (item.url) openExternalWithFeedback(item.url);
  }

  function refreshGitBranch(action: "enqueue" | "dequeue") {
    refreshPrAfterForgeActivity({
      projectId: projectId!,
      ...(worktreePath ? { worktreePath } : {}),
      action,
    });
  }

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
            {supportsReviews && ghAvailable && thread ? (
              <ButtonGroup className="shrink-0">
                <Button
                  size="sm"
                  variant="tertiary"
                  className="h-6 min-w-0 px-2 text-[11px] font-medium"
                  onPress={openGitPanel}
                >
                  {hasActiveBranchPr ? <Trans>Open Git</Trans> : <Trans>Create PR</Trans>}
                </Button>
                <Dropdown>
                  <Button
                    isIconOnly
                    size="sm"
                    variant="tertiary"
                    className="h-6 w-6 min-w-6"
                    aria-label={t`More pull request options`}
                  >
                    <ButtonGroup.Separator />
                    <ChevronDown className="size-3" />
                  </Button>
                  <Dropdown.Popover placement="bottom end">
                    <Dropdown.Menu
                      aria-label={t`Pull request options`}
                      onAction={(key) => {
                        if (key === "open-git") openGitPanel();
                        else if (key === "link-pr") setLinkPrModalOpen(true);
                      }}
                    >
                      {!hasActiveBranchPr ? (
                        <Dropdown.Item id="open-git" textValue={t`Open Git`}>
                          <FileDiff className="size-3.5" />
                          <Label>
                            <Trans>Open Git</Trans>
                          </Label>
                        </Dropdown.Item>
                      ) : null}
                      <Dropdown.Item id="link-pr" textValue={t`Link PR…`}>
                        <Link2 className="size-3.5" />
                        <Label>
                          <Trans>Link PR…</Trans>
                        </Label>
                      </Dropdown.Item>
                    </Dropdown.Menu>
                  </Dropdown.Popover>
                </Dropdown>
              </ButtonGroup>
            ) : (
              <Button
                size="sm"
                variant="tertiary"
                className="h-6 shrink-0 px-2 text-[11px] font-medium"
                onPress={openGitPanel}
              >
                <Trans>Open Git</Trans>
              </Button>
            )}
          </div>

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
                {visiblePrs.map((item) => (
                  <ThreadPrRow
                    key={`${item.projectId}:${item.repository}#${item.number}`}
                    item={item}
                    currentProjectId={projectId}
                    supportsMergeQueue={Boolean(supportsMergeQueue)}
                    showStatusWhenNoDiff
                    showChecksRatio
                    onOpen={() => openPullRequest(item)}
                    onEnqueue={() =>
                      reviewClient(activePrSource)
                        .enqueue({
                          projectLocation: project.location,
                          prNumber: item.number,
                        })
                        .then(() => refreshGitBranch("enqueue"))
                    }
                    onDequeue={() =>
                      reviewClient(activePrSource)
                        .dequeue({
                          projectLocation: project.location,
                          prNumber: item.number,
                        })
                        .then(() => refreshGitBranch("dequeue"))
                    }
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
                ))}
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
                      <span className="tabular-nums">
                        {pullRequests.length - COLLAPSED_PR_LIMIT}
                      </span>
                    </>
                  )}
                </button>
              ) : null}
            </div>
          ) : null}
        </ThreadDockBody>
      ) : null}

      {thread && linkPrModalOpen ? (
        <LinkPrModal
          isOpen={linkPrModalOpen}
          onOpenChange={setLinkPrModalOpen}
          project={project}
          repository={defaultRepo}
          availablePullRequests={availablePullRequests}
          linkedNumbers={linkedNumbers}
          onLink={async (link: ThreadPullRequestLink) => {
            await linkThreadPullRequest(thread.id, link);
          }}
        />
      ) : null}
    </ThreadDockSection>
  );
}
