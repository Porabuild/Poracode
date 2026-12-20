import { useEffect } from "react";
import type { Project, ProjectLocation } from "@/shared/contracts";
import { parseDraftProjectId } from "@/shared/paneId";
import { readBridge } from "@/renderer/bridge";
import { useAppStore } from "@/renderer/state/appStore";
import { useExperimentStore } from "@/renderer/state/experimentStore";
import {
  buildActiveProjectsKey,
  buildBranchPrPrefetchThreadKeys,
  buildWorktreeWatchThreadKeys,
  diffProjectKeys,
} from "@/renderer/state/projectKeys";
import { useDevTerminalStore } from "@/renderer/state/devTerminalStore";
import { useFileEditorStore } from "@/renderer/state/fileEditorStore";
import { useGitStore } from "@/renderer/state/gitStore";
import { usePanelStore } from "@/renderer/state/panelStore";
import { useSidebarUiStore } from "@/renderer/state/sidebarUiStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { useAuxiliaryThreadWindows } from "@/renderer/state/auxiliaryThreadWindows";
import { runRendererAction } from "@/renderer/state/rendererActionStore";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { isRemoteProjectUnreachable } from "@/renderer/state/remoteServers/reachability";
import { shouldPollProject } from "@/renderer/state/wslBackgroundActivity";
import {
  cleanupGitRefreshProjects,
  getProjectActiveWorktreePaths,
  getWatcherRefreshMode,
  ownsGitProjectWatches,
  prefetchBranchPrData,
  refreshGitProject,
  stopPendingPrRefresh,
  syncPendingPrRefreshProjects,
  syncWatchedWorktreeProjects,
} from "@/renderer/state/gitRefresh";
import {
  GIT_FETCH_PRIORITY_INTERVAL_MS,
  GIT_FETCH_BACKGROUND_INTERVAL_MS,
} from "@/renderer/utils/gitHelpers";

const WSL_STATUS_POLL_INTERVAL_MS = 3_000;

/**
 * Subscribe to a store and invoke `onChange` whenever any of the selected
 * fields changes identity. Collapses the otherwise-identical "compare a fixed
 * field tuple, then re-sync" guards so the worktree-watch subscriptions below
 * stay in one shape instead of four hand-written `===` chains.
 */
function subscribeToFieldChanges<S>(
  subscribe: (listener: (state: S, prev: S) => void) => () => void,
  selectFields: (state: S) => readonly unknown[],
  onChange: () => void,
): () => void {
  return subscribe((state, prev) => {
    const next = selectFields(state);
    const previous = selectFields(prev);
    if (next.some((value, index) => value !== previous[index])) onChange();
  });
}

