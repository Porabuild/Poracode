import { useEffect, useState, type ReactNode } from "react";
import {
  Archive,
  GitBranch,
  Maximize2,
  PanelRightClose,
  RefreshCw,
  Trash2,
  WrapText,
} from "lucide-react";
import { Tooltip } from "@heroui/react";
import { useLingui } from "@lingui/react/macro";
import type { Project, ProjectLocation, GitStatusResult } from "@/shared/contracts";
import { readBridge } from "@/renderer/bridge";
import { useGitStore } from "@/renderer/state/gitStore";
import type { ThreadRepositories } from "@/renderer/hooks/useThreadRepositories";
import { repositoryScopeOf } from "@/renderer/state/projectRepositories/repositoryScope";
import { readRepositoryDetails } from "@/renderer/state/projectRepositories/repositoryStatuses";
import { refreshGitProject, refreshSinglePr } from "@/renderer/state/gitRefresh";
import {
  switchBranchOptimistically,
  type SwitchBranchOptions,
} from "@/renderer/actions/switchBranch";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { BranchSelector } from "@/renderer/components/common";
import {
  overlaySidebarSurfaceClass,
  panelHeaderIconButtonClass,
} from "@/renderer/components/layout/sidebarChrome";
import { MobilePageHeaderActions } from "@/renderer/components/layout/MobilePageHeaderActions";
import { MobileCircleButton } from "@/renderer/components/mobileComposer/MobileCircleButton";
import { SidebarContext } from "@/renderer/views/MainView/parts/AppShell/AppShell";
import { GitReviewSidebar, type GitBranchRowControls } from "./GitReviewSidebar/GitReviewSidebar";
import { PanelMenu } from "./GitReviewSidebar/parts/PanelMenu";
import { GitReviewTouchMenus } from "./GitReviewTouchMenus";
import { addGitRemote, initGitRepository } from "./initGitRepository";
import { alwaysExpandedSidebar } from "./alwaysExpandedSidebar";
import { RepositoryReadError } from "./repositories/RepositoryHeader";
import { useGitPanelVisible } from "./useGitPanelVisible";

const branchPillClass =
  "inline-flex min-w-0 items-center gap-1.5 rounded-3xl bg-[color-mix(in_oklab,var(--foreground)_4%,transparent)] px-2 py-0.5";

export interface GitPanelProps {
  project: Project;
  locationOverride?: ProjectLocation;
  statusKey?: string;
  worktreeBranch?: string | undefined;
  worktreePath?: string | undefined;
  onMergeAndRemove?: (() => void) | undefined;
  onRemove?: (() => void) | undefined;
  onExpandToOverlay: () => void;
  onClose: () => void;
  hideHeader?: boolean;
  hideToolbar?: boolean;
  touchMode?: boolean;
  compactHeaderActions?: boolean;
  threadId?: string | undefined;
}

/** How the panel presents one repository of a project that has several. */
interface PanelRepository {
  name: string;
  /** Chooses the repository; sits beside the branch. */
  filter: ReactNode;
  /** `filter` shows this repository's name. */
  isChosen: boolean;
  /** Names the repository on the branch when neither the files nor a sync button do. */
  nameOnBranch: boolean;
  /** Heads the changed files. */
  header: ReactNode;
  /** `header` names and counts the files, so a single group needs no label. */
  headsFiles: boolean;
  onCommitted: () => void;
}

