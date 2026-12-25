import { useEffect, useRef, useState } from "react";
import { useShallow } from "zustand/shallow";
import type { GhListPullRequestsResult, Project } from "@/shared/contracts";
import { isHomeProject } from "@/shared/homeScope";
import { friendlyError } from "@/shared/messages";
import { readBridge } from "@/renderer/bridge";
import { useBrowserReviewOnline } from "@/renderer/browser/offlineReviewCache";
import { useAppStore } from "@/renderer/state/appStore";
import { buildBranchNamePrKey } from "@/renderer/state/gitSelectors";
import { useGitStore } from "@/renderer/state/gitStore";
import { useReachableProjectFilter } from "@/renderer/state/remoteServers/reachability";
import { useWorkspaceProjectFilter } from "@/renderer/state/workspaceSelectors";
import { readTtlCache, writeTtlCache, type TtlCache } from "@/renderer/utils/ttlCache";
import { repoIdentityKey } from "@/shared/repoIdentity";
import { dedupePrProjects, dedupePullRequestEntries } from "./prProjectDedupe";
import { pullRequestAccountKey, type PrListState, type PullRequestEntry } from "./prListModel";

export interface ProjectFailure {
  project: Project;
  message: string;
}

// The overlay unmounts on close, so without this every open waited for the host
// again. Each open still refetches; the rows only change in place.
const LIST_CACHE_TTL_MS = 10 * 60_000;
const listCache: TtlCache<{ result: GhListPullRequestsResult; requestedAt: number }> = new Map();

/** The location is part of the key: a moved project is another checkout. */
function projectKey(project: Project): string {
  return `${project.id}\0${JSON.stringify(project.location)}`;
}

function listCacheKey(project: Project, state: PrListState): string {
  return `${projectKey(project)}\0${state}`;
}

/** Each project's last answer, by project id. */
type ListResults = Record<string, GhListPullRequestsResult>;

function readCachedResults(projects: readonly Project[], state: PrListState): ListResults {
  const results: ListResults = {};
  for (const project of projects) {
    const cached = readTtlCache(listCache, listCacheKey(project, state), LIST_CACHE_TTL_MS);
    if (cached) results[project.id] = cached.result;
  }
  return results;
}

/** The cache outlives the component, so tests need a cold start between cases. */
export function resetPullRequestListCache(): void {
  listCache.clear();
}

/**
 * Fans the review list out over the workspace's projects. Two checkouts of the
 * same origin return identical rows, so only one of them is queried; when the origin
 * is not known yet both are, and the repeated rows are collapsed.
 */
export function usePullRequestListData(options: {
  remoteDesktopId?: string | undefined;
  state: PrListState;
}) {
  const browserOnline = useBrowserReviewOnline();
  const isInWorkspace = useWorkspaceProjectFilter();
  // Projects mirrored from a device that is offline are left out: every request
  // would fail, and the list reappears with the device.
  const isReachable = useReachableProjectFilter();
  const activeProjects = useAppStore(
    useShallow((state) =>
      state.projects.filter(
        (project) =>
          !project.disabled &&
          !isHomeProject(project) &&
          isInWorkspace(project) &&
          (!options.remoteDesktopId || project.remoteServerId === options.remoteDesktopId) &&
          isReachable(project),
      ),
    ),
  );
  const projects = useGitStore(
    useShallow((state) =>
      dedupePrProjects(activeProjects, (project) =>
        repoIdentityKey(state.statuses[project.id]?.remoteInfo),
      ),
    ),
  );
  const hasProjects = useAppStore((state) =>
    state.projects.some((project) => !project.disabled && !isHomeProject(project)),
  );
  const prData = useGitStore((state) => state.prData);
  const [results, setResults] = useState<ListResults>({});
  const [failures, setFailures] = useState<ProjectFailure[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshVersion, setRefreshVersion] = useState(0);

  const projectsKey = projects.map(projectKey).join("\n");
  const dataKey = JSON.stringify([projectsKey, options.state]);
  const requestKey = JSON.stringify([dataKey, refreshVersion, browserOnline]);
  const activeRequestKey = useRef(requestKey);
  const [previousDataKey, setPreviousDataKey] = useState<string | null>(null);
  const [previousRequestKey, setPreviousRequestKey] = useState<string | null>(null);
  if (previousRequestKey !== requestKey) {
    setPreviousRequestKey(requestKey);
    // A refresh keeps the current rows on screen; each project's rows are
    // replaced when its own response arrives.
    if (previousDataKey !== dataKey) {
      setPreviousDataKey(dataKey);
      setResults(readCachedResults(projects, options.state));
    }
    setFailures([]);
    setLoading(projects.length > 0);
  }

  useEffect(() => {
    activeRequestKey.current = requestKey;
    let cancelled = false;
    const fresh = () => !cancelled && activeRequestKey.current === requestKey;
    const requestedAt = Date.now();
    const requests = projects.map((project) =>
      (options.state === "open"
        ? readBridge().ghListPullRequests({ projectLocation: project.location })
        : readBridge().forgeListPullRequestsInState({
            projectLocation: project.location,
            state: options.state,
          })
      ).then(
        (result) => {
          // Kept even when the page closed meanwhile, unless a later request answered first.
          const cacheKey = listCacheKey(project, options.state);
          if ((listCache.get(cacheKey)?.value.requestedAt ?? 0) <= requestedAt) {
            writeTtlCache(listCache, cacheKey, { result, requestedAt });
          }
          if (!fresh()) return;
          setResults((current) => ({ ...current, [project.id]: result }));
        },
        (reason: unknown) => {
          if (!fresh()) return;
          setFailures((current) => [...current, { project, message: friendlyError(reason) }]);
        },
      ),
    );
    void Promise.allSettled(requests).then(() => {
      if (fresh()) setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [projects, requestKey, options.state]);

  const entries: PullRequestEntry[] = projects.flatMap((project) =>
    (results[project.id]?.pullRequests ?? []).map((summary) => ({ project, summary })),
  );

  return {
    projects,
    /** False only when there is no project at all, not when all are offline or elsewhere. */
    hasProjects,
    // A write updates the selected review before the next list request finishes.
    // Project list data is a snapshot, so let that confirmed local state win.
    entries: dedupePullRequestEntries(entries, projects).filter((entry) => {
      if (options.state === "all") return true;
      const current = prData[buildBranchNamePrKey(entry.project.id, entry.summary.headBranch)];
      if (!current || current.number !== entry.summary.pr.number) return true;
      return (current.state === "draft" ? "open" : current.state) === options.state;
    }),
    failures,
    loading,
    /** Some project's rows are still unknown, as opposed to being refreshed. */
    loadingRows: loading && projects.some((project) => !results[project.id]),
    refresh: () => setRefreshVersion((current) => current + 1),
    accountKey: (entry: PullRequestEntry) =>
      pullRequestAccountKey(entry.summary, results[entry.project.id]?.viewerLogin),
  };
}