export function useGitRefresh(storeHydrated: boolean, scopeProjectId?: string) {
  // Subscribe only to the active-project identity/location key so draft config
  // writes do not invalidate the whole shell.
  const activeProjectsKey = useAppStore((state) =>
    buildActiveProjectsKey(
      scopeProjectId
        ? state.projects.filter((project) => project.id === scopeProjectId)
        : state.projects,
    ),
  );
  useEffect(() => {
    // `activeProjectsKey` is this run's request identity: the project set
    // below must derive from the same store snapshot, otherwise the key raced
    // ahead and this run would watch/fetch a stale set.
    const requestKey = activeProjectsKey;
    const projectsSnapshot = useAppStore
      .getState()
      .projects.filter((project) => scopeProjectId === undefined || project.id === scopeProjectId);
    if (buildActiveProjectsKey(projectsSnapshot) !== requestKey) return;
    const allActiveProjects = projectsSnapshot.filter((project) => !project.disabled);
    if (!storeHydrated) return;
    cleanupGitRefreshProjects(new Set(allActiveProjects.map((project) => project.id)));
    // Reachability is a property of the project's host: the managed host is
    // always reachable, a paired host only while its connection is up.
    const reachableProjects = () =>
      allActiveProjects.filter((project) => !isRemoteProjectUnreachable(project));
    let activeProjects = reachableProjects();
    const projectRuns = new Map(activeProjects.map((project) => [project.id, Symbol()]));
    // Projects whose watch settled in this run. A project watch replaces every
    // watcher of that project's worktrees, so worktree sets register after it.
    const watchedProjectIds = new Set<string>();
    const nativeWslWatches = new Map<string, Set<string | undefined>>();
    const wslFallbackProjects = new Set<string>();
    let wslStatusPollIntervalId: ReturnType<typeof setInterval> | undefined;

    let isActive = true;
    const lastFetchTimes = new Map<string, number>();
    const pendingFetchProjectIds = new Set<string>();
    let previousPriorityProjectIds = new Set<string>();
    const projectActiveCheck = (projectId: string) => {
      const run = projectRuns.get(projectId);
      return () => isActive && run !== undefined && projectRuns.get(projectId) === run;
    };

    type QueuedWatcherScope = {
      timer: ReturnType<typeof setTimeout>;
      includeMainStatus: boolean;
      allWorktrees: boolean;
      worktreePaths: Set<string>;
    };
    const watcherDebounceTimers = new Map<string, QueuedWatcherScope>();
    const watcherDetailTimers = new Map<string, QueuedWatcherScope>();
    const WATCHER_DEBOUNCE_MS = 250;
    const WATCHER_DETAILS_INTERVAL_MS = 2_000;

    function runWatcherRefresh(
      project: { id: string; location: ProjectLocation },
      scope: QueuedWatcherScope,
      reason: "watcher" | "watcher-details",
    ) {
      const isProjectActive = projectActiveCheck(project.id);
      if (!isProjectActive()) return;
      const scopedOptions = scope.allWorktrees
        ? scope.includeMainStatus
          ? {}
          : { includeMainStatus: false }
        : { includeMainStatus: scope.includeMainStatus, worktreePaths: [...scope.worktreePaths] };
      void refreshGitProject(
        project,
        reason,
        reason === "watcher" ? getWatcherRefreshMode(project.id) : "status",
        {
          isActive: isProjectActive,
          ...scopedOptions,
        },
      );
    }

    function scheduleWatcherRefresh(
      project: { id: string; location: ProjectLocation },
      worktreePath?: string,
    ) {
      if (!isActive) return;
      const existing = watcherDebounceTimers.get(project.id);
      if (existing) clearTimeout(existing.timer);
      const scopedToWorktree = Boolean(worktreePath);
      const scope: QueuedWatcherScope = existing ?? {
        timer: 0 as unknown as ReturnType<typeof setTimeout>,
        includeMainStatus: false,
        allWorktrees: false,
        worktreePaths: new Set<string>(),
      };
      const pendingDetails = watcherDetailTimers.get(project.id);
      const details: QueuedWatcherScope = pendingDetails ?? {
        timer: 0 as unknown as ReturnType<typeof setTimeout>,
        includeMainStatus: false,
        allWorktrees: false,
        worktreePaths: new Set<string>(),
      };
      for (const pending of [scope, details]) {
        if (!scopedToWorktree) {
          pending.includeMainStatus = true;
          pending.allWorktrees = true;
        } else if (!pending.allWorktrees && worktreePath) {
          pending.worktreePaths.add(worktreePath);
        }
      }
      scope.timer = setTimeout(() => {
        watcherDebounceTimers.delete(project.id);
        runWatcherRefresh(project, scope, "watcher");
      }, WATCHER_DEBOUNCE_MS);
      watcherDebounceTimers.set(project.id, scope);
      // Summaries keep the hot watcher path cheap. A bounded follow-up refreshes
      // line counts used outside Git Review, even during continuous agent edits.
      if (!pendingDetails) {
        details.timer = setTimeout(() => {
          watcherDetailTimers.delete(project.id);
          runWatcherRefresh(project, details, "watcher-details");
        }, WATCHER_DETAILS_INTERVAL_MS);
        watcherDetailTimers.set(project.id, details);
      }
    }

    function getPriorityProjectIds(): Set<string> {
      const state = useAppStore.getState();
      const priorityProjectIds = new Set<string>();

      if (state.view.kind === "draft" && state.view.projectId) {
        priorityProjectIds.add(state.view.projectId);
        return priorityProjectIds;
      }

      if (state.view.kind === "experiment") {
        priorityProjectIds.add(state.view.projectId);
        return priorityProjectIds;
      }

      if (state.view.kind !== "thread") {
        return priorityProjectIds;
      }

      for (const paneId of state.view.panes) {
        const draftProjectId = parseDraftProjectId(paneId);
        if (draftProjectId) {
          priorityProjectIds.add(draftProjectId);
          continue;
        }
        const threadProjectId = state.threads.find((thread) => thread.id === paneId)?.projectId;
        if (threadProjectId) {
          priorityProjectIds.add(threadProjectId);
        }
      }

      return priorityProjectIds;
    }

    function startProject(project: Project) {
      const isProjectActive = projectActiveCheck(project.id);
      // Reuse the per-host queue across reconnects so initial snapshots and
      // watcher registration leave capacity for chat and connection probes.
      void runRendererAction(
        `git:initial:${project.remoteServerId ?? "local"}`,
        async () => {
          if (!isProjectActive()) return;
          if (ownsGitProjectWatches())
            await readBridge()
              .gitWatchProject({ projectId: project.id, projectLocation: project.location })
              .catch(() => undefined);
          if (!isProjectActive()) return;
          watchedProjectIds.add(project.id);
          // The watch dropped this project's worktree watchers, so anything this
          // renderer registered or cached for it before now is stale: reset the
          // project's cache, then register its current worktree set.
          cleanupGitRefreshProjects(
            new Set(
              activeProjects
                .map((candidate) => candidate.id)
                .filter((projectId) => projectId !== project.id),
            ),
          );
          syncWatchedWorktreeProjects([project]);
          prefetchVisibleBranchPrData(new Set([project.id]));
          await refreshGitProject(project, "initial", "full", { isActive: isProjectActive });
        },
        { queue: true },
      ).catch(() => undefined);
    }

    function syncActiveWorktrees() {
      if (!isActive) return;
      // Until its watch settles, a project's worktree set would be wiped by it.
      syncWatchedWorktreeProjects(
        activeProjects.filter((project) => watchedProjectIds.has(project.id)),
      );
      syncPendingPrRefreshProjects(activeProjects);
      syncWslStatusPolling();
    }

    // An unreachable paired host cannot be told to stop watching: the call would
    // wait out its deadline once per project on the shared desktop bridge. Its
    // watch is replaced when the host returns.
    function releaseProjectWatch(project: Project) {
      if (!ownsGitProjectWatches() || isRemoteProjectUnreachable(project)) return;
      readBridge()
        .gitUnwatchProject({ projectId: project.id })
        .catch(() => undefined);
    }

    function prefetchVisibleBranchPrData(onlyProjectIds?: ReadonlySet<string>) {
      if (!isActive) return;
      // One bulk PR query keeps sidebar rows current when a thread becomes
      // visible (for example after "See more") without spawning one `gh pr
      // view` process per worktree. Do not put this on the view-change path:
      // plain thread switches must not spawn Git work while the panel is hidden.
      for (const project of activeProjects) {
        if (onlyProjectIds && !onlyProjectIds.has(project.id)) continue;
        if (isRemoteProjectUnreachable(project)) continue;
        if (!shouldPollProject(project)) continue;
        void prefetchBranchPrData(project);
      }
    }

    const unsubWatcher = readBridge().onSupervisorEvent((event) => {
      if (event.type === "project-tree-changed" && event.wslWatch) {
        const ready = nativeWslWatches.get(event.projectId);
        const available = event.wslWatch === "native-v1";
        if (ready && ready.has(event.worktreePath) !== available) {
          if (available) ready.add(event.worktreePath);
          else ready.delete(event.worktreePath);
          syncWslStatusPolling();
        }
      }
      // Ignore-only edits still refresh file views. Older hosts/fallbacks omit
      // the hint, so their worktree notifications retain the full refresh.
      if (
        event.type === "git-changed" ||
        (event.type === "project-tree-changed" && event.gitChanged !== false)
      ) {
        console.log(
          `[git-refresh] watcher-event ${event.type} project=${event.projectId}${event.worktreePath ? ` worktree=${event.worktreePath}` : ""}`,
        );
        const project = activeProjects.find((p) => p.id === event.projectId);
        if (project) scheduleWatcherRefresh(project, event.worktreePath);
      }
      if (event.type === "project-tree-changed") {
        const editorRoot = useFileEditorStore.getState().rootContext;
        if (
          editorRoot &&
          editorRoot.projectId === event.projectId &&
          (!event.worktreePath || editorRoot.worktreePath === event.worktreePath)
        ) {
          useFileEditorStore.getState().bumpRefreshToken();
          void useFileEditorStore.getState().refreshOpenBuffers();
        }
      }
    });

    syncActiveWorktrees();
    for (const project of activeProjects) {
      startProject(project);
    }
    // A paired host's status must not tear down local watchers and restart
    // every project's initial HTTP batch. Reconcile only the changed host.
    const unsubRemoteReachability = useRemoteServersStore.subscribe(() => {
      const nextProjects = reachableProjects();
      const nextIds = new Set(nextProjects.map((project) => project.id));
      const added = nextProjects.filter((project) => !projectRuns.has(project.id));
      const removed = activeProjects.filter((project) => !nextIds.has(project.id));
      if (added.length === 0 && removed.length === 0) return;
      activeProjects = nextProjects;
      for (const project of removed) {
        projectRuns.delete(project.id);
        watchedProjectIds.delete(project.id);
        nativeWslWatches.delete(project.id);
        const entry = watcherDebounceTimers.get(project.id);
        if (entry) clearTimeout(entry.timer);
        watcherDebounceTimers.delete(project.id);
        const details = watcherDetailTimers.get(project.id);
        if (details) clearTimeout(details.timer);
        watcherDetailTimers.delete(project.id);
        lastFetchTimes.delete(project.id);
        releaseProjectWatch(project);
      }
      cleanupGitRefreshProjects(nextIds);
      for (const project of added) {
        projectRuns.set(project.id, Symbol());
        startProject(project);
      }
      syncActiveWorktrees();
    });
    const unsubPendingPrRefresh = useGitStore.subscribe((state, prev) => {
      if (
        state.statuses !== prev.statuses ||
        state.prData !== prev.prData ||
        state.prDetails !== prev.prDetails
      ) {
        syncPendingPrRefreshProjects(activeProjects);
      }
    });
    const unsubActiveWorktreeApp = useAppStore.subscribe((state, prev) => {
      if (state.view !== prev.view || state.projects !== prev.projects) {
        syncActiveWorktrees();
        return;
      }
      if (state.threads === prev.threads) return;
      const changedProjects = diffProjectKeys(
        buildWorktreeWatchThreadKeys(prev.threads),
        buildWorktreeWatchThreadKeys(state.threads),
      );
      if (changedProjects.size > 0) syncActiveWorktrees();
    });
    const unsubBranchPrPrefetchApp = useAppStore.subscribe((state, prev) => {
      if (state.projects !== prev.projects) {
        prefetchVisibleBranchPrData();
        return;
      }
      if (state.threads === prev.threads) return;
      // Only projects whose PR-relevant thread fields changed: a turn ending in
      // one project must not spawn `gh pr list` for every other project.
      const changedProjectIds = diffProjectKeys(
        buildBranchPrPrefetchThreadKeys(prev.threads),
        buildBranchPrPrefetchThreadKeys(state.threads),
      );
      if (changedProjectIds.size > 0) prefetchVisibleBranchPrData(changedProjectIds);
    });
    const unsubThreadWindows = subscribeToFieldChanges(
      useAuxiliaryThreadWindows.subscribe,
      (state) => [state.ownWindowThreadIds],
      syncActiveWorktrees,
    );
    const unsubActiveWorktreeExperiments = subscribeToFieldChanges(
      useExperimentStore.subscribe,
      (state) => [state.experiments],
      () => {
        syncActiveWorktrees();
        prefetchVisibleBranchPrData();
      },
    );
    const unsubActiveWorktreePanel = subscribeToFieldChanges(
      usePanelStore.subscribe,
      (state) => [
        state.gitReviewContext,
        state.gitReviewAsPanel,
        state.gitOverlayOpen,
        state.mobileUtilityPage,
        state.filesPanelContext,
        state.rightPanelTab,
        state.rightPanelSplit,
        state.bottomPanelDocks,
        state.threadSortMode,
      ],
      syncActiveWorktrees,
    );
    const unsubActiveWorktreeSidebar = subscribeToFieldChanges(
      useSidebarUiStore.subscribe,
      (state) => [state.collapsedProjects, state.collapsedWorktrees, state.threadListLimits],
      () => {
        syncActiveWorktrees();
        prefetchVisibleBranchPrData();
      },
    );
    const unsubActiveWorktreeTerminal = subscribeToFieldChanges(
      useDevTerminalStore.subscribe,
      (state) => [state.isOpen, state.activeProjectId, state.activeWorktreePath],
      syncActiveWorktrees,
    );
    const unsubActiveWorktreeSettings = subscribeToFieldChanges(
      useSharedSettings.subscribe,
      (state) => [state.terminalPosition],
      syncActiveWorktrees,
    );

    async function fetchRemotes() {
      if (!isActive) return;
      if (typeof document !== "undefined" && !document.hasFocus()) {
        console.log("[git-refresh] fetch-skip windowFocused=false");
        return;
      }
      const now = Date.now();
      const priorityProjectIds = getPriorityProjectIds();
      const promotedProjectIds = new Set(
        [...priorityProjectIds].filter((projectId) => !previousPriorityProjectIds.has(projectId)),
      );
      const projectsToFetch = activeProjects.filter((project) => {
        if (pendingFetchProjectIds.has(project.id)) return false;
        if (lastFetchTimes.has(project.id) && !shouldPollProject(project)) return false;
        const isPriority = priorityProjectIds.has(project.id);
        const interval = isPriority
          ? GIT_FETCH_PRIORITY_INTERVAL_MS
          : GIT_FETCH_BACKGROUND_INTERVAL_MS;
        const lastFetchedAt = lastFetchTimes.get(project.id) ?? 0;
        const becamePriority = promotedProjectIds.has(project.id);
        return becamePriority || now - lastFetchedAt >= interval;
      });
      previousPriorityProjectIds = priorityProjectIds;
      if (projectsToFetch.length === 0) return;

      await Promise.all(
        projectsToFetch.map(async (project) => {
          const isProjectActive = projectActiveCheck(project.id);
          pendingFetchProjectIds.add(project.id);
          try {
            // Network fetches can wait for minutes. Keep background work from
            // filling the HTTP pool, including across effect replacements; one
            // queue per host so a slow host never delays another host's fetch.
            await runRendererAction(
              `git:background-fetch:${project.remoteServerId ?? "local"}`,
              async () => {
                if (!isProjectActive()) return;
                const isPriority = priorityProjectIds.has(project.id);
                const promoted = promotedProjectIds.has(project.id);
                console.log(
                  `[git-refresh] fetch-start project=${project.id} priority=${isPriority} promoted=${promoted}`,
                );
                lastFetchTimes.set(project.id, Date.now());
                try {
                  await readBridge().gitFetch({
                    projectLocation: project.location,
                    remote: "origin",
                    prune: true,
                  });
                } catch {
                  // ignore — remote may be unreachable
                }
                if (isProjectActive()) {
                  void refreshGitProject(project, "fetch", "full", {
                    isActive: isProjectActive,
                  });
                }
              },
              { queue: true },
            );
          } finally {
            pendingFetchProjectIds.delete(project.id);
          }
        }),
      );
    }

    function pollPriorityWslStatus() {
      if (!isActive) return;
      if (typeof document !== "undefined" && !document.hasFocus()) return;
      const priorityProjectIds = getPriorityProjectIds();
      for (const project of activeProjects) {
        if (!wslFallbackProjects.has(project.id)) continue;
        if (!shouldPollProject(project)) continue;
        if (!priorityProjectIds.has(project.id)) continue;
        void refreshGitProject(project, "poll", "status", {
          isActive: projectActiveCheck(project.id),
        });
      }
    }

    // Defer the first remote fetch until after the initial refresh batch has
    // had a chance to paint UI. Running them concurrently means git fetch's
    // ref updates (legitimate `.git/refs/...` writes) trigger watcher events
    // mid-init, which queue a redundant refresh-after-init. Letting init
    // finish first cleanly separates "local snapshot" from "remote sync".
    const initialFetchTimer = setTimeout(() => void fetchRemotes(), 5000);
    const fetchIntervalId = setInterval(
      () => void fetchRemotes(),
      Math.min(GIT_FETCH_PRIORITY_INTERVAL_MS, GIT_FETCH_BACKGROUND_INTERVAL_MS),
    );
    function syncWslStatusPolling() {
      wslFallbackProjects.clear();
      for (const project of activeProjects) {
        if (project.location.kind !== "wsl") continue;
        const ready = nativeWslWatches.get(project.id) ?? new Set<string | undefined>();
        nativeWslWatches.set(project.id, ready);
        // The root and each external worktree have independent subscriptions.
        const paths = new Set(getProjectActiveWorktreePaths(project.id));
        for (const path of ready) {
          if (path !== undefined && !paths.has(path)) ready.delete(path);
        }
        if (!ready.has(undefined) || ready.size !== paths.size + 1) {
          wslFallbackProjects.add(project.id);
        }
      }
      if (wslFallbackProjects.size > 0 && wslStatusPollIntervalId === undefined) {
        wslStatusPollIntervalId = setInterval(pollPriorityWslStatus, WSL_STATUS_POLL_INTERVAL_MS);
      } else if (wslFallbackProjects.size === 0 && wslStatusPollIntervalId !== undefined) {
        clearInterval(wslStatusPollIntervalId);
        wslStatusPollIntervalId = undefined;
      }
    }

    return () => {
      isActive = false;
      clearTimeout(initialFetchTimer);
      clearInterval(fetchIntervalId);
      if (wslStatusPollIntervalId !== undefined) clearInterval(wslStatusPollIntervalId);
      for (const entry of watcherDebounceTimers.values()) clearTimeout(entry.timer);
      watcherDebounceTimers.clear();
      for (const entry of watcherDetailTimers.values()) clearTimeout(entry.timer);
      watcherDetailTimers.clear();
      unsubRemoteReachability();
      unsubPendingPrRefresh();
      unsubActiveWorktreeApp();
      unsubBranchPrPrefetchApp();
      unsubThreadWindows();
      unsubActiveWorktreeExperiments();
      unsubActiveWorktreePanel();
      unsubActiveWorktreeSidebar();
      unsubActiveWorktreeTerminal();
      unsubActiveWorktreeSettings();
      stopPendingPrRefresh();
      unsubWatcher();
      for (const project of activeProjects) releaseProjectWatch(project);
      cleanupGitRefreshProjects(new Set());
    };
  }, [storeHydrated, activeProjectsKey, scopeProjectId]);
}
