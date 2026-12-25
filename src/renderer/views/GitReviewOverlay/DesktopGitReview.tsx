import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, ChevronDown, Columns2, GitBranch, RefreshCw, Rows2 } from "lucide-react";
import { Button, Dropdown, Label, Tooltip } from "@heroui/react";
import type { Selection } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import type { GitStatusResult } from "@/shared/contracts";
import { readBridge } from "@/renderer/bridge";
import { useGitStore } from "@/renderer/state/gitStore";
import { refreshGitProject } from "@/renderer/state/gitRefresh";
import { BranchSelector } from "@/renderer/components/common";
import { IconButton } from "@/renderer/components/common/IconButton";
import { PageLayout } from "@/renderer/components/layout/PageLayout";
import {
  switchBranchOptimistically,
  type SwitchBranchOptions,
} from "@/renderer/actions/switchBranch";
import { GitReviewSidebar } from "./parts/GitReviewSidebar/GitReviewSidebar";
import { GitDiffContent, type DiffFilter } from "./parts/GitDiffContent/GitDiffContent";
import { addGitRemote, initGitRepository } from "./parts/initGitRepository";
import type { GitReviewOverlayProps } from "./GitReviewOverlay";
import { RepositoryReadError } from "./parts/repositories/RepositoryHeader";
import type { ThreadRepositories } from "@/renderer/hooks/useThreadRepositories";
import { repositoryScopeOf } from "@/renderer/state/projectRepositories/repositoryScope";
import { readRepositoryDetails } from "@/renderer/state/projectRepositories/repositoryStatuses";

/** Matches DiffModeEnum values from @git-diff-view/react — kept local to avoid importing the heavy library. */
const DIFF_MODE = { Split: 1, Unified: 4 } as const;

/** How the page presents one repository of a project that has several. */
interface ReviewedRepository {
  /** Chooses the repository; sits in the page header. */
  filter: ReactNode;
  name?: string;
  /** Heads the changed files. */
  header?: ReactNode;
  selectedFile?: string | null;
  selectedStaged?: boolean;
  onSelectFile?: (path: string | null, staged: boolean) => void;
  /** Replaces the sidebar while several repositories are listed. */
  sidebar?: ReactNode;
  /** Replaces the diffs. */
  content?: ReactNode;
  /** Reads all repositories again, except one that is read here. */
  onRefreshAll?: (exceptId?: string) => Promise<void>;
  onCommitted?: () => void;
}

