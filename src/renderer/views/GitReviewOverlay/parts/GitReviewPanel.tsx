import { useEffect, useState } from "react";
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
import { useCompactLayout } from "@/renderer/adaptiveLayout";
import { useGitStore } from "@/renderer/state/gitStore";
import { usePanelStore } from "@/renderer/state/panelStore";
import { useIsPanelTabVisible } from "@/renderer/state/panelDockSelectors";
import { refreshGitProject, refreshSinglePr } from "@/renderer/state/gitRefresh";
import { switchBranchOptimistically } from "../switchBranch";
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

const branchPillClass =
  "inline-flex min-w-0 items-center gap-1.5 rounded-3xl bg-[color-mix(in_oklab,var(--foreground)_4%,transparent)] px-2 py-0.5";

const alwaysExpanded = {
  isCollapsed: false,
  isOverlay: false,
  closingOverlay: false,
  collapse: () => {},
  expand: () => {},
};

export function GitReviewPanel(props: {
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
}) {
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
  } = props;
  const { t } = useLingui();
  const threadRemoveAction = useSharedSettings((s) => s.threadRemoveAction);
  const effectiveLocation = locationOverride ?? project.location;
  const effectiveProject = locationOverride ? { ...project, location: effectiveLocation } : project;
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [selectedStaged, setSelectedStaged] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [wrapLines, setWrapLines] = useState(false);
  const gitStatus = useGitStore((s) =>
    statusKey ? s.worktreeStatuses[statusKey] : s.statuses[project.id],
  ) as GitStatusResult | undefined;
  const isPanelVisible = useIsPanelTabVisible("git");
  const isOverlayOpen = usePanelStore((state) => state.gitOverlayOpen);
  const compactLayout = useCompactLayout();
  const compactChangesVisible = usePanelStore(
    (state) => state.mobileUtilityPage === "workspace" && state.rightPanelTab !== "files",
  );
  const isVisible = isOverlayOpen || (compactLayout ? compactChangesVisible : isPanelVisible);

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

  function handleSwitchBranch(branch: string, createNew: boolean) {
    switchBranchOptimistically({
      projectId: project.id,
      statusKey,
      projectLocation: effectiveLocation,
      branch,
      createNew,
    });
  }

  // The branch row is rendered inside the sidebar, which owns the sync state.
  const renderBranchRow = ({ sync, worktreeActions }: GitBranchRowControls) => (
    <div
      className={`flex h-8 shrink-0 items-center gap-1.5 text-xs leading-tight ${hideHeader ? "pl-2 pr-2.5" : "pl-2.5 pr-2"}`}
    >
      {gitStatus?.branch ? (
        <>
          {statusKey ? (
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <span className={branchPillClass}>
                <GitBranch className="size-3 shrink-0 text-muted/60" />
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
              className="min-w-0 flex-1"
              projectId={project.id}
              currentBranch={gitStatus.branch}
              value={gitStatus.branch}
              onSwitchBranch={handleSwitchBranch}
              hideWorktreeToggle
              showMoveBranchAction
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
              onAction: () => setWrapLines((wrap) => !wrap),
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
      onInitRepository={() =>
        void initGitRepository({
          project,
          effectiveLocation,
          statusKey,
          setRefreshing,
          bumpRefreshKey: () => setRefreshKey((k) => k + 1),
        })
      }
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
      {...(hideToolbar ? {} : { renderBranchRow })}
    />
  );

  return (
    <SidebarContext.Provider value={alwaysExpanded}>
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