/** The Git panel of one checkout: its branch, changes and next step. */
export function RepositoryGitPanel(
  props: GitPanelProps & {
    repository?: PanelRepository;
    /** Whether the project may turn out to hold repositories of its own. */
    repositoryLookup?: Pick<ThreadRepositories, "loading" | "error" | "retry">;
  },
) {
  const {
    project,
    locationOverride,
    statusKey,
    worktreeBranch,
    worktreePath,
    onMergeAndRemove,
    onRemove,
    onExpandToOverlay,
    onClose,
    hideHeader,
    hideToolbar,
    touchMode,
    compactHeaderActions,
    threadId,
    repository,
    repositoryLookup,
  } = props;
  const { t } = useLingui();
  const threadRemoveAction = useSharedSettings((s) => s.threadRemoveAction);
  const defaultWrapLines = useSharedSettings((s) => s.codeWordWrap);
  const effectiveLocation = locationOverride ?? project.location;
  const effectiveProject = locationOverride ? { ...project, location: effectiveLocation } : project;
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [selectedStaged, setSelectedStaged] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [wrapOverride, setWrapOverride] = useState<boolean | null>(null);
  const wrapLines = wrapOverride ?? defaultWrapLines;
  const gitStatus = useGitStore((s) =>
    statusKey ? s.worktreeStatuses[statusKey] : s.statuses[project.id],
  ) as GitStatusResult | undefined;
  const isVisible = useGitPanelVisible();
  const scope = repositoryScopeOf(project);
  const isNested = scope !== undefined;
  // A worktree keeps the branch it was made for.
  const hasFixedBranch = statusKey !== undefined || scope?.checkout !== undefined;

  // Hydrate on mount or reveal: the dock keeps hidden tabs mounted while
  // watcher refreshes keep only lightweight summaries current.
  useEffect(() => {
    if (!isVisible) return;
    let cancelled = false;
    void readBridge()
      .getGitStatus({ projectLocation: effectiveLocation })
      .then((status) => {
        if (cancelled) return;
        if (statusKey) {
          useGitStore.getState().setWorktreeStatus(statusKey, status);
        } else {
          useGitStore.getState().setStatus(project.id, status);
        }
      })
      .catch(() => {
        // ignore
      });
    return () => {
      cancelled = true;
    };
  }, [effectiveLocation, project.id, statusKey, isVisible]);

  function handleSelectFile(path: string | null, staged: boolean) {
    setSelectedFile(path);
    setSelectedStaged(staged);
  }

  // Refetch the worktree's PR (data + details) into `prData[worktreePath]` so the
  // PR block's merge state / checks update on manual refresh — otherwise the only
  // worktree PR refetch is the background poll, which fires only while checks are
  // still pending. Gated on the supervisor's source-host review availability.
  // Hits the main project location, so it's
  // independent of the worktree status fetch and can overlap it.
  async function refreshWorktreePrData() {
    if (!worktreePath || !worktreeBranch) return;
    const gitState = useGitStore.getState();
    if (!gitState.ghAvailable[project.id]) return;
    const prNumber = gitState.prData[worktreePath]?.number;
    await refreshSinglePr({
      projectLocation: project.location,
      projectId: project.id,
      prKey: worktreePath,
      branch: worktreeBranch,
      ...(prNumber ? { prNumber, detailsCacheKey: `${project.id}#${prNumber}` } : {}),
    });
  }

  async function handleRefresh() {
    setRefreshing(true);
    try {
      if (statusKey && effectiveLocation !== project.location) {
        const prRefresh = refreshWorktreePrData();
        await readBridge()
          .gitFetch({ projectLocation: effectiveLocation, remote: "origin", prune: true })
          .catch(() => undefined);
        const status = await readBridge()
          .getGitStatus({ projectLocation: effectiveLocation })
          .catch(() => undefined);
        if (status) useGitStore.getState().setWorktreeStatus(statusKey, status);
        await prRefresh;
        return;
      }
      if (isNested) {
        await readRepositoryDetails(project, { fetchRemote: true });
        return;
      }
      // Manual refresh runs a full sync: git fetch + snapshot (status,
      // branches, worktrees, gh check) + per-worktree status + source-branch
      // info + PR data.
      await refreshGitProject({ id: project.id, location: project.location }, "manual", "full", {
        fetchRemote: true,
      });
    } finally {
      setRefreshing(false);
      setRefreshKey((k) => k + 1);
    }
  }

  function handleSwitchBranch(branch: string, createNew: boolean, options?: SwitchBranchOptions) {
    switchBranchOptimistically({
      projectId: project.id,
      statusKey,
      projectLocation: effectiveLocation,
      branch,
      createNew,
      ...options,
    });
  }

  // The sync button beside it can carry a repository's name, which gives way first.
  const branchMinWidth = repository ? "min-w-12" : "min-w-0";
  // The branch row is rendered inside the sidebar, which owns the sync state.
  const renderBranchRow = ({ sync, worktreeActions }: GitBranchRowControls) => (
    <div
      className={`flex h-8 shrink-0 items-center gap-1.5 text-xs leading-tight ${hideHeader ? "pl-2 pr-2.5" : "pl-2.5 pr-2"}`}
    >
      {gitStatus?.branch ? (
        <>
          {hasFixedBranch ? (
            <div className={`flex flex-1 items-center gap-1.5 ${branchMinWidth}`}>
              <span className={branchPillClass}>
                <GitBranch className="size-3 shrink-0 text-muted/60" />
                {repository?.nameOnBranch && !gitStatus.hasRemote ? (
                  <span className="max-w-[45%] shrink-0 truncate text-foreground">
                    {repository.name}
                  </span>
                ) : null}
                <Tooltip delay={300}>
                  <Tooltip.Trigger className="min-w-0 flex-1" tabIndex={-1} role="none">
                    <span className="block truncate text-muted">{gitStatus.branch}</span>
                  </Tooltip.Trigger>
                  <Tooltip.Content placement="bottom">{gitStatus.branch}</Tooltip.Content>
                </Tooltip>
              </span>
            </div>
          ) : (
            <BranchSelector
              className={`flex-1 ${branchMinWidth}`}
              projectId={project.id}
              currentBranch={gitStatus.branch}
              value={gitStatus.branch}
              onSwitchBranch={handleSwitchBranch}
              hideWorktreeToggle
              showMoveBranchAction={!isNested}
              selectionOnly={isNested}
              {...(project.scripts?.worktreeCopyPatterns
                ? { moveBranchCopyIgnoredPatterns: project.scripts.worktreeCopyPatterns }
                : {})}
              popoverPlacement="bottom"
              trigger={
                <button
                  type="button"
                  className={`${branchPillClass} max-w-full cursor-pointer transition-colors hover:bg-[var(--row-hover)] hover:text-foreground`}
                  aria-label={t`Switch branch`}
                >
                  <GitBranch className="size-3 shrink-0 text-muted/60" />
                  {repository?.nameOnBranch && !gitStatus.hasRemote ? (
                    <span className="max-w-[45%] shrink-0 truncate text-foreground">
                      {repository.name}
                    </span>
                  ) : null}
                  <span className="block truncate text-left text-muted">{gitStatus.branch}</span>
                </button>
              }
            />
          )}
          {sync}
        </>
      ) : (
        <div className="min-w-0 flex-1 truncate font-medium text-foreground">
          {hideHeader ? null : project.name}
        </div>
      )}
      {repository?.filter}
      <PanelMenu
        label={t`More branch options`}
        isBusy={refreshing}
        groups={[
          [
            {
              id: "refresh",
              label: t`Refresh`,
              icon: <RefreshCw className="size-3.5" />,
              isDisabled: refreshing,
              onAction: () => void handleRefresh(),
            },
            {
              id: "wrap",
              label: wrapLines ? t`No wrap` : t`Wrap lines`,
              icon: <WrapText className="size-3.5" />,
              onAction: () => setWrapOverride(!wrapLines),
            },
          ],
          worktreeActions,
          onRemove
            ? [
                threadRemoveAction === "archive"
                  ? {
                      id: "remove",
                      label: t`Archive`,
                      icon: <Archive className="size-3.5" />,
                      onAction: onRemove,
                    }
                  : {
                      id: "remove",
                      label: t`Delete`,
                      icon: <Trash2 className="size-3.5" />,
                      variant: "danger" as const,
                      onAction: onRemove,
                    },
              ]
            : [],
        ]}
      />
      {hideHeader ? null : (
        <>
          <button
            type="button"
            className={panelHeaderIconButtonClass}
            title={t`Open as page`}
            onClick={onExpandToOverlay}
          >
            <Maximize2 className="size-3.5" />
          </button>
          <button
            type="button"
            className={panelHeaderIconButtonClass}
            title={t`Hide`}
            onClick={onClose}
          >
            <PanelRightClose className="size-3.5" />
          </button>
        </>
      )}
    </div>
  );

  const sidebar = (
    <GitReviewSidebar
      project={effectiveProject}
      gitStatus={gitStatus}
      selectedFile={selectedFile}
      selectedStaged={selectedStaged}
      worktreeBranch={worktreeBranch}
      worktreePath={worktreePath}
      onMergeAndRemove={onMergeAndRemove}
      onSelectFile={handleSelectFile}
      onClose={onClose}
      refreshKey={refreshKey}
      onRefresh={() => void handleRefresh()}
      {...(repository || repositoryLookup?.loading || repositoryLookup?.error !== undefined
        ? {}
        : {
            onInitRepository: () =>
              void initGitRepository({
                project,
                effectiveLocation,
                statusKey,
                setRefreshing,
                bumpRefreshKey: () => setRefreshKey((k) => k + 1),
              }),
          })}
      onAddRemote={(remote, url) =>
        addGitRemote({
          project,
          effectiveLocation,
          statusKey,
          remote,
          url,
          setRefreshing,
          bumpRefreshKey: () => setRefreshKey((k) => k + 1),
        })
      }
      statusKey={statusKey}
      mode="panel"
      wrapLines={wrapLines}
      {...(threadId ? { threadId } : {})}
      {...(hideToolbar && !repository ? {} : { renderBranchRow })}
      {...(repository
        ? {
            repositoryName: repository.name,
            hideSyncName: repository.isChosen,
            onCommitted: repository.onCommitted,
          }
        : {})}
      hideOnlyGroupHeader={repository?.headsFiles ?? false}
      filesHeader={
        repository?.header ??
        (gitStatus?.isRepo === false && repositoryLookup?.error !== undefined ? (
          <RepositoryReadError
            message={t`Couldn't look for repositories in this folder.`}
            onRetry={repositoryLookup.retry}
          />
        ) : null)
      }
    />
  );

  return (
    <SidebarContext.Provider value={alwaysExpandedSidebar}>
      <div
        className={`poracode-git-review-panel flex h-full min-h-0 flex-col ${hideHeader ? overlaySidebarSurfaceClass : ""}`}
      >
        {compactHeaderActions ? (
          <MobilePageHeaderActions>
            <MobileCircleButton
              surface="header"
              aria-label={t`Refresh`}
              className="text-muted"
              onPress={() => void handleRefresh()}
            >
              <RefreshCw className={`size-4 ${refreshing ? "animate-spin" : ""}`} />
            </MobileCircleButton>
          </MobilePageHeaderActions>
        ) : null}
        {/* Sidebar content */}
        <div className="min-h-0 flex-1 overflow-hidden">
          {touchMode ? (
            <GitReviewTouchMenus
              project={effectiveProject}
              storeKey={statusKey ?? project.id}
              isWorktree={Boolean(statusKey)}
              repositoryName={repository?.name}
              onRefresh={() => void handleRefresh()}
              {...(worktreePath ? { worktreePath } : {})}
              {...(worktreeBranch ? { worktreeBranch } : {})}
            >
              {sidebar}
            </GitReviewTouchMenus>
          ) : (
            sidebar
          )}
        </div>
      </div>
    </SidebarContext.Provider>
  );
}