/** Full-page Git review of one checkout: changes on the left, diffs on the right. */
export function DesktopGitReview(
  props: GitReviewOverlayProps & {
    repository?: ReviewedRepository;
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
    onClose,
    threadId,
    repository,
    repositoryLookup,
  } = props;
  const scope = repositoryScopeOf(project);
  const isNested = scope !== undefined;
  const hasFixedBranch = statusKey !== undefined || scope?.checkout !== undefined;
  const { t } = useLingui();
  const effectiveLocation = locationOverride ?? project.location;
  // Create a project view with the effective location so child components
  // (GitReviewSidebar, GitDiffContent) use the right path for IPC calls.
  const effectiveProject = locationOverride ? { ...project, location: effectiveLocation } : project;
  const [ownSelectedFile, setSelectedFile] = useState<string | null>(null);
  const [ownSelectedStaged, setSelectedStaged] = useState(false);
  const selectedFile = repository ? (repository.selectedFile ?? null) : ownSelectedFile;
  const selectedStaged = repository ? (repository.selectedStaged ?? false) : ownSelectedStaged;
  const [refreshKey, setRefreshKey] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [diffMode, setDiffMode] = useState<number>(DIFF_MODE.Split);
  const [diffFilter, setDiffFilter] = useState<DiffFilter>("changes");
  const gitStatus = useGitStore((s) =>
    statusKey ? s.worktreeStatuses[statusKey] : s.statuses[project.id],
  ) as GitStatusResult | undefined;

  // One-shot mount fetch for the worktree-just-created case (the poll cycle
  // hasn't run yet). The guard reads the store status, and the did-fetch ref
  // keeps it one-shot even if the status object identity churns.
  const didInitialFetchRef = useRef(false);
  const readsOwnStatus = repository === undefined;
  useEffect(() => {
    // The repository list keeps these statuses current itself.
    if (!readsOwnStatus) return;
    if (didInitialFetchRef.current) return;
    // Eagerly fetch status on mount when it's not yet in the store
    // (e.g. worktree was just created and the poll cycle hasn't run yet)
    if (gitStatus && gitStatus.detail !== "summary") return;
    didInitialFetchRef.current = true;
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
  }, [effectiveLocation, gitStatus, project.id, readsOwnStatus, statusKey]);

  // Auto-switch when the current view becomes empty but the other has files.
  // Applied during render so the filter never paints a frame for an empty
  // view before switching.
  if (gitStatus) {
    if (
      diffFilter === "changes" &&
      gitStatus.unstaged.length === 0 &&
      gitStatus.staged.length > 0
    ) {
      setDiffFilter("staged");
    } else if (
      diffFilter === "staged" &&
      gitStatus.staged.length === 0 &&
      gitStatus.unstaged.length > 0
    ) {
      setDiffFilter("changes");
    }
  }

  function handleSelectFile(path: string | null, staged: boolean) {
    if (repository) {
      repository.onSelectFile?.(path, staged);
      return;
    }
    setSelectedFile(path);
    setSelectedStaged(staged);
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

  async function handleRefresh() {
    setRefreshing(true);
    try {
      if (statusKey && effectiveLocation !== project.location) {
        await readBridge()
          .gitFetch({ projectLocation: effectiveLocation, remote: "origin", prune: true })
          .catch(() => undefined);
        const status = await readBridge()
          .getGitStatus({ projectLocation: effectiveLocation })
          .catch(() => undefined);
        if (status) useGitStore.getState().setWorktreeStatus(statusKey, status);
        return;
      }
      if (repository?.onRefreshAll)
        await repository.onRefreshAll(isNested ? project.id : undefined);
      if (isNested) {
        await readRepositoryDetails(project, { fetchRemote: true });
        return;
      }
      // Manual refresh runs a full sync: git fetch + project snapshot
      // (status, branches, worktrees, gh check) + per-worktree status +
      // source-branch info + PR data.
      await refreshGitProject({ id: project.id, location: project.location }, "manual", "full", {
        fetchRemote: true,
      });
    } finally {
      setRefreshing(false);
      setRefreshKey((k) => k + 1);
    }
  }

  return (
    <PageLayout
      title={t`Git Review`}
      contentHeaderChildren={
        <>
          <div className="poracode-overlay-header__controls flex min-w-0 shrink items-center gap-2 pl-1.5">
            <span className="min-w-0 max-w-[min(200px,30vw)] truncate font-mono text-[13px] font-medium tracking-tight text-muted">
              {repository?.name ?? project.name}
            </span>
            {gitStatus?.branch ? (
              <>
                {hasFixedBranch ? (
                  <Tooltip delay={300}>
                    <Tooltip.Trigger
                      tabIndex={-1}
                      className="min-w-0 max-w-[min(140px,20vw)] shrink"
                    >
                      <span className="inline-flex h-5 w-full min-w-0 items-center gap-1 rounded-md px-1.5 text-xs text-muted">
                        <GitBranch className="size-3 shrink-0 text-muted/50" />
                        <span className="min-w-0 truncate">{gitStatus.branch}</span>
                      </span>
                    </Tooltip.Trigger>
                    <Tooltip.Content placement="bottom">{gitStatus.branch}</Tooltip.Content>
                  </Tooltip>
                ) : (
                  <BranchSelector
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
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-5 min-w-0 max-w-[min(140px,24vw)] shrink px-1.5 text-xs text-muted"
                        aria-label={t`Switch branch`}
                      >
                        <GitBranch className="size-3 shrink-0 text-muted/50" />
                        <span className="min-w-0 truncate">{gitStatus.branch}</span>
                        <ChevronDown className="size-3 shrink-0" />
                      </Button>
                    }
                  />
                )}
                {((gitStatus.behind ?? 0) > 0 || (gitStatus.ahead ?? 0) > 0) && (
                  <span className="shrink-0 text-xs text-muted/60">
                    ↓{gitStatus.behind ?? 0} ↑{gitStatus.ahead ?? 0}
                  </span>
                )}
              </>
            ) : null}
            {repository?.filter}
          </div>
          {selectedFile && (
            <div className="poracode-overlay-header__controls flex items-center gap-3">
              <button
                type="button"
                className="flex items-center gap-1 rounded px-1.5 py-0.5 text-xs text-muted hover:text-foreground"
                onClick={() => handleSelectFile(null, false)}
              >
                <ArrowLeft className="size-3" />
                <Trans>All files</Trans>
              </button>
              <span className="min-w-0 truncate text-xs font-medium text-foreground">
                {repository?.name ? <span className="text-muted">{repository.name} / </span> : null}
                {selectedFile}
              </span>
            </div>
          )}

          <div className="flex-1" />

          {!selectedFile && (
            <div className="poracode-overlay-header__controls flex items-center">
              <Dropdown>
                <Button variant="ghost" size="sm" className="h-5 px-1.5 text-xs text-muted">
                  {diffFilter === "changes"
                    ? gitStatus
                      ? t`Changes (${gitStatus.unstaged.length})`
                      : t`Changes`
                    : gitStatus
                      ? t`Staged (${gitStatus.staged.length})`
                      : t`Staged`}
                  <ChevronDown className="size-3" />
                </Button>
                <Dropdown.Popover placement="bottom" className="min-w-0">
                  <Dropdown.Menu
                    className="text-xs"
                    selectedKeys={new Set([diffFilter])}
                    selectionMode="single"
                    onSelectionChange={(keys: Selection) => {
                      const key =
                        keys === "all"
                          ? undefined
                          : (keys.values().next().value as DiffFilter | undefined);
                      if (key) setDiffFilter(key);
                    }}
                  >
                    {gitStatus && gitStatus.staged.length > 0 ? (
                      <Dropdown.Item id="staged" textValue={t`Staged`}>
                        <Dropdown.ItemIndicator />
                        <Label>{t`Staged (${gitStatus.staged.length})`}</Label>
                      </Dropdown.Item>
                    ) : null}
                    {gitStatus && gitStatus.unstaged.length > 0 ? (
                      <Dropdown.Item id="changes" textValue={t`Changes`}>
                        <Dropdown.ItemIndicator />
                        <Label>{t`Changes (${gitStatus.unstaged.length})`}</Label>
                      </Dropdown.Item>
                    ) : null}
                  </Dropdown.Menu>
                </Dropdown.Popover>
              </Dropdown>
            </div>
          )}

          <div className="poracode-overlay-header__controls flex items-center gap-0.5">
            <Tooltip delay={0}>
              <IconButton
                tone="muted"
                aria-label={t`Split view`}
                aria-pressed={diffMode === DIFF_MODE.Split}
                onPress={() => setDiffMode(DIFF_MODE.Split)}
              >
                <Columns2
                  className={`size-4 ${diffMode === DIFF_MODE.Split ? "text-foreground" : ""}`}
                />
              </IconButton>
              <Tooltip.Content>
                <Trans>Split view</Trans>
              </Tooltip.Content>
            </Tooltip>
            <Tooltip delay={0}>
              <IconButton
                tone="muted"
                aria-label={t`Unified view`}
                aria-pressed={diffMode === DIFF_MODE.Unified}
                onPress={() => setDiffMode(DIFF_MODE.Unified)}
              >
                <Rows2
                  className={`size-4 ${diffMode === DIFF_MODE.Unified ? "text-foreground" : ""}`}
                />
              </IconButton>
              <Tooltip.Content>
                <Trans>Unified view</Trans>
              </Tooltip.Content>
            </Tooltip>
            <Tooltip delay={0}>
              <IconButton tone="muted" aria-label={t`Refresh`} onPress={() => void handleRefresh()}>
                <RefreshCw className={`size-4 ${refreshing ? "animate-spin" : ""}`} />
              </IconButton>
              <Tooltip.Content>
                <Trans>Refresh</Trans>
              </Tooltip.Content>
            </Tooltip>
          </div>
        </>
      }
      sidebar={
        repository?.sidebar ?? (
          <GitReviewSidebar
            key={project.id}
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
            {...(repository?.name ? { repositoryName: repository.name } : {})}
            {...(repository?.onCommitted ? { onCommitted: repository.onCommitted } : {})}
            filesHeader={
              repository?.header ??
              (gitStatus?.isRepo === false && repositoryLookup?.error !== undefined ? (
                <RepositoryReadError
                  message={t`Couldn't look for repositories in this folder.`}
                  onRetry={repositoryLookup.retry}
                />
              ) : null)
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
            {...(threadId ? { threadId } : {})}
          />
        )
      }
      content={
        repository?.content ?? (
          <GitDiffContent
            key={project.id}
            project={effectiveProject}
            gitStatus={gitStatus}
            selectedFile={selectedFile}
            selectedStaged={selectedStaged}
            diffMode={diffMode}
            diffFilter={diffFilter}
            refreshKey={refreshKey}
            worktreePath={worktreePath}
          />
        )
      }
    />
  );
}
