import { useEffect, useRef, useState } from "react";
import { toast } from "@heroui/react";
import { useLingui } from "@lingui/react/macro";
import { useShallow } from "zustand/shallow";
import type {
  GhGetWorkflowDefinitionResult,
  GhGetWorkflowRunResult,
  GhListWorkflowRunsResult,
  GhListWorkflowsResult,
  GitHubAccount,
  GitHubAccountRef,
  GitHubActionsRun,
  GitHubActionsWorkflow,
  GitHubActionsWorkflowDefinition,
} from "@/shared/contracts";
import { isHomeProject } from "@/shared/homeScope";
import { friendlyError } from "@/shared/messages";
import { readBridge } from "@/renderer/bridge";
import { useAppStore } from "@/renderer/state/appStore";
import { useReachableProjectFilter } from "@/renderer/state/remoteServers/reachability";
import { useSidebarUiStore } from "@/renderer/state/sidebarUiStore";
import { readTtlCache, writeTtlCache, type TtlCache } from "@/renderer/utils/ttlCache";

const POLL_INTERVAL_MS = 5_000;
const DISPATCH_DISCOVERY_TIMEOUT_MS = 30_000;

function workflowRunIsActive(run: GitHubActionsRun): boolean {
  return run.status.toLowerCase() !== "completed";
}

/** Without a selected account the host picks one per repository; that lane is `auto`. */
function accountCacheKey(account: GitHubAccountRef | undefined): string {
  if (!account) return "auto";
  return `${encodeURIComponent(account.host)}:${encodeURIComponent(account.login)}`;
}

function projectAccountCacheKey(projectId: string, account: GitHubAccountRef | undefined): string {
  return `${projectId}\0account:${accountCacheKey(account)}`;
}

function workflowCacheKey(
  projectId: string,
  workflowId: number,
  account: GitHubAccountRef | undefined,
): string {
  return `${projectAccountCacheKey(projectId, account)}\0${workflowId}`;
}

function definitionCacheKey(
  projectId: string,
  workflowId: number,
  account: GitHubAccountRef | undefined,
  ref?: string,
): string {
  return `${workflowCacheKey(projectId, workflowId, account)}\0${ref ?? ""}`;
}

function runDetailsCacheKey(
  projectId: string,
  runId: number,
  account: GitHubAccountRef | undefined,
): string {
  return `${projectAccountCacheKey(projectId, account)}\0run:${runId}`;
}

// Module scope rather than refs: the overlay unmounts on close, so per-instance
// caches were discarded every time and each reopen sat on an empty sidebar
// waiting for the gh calls. Kept here, a reopen paints the last known workflows,
// runs, and inspected run details on its first frame while revalidating in place.
// Bounded by the projects and workflows actually visited, and dropped on reload.
//
// Runs expire quickly because an active run's status moves on its own; completed
// run details, workflow lists, accounts, and definitions stay valid much longer.
const RUNS_CACHE_TTL_MS = 60_000;
const WORKFLOWS_CACHE_TTL_MS = 10 * 60_000;
const DEFINITION_CACHE_TTL_MS = 10 * 60_000;
const COMPLETED_RUN_DETAILS_TTL_MS = 10 * 60_000;
const ACTIVE_RUN_DETAILS_TTL_MS = 20_000;
const ACCOUNTS_CACHE_TTL_MS = 5 * 60_000;
const MAX_RUN_DETAILS_CACHE_ENTRIES = 100;

const workflowsCache: TtlCache<GitHubActionsWorkflow[]> = new Map();
const runsCache: TtlCache<GitHubActionsRun[]> = new Map();
const definitionCache: TtlCache<GitHubActionsWorkflowDefinition> = new Map();
const runDetailsCache: TtlCache<GitHubActionsRun> = new Map();
const accountsCache: TtlCache<GitHubAccount[]> = new Map();

function writeBoundedRunDetailCache(key: string, run: GitHubActionsRun): void {
  if (runDetailsCache.size >= MAX_RUN_DETAILS_CACHE_ENTRIES && !runDetailsCache.has(key)) {
    const oldestKey = runDetailsCache.keys().next().value;
    if (oldestKey !== undefined) runDetailsCache.delete(oldestKey);
  }
  writeTtlCache(runDetailsCache, key, run);
}

function cachedDetailMatchesListRun(
  cached: GitHubActionsRun,
  listRun: GitHubActionsRun | undefined,
): boolean {
  if (!listRun) return false;
  return (
    listRun.status === cached.status &&
    listRun.conclusion === cached.conclusion &&
    listRun.attempt === cached.attempt &&
    listRun.updatedAt === cached.updatedAt
  );
}

// In-flight deduplication prevents rapid workflow/run toggling from spawning
// duplicate `gh` subprocesses for the same request identity.
const inFlightWorkflows = new Map<string, Promise<GhListWorkflowsResult>>();
const inFlightRuns = new Map<string, Promise<GhListWorkflowRunsResult>>();
const inFlightDefinitions = new Map<string, Promise<GhGetWorkflowDefinitionResult>>();
const inFlightRunDetails = new Map<string, Promise<GhGetWorkflowRunResult>>();

function dedupeRequest<T>(
  map: Map<string, Promise<T>>,
  key: string,
  factory: () => Promise<T>,
): Promise<T> {
  const existing = map.get(key);
  if (existing) return existing;
  const promise = factory().finally(() => {
    if (map.get(key) === promise) map.delete(key);
  });
  map.set(key, promise);
  return promise;
}

// Stable empties so seeding never re-renders with a fresh [] on mount.
const EMPTY_WORKFLOWS: GitHubActionsWorkflow[] = [];
const EMPTY_RUNS: GitHubActionsRun[] = [];
const EMPTY_ACCOUNTS: GitHubAccount[] = [];

/**
 * Which workflow to show: the current one if it still exists, else the first
 * pinned one by name, else the first workflow.
 */
function resolveSelectedWorkflowId(
  projectId: string,
  workflows: GitHubActionsWorkflow[],
  current: number | null,
): number | null {
  if (workflows.some((workflow) => workflow.id === current)) return current;
  const pinned = new Set(useSidebarUiStore.getState().pinnedGitHubWorkflows[projectId] ?? []);
  const firstPinnedWorkflowId = workflows
    .filter((workflow) => pinned.has(workflow.id))
    .sort((a, b) => a.name.localeCompare(b.name))[0]?.id;
  return firstPinnedWorkflowId ?? workflows[0]?.id ?? null;
}

function cachedWorkflowsFor(
  projectId: string | undefined,
  account: GitHubAccountRef | undefined,
): GitHubActionsWorkflow[] | undefined {
  return projectId
    ? readTtlCache(
        workflowsCache,
        projectAccountCacheKey(projectId, account),
        WORKFLOWS_CACHE_TTL_MS,
      )
    : undefined;
}

function cachedWorkflowsForProject(
  projectId: string | undefined,
): GitHubActionsWorkflow[] | undefined {
  const account = projectId
    ? useAppStore.getState().projects.find((project) => project.id === projectId)?.ghAccount
    : undefined;
  return cachedWorkflowsFor(projectId, account);
}

function cachedRunsFor(
  projectId: string,
  workflowId: number,
  account: GitHubAccountRef | undefined,
): GitHubActionsRun[] | undefined {
  return readTtlCache(
    runsCache,
    workflowCacheKey(projectId, workflowId, account),
    RUNS_CACHE_TTL_MS,
  );
}

function cachedDefinitionFor(
  projectId: string,
  workflowId: number,
  account: GitHubAccountRef | undefined,
  ref?: string,
): GitHubActionsWorkflowDefinition | undefined {
  return readTtlCache(
    definitionCache,
    definitionCacheKey(projectId, workflowId, account, ref),
    DEFINITION_CACHE_TTL_MS,
  );
}

function cachedRunDetailsFor(
  projectId: string | undefined,
  runId: number | null,
  account: GitHubAccountRef | undefined,
): GitHubActionsRun | undefined {
  if (!projectId || runId === null) return undefined;
  const key = runDetailsCacheKey(projectId, runId, account);
  const entry = runDetailsCache.get(key);
  if (!entry) return undefined;
  const ttlMs = workflowRunIsActive(entry.value)
    ? ACTIVE_RUN_DETAILS_TTL_MS
    : COMPLETED_RUN_DETAILS_TTL_MS;
  return readTtlCache(runDetailsCache, key, ttlMs);
}

function cachedAccountsFor(projectId: string | undefined): GitHubAccount[] | undefined {
  return projectId ? readTtlCache(accountsCache, projectId, ACCOUNTS_CACHE_TTL_MS) : undefined;
}

/**
 * Drops every cached list and in-flight tracker. These caches deliberately
 * outlive the component, so tests need a seam to get a cold start between cases.
 */
export function resetGitHubActionsCaches(): void {
  workflowsCache.clear();
  runsCache.clear();
  definitionCache.clear();
  runDetailsCache.clear();
  accountsCache.clear();
  inFlightWorkflows.clear();
  inFlightRuns.clear();
  inFlightDefinitions.clear();
  inFlightRunDetails.clear();
}

export function useGitHubActionsViewModel(props: { projectId?: string; runId?: number }) {
  const { t } = useLingui();
  const isReachable = useReachableProjectFilter();
  const activeProjects = useAppStore(
    useShallow((state) =>
      state.projects.filter(
        (project) => !project.disabled && !isHomeProject(project) && isReachable(project),
      ),
    ),
  );
  const openGitHubActions = useAppStore((state) => state.openGitHubActions);
  const selectedProject =
    activeProjects.find((project) => project.id === props.projectId) ?? activeProjects[0];
  const selectedProjectId = selectedProject?.id;
  const ghAccount = selectedProject?.ghAccount;
  // Seeded from the cross-open cache so a reopen renders the last known list on
  // its first frame instead of an empty sidebar. Without a selected account the
  // seed is whatever the host's own pick returned last; workflow and run ids
  // belong to the repository, so it stays valid if the pick changes.
  const seedWorkflows = cachedWorkflowsFor(selectedProjectId, ghAccount);
  const [workflows, setWorkflows] = useState<GitHubActionsWorkflow[]>(
    seedWorkflows ?? EMPTY_WORKFLOWS,
  );
  const [runs, setRuns] = useState<GitHubActionsRun[]>(EMPTY_RUNS);
  const [selectedWorkflowId, setSelectedWorkflowId] = useState<number | null>(() =>
    seedWorkflows && selectedProjectId
      ? resolveSelectedWorkflowId(selectedProjectId, seedWorkflows, null)
      : null,
  );
  const [selectedRunId, setSelectedRunId] = useState<number | null>(props.runId ?? null);
  const [selectedRunDetails, setSelectedRunDetails] = useState<GitHubActionsRun | null>(
    () => cachedRunDetailsFor(selectedProjectId, props.runId ?? null, ghAccount) ?? null,
  );
  const [definition, setDefinition] = useState<GitHubActionsWorkflowDefinition | null>(null);
  const [definitionRef, setDefinitionRef] = useState<string | undefined>();
  const [definitionError, setDefinitionError] = useState<string | null>(null);
  const [loadingWorkflows, setLoadingWorkflows] = useState(false);
  const [loadingRuns, setLoadingRuns] = useState(false);
  const [loadingRun, setLoadingRun] = useState(false);
  const [loadingDefinition, setLoadingDefinition] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [workflowRefreshVersion, setWorkflowRefreshVersion] = useState(0);
  const [runsRefreshVersion, setRunsRefreshVersion] = useState(0);
  const [runRefreshVersion, setRunRefreshVersion] = useState(0);
  const [dispatchRequestedAt, setDispatchRequestedAt] = useState<number | null>(null);
  const [dispatching, setDispatching] = useState(false);
  const [pendingRunId, setPendingRunId] = useState<number | null>(null);
  const [deleteRun, setDeleteRun] = useState<GitHubActionsRun | null>(null);
  const [accounts, setAccounts] = useState<GitHubAccount[]>(
    () => cachedAccountsFor(selectedProjectId) ?? EMPTY_ACCOUNTS,
  );
  const [resolvedAccount, setResolvedAccount] = useState<GitHubAccountRef | undefined>();
  // A selection derived from the cache seed is a guess, not a choice: once the
  // real list lands it must still resolve to the default (first pinned), or a
  // workflow pinned while the overlay was closed would be ignored. Only an
  // explicit pick survives the refresh. Kept as state so the project switch
  // below can reset it during render; mirrored into a ref so the in-flight
  // fetch callbacks below always read the latest pick without refetching.
  const [userPickedWorkflow, setUserPickedWorkflow] = useState(false);
  const userPickedWorkflowRef = useRef(false);

  useEffect(() => {
    userPickedWorkflowRef.current = userPickedWorkflow;
  }, [userPickedWorkflow]);

  // Request identities: data keys identify the logical resource (used to
  // coalesce overlapping in-flight requests across mounts, polls, and toggles),
  // while request keys fold in trigger-only refresh versions for effect
  // restarts and staleness checks.
  const ghAccountKey = `${ghAccount?.host ?? ""}\0${ghAccount?.login ?? ""}`;
  const projectResetKey = `${selectedProjectId ?? ""}\0${props.runId ?? ""}`;
  const workflowsDataKey = `${selectedProjectId ?? ""}\0${ghAccountKey}`;
  const workflowsRequestKey = `${workflowsDataKey}\0${workflowRefreshVersion}`;
  const runsDataKey = `${selectedProjectId ?? ""}\0${selectedWorkflowId ?? ""}\0${ghAccountKey}`;
  const runsRequestKey = `${runsDataKey}\0${runsRefreshVersion}`;
  const definitionDataKey = `${selectedProjectId ?? ""}\0${selectedWorkflowId ?? ""}\0${ghAccountKey}\0${definitionRef ?? ""}`;
  const definitionRequestKey = `${definitionDataKey}\0${workflowRefreshVersion}`;
  const runDetailsDataKey = `${selectedProjectId ?? ""}\0${selectedRunId ?? ""}\0${ghAccountKey}`;
  const runDetailsKey = `${runDetailsDataKey}\0${runRefreshVersion}`;
  const activeWorkflowsKeyRef = useRef(workflowsRequestKey);
  const activeRunsKeyRef = useRef(runsRequestKey);
  const activeDefinitionKeyRef = useRef(definitionRequestKey);
  const activeRunDetailsKeyRef = useRef(runDetailsKey);
  const selectedRunIdRef = useRef(selectedRunId);
  useEffect(() => {
    selectedRunIdRef.current = selectedRunId;
  }, [selectedRunId]);

  // Switching project resets the view. Seed from cache rather than clearing, so
  // this also leaves the mount-time seed above intact (same references in, no
  // extra render out) instead of blanking it before the first paint. Applied
  // during render so the reset never paints a frame with the old project.
  const [prevProjectResetKey, setPrevProjectResetKey] = useState(projectResetKey);
  const projectChanged = prevProjectResetKey !== projectResetKey;
  if (projectChanged) {
    setPrevProjectResetKey(projectResetKey);
    const cached = cachedWorkflowsForProject(selectedProjectId);
    setWorkflows(cached ?? EMPTY_WORKFLOWS);
    setRuns(EMPTY_RUNS);
    setSelectedWorkflowId(
      cached && selectedProjectId
        ? resolveSelectedWorkflowId(selectedProjectId, cached, null)
        : null,
    );
    setSelectedRunId(props.runId ?? null);
    setSelectedRunDetails(
      cachedRunDetailsFor(selectedProjectId, props.runId ?? null, ghAccount) ?? null,
    );
    setDefinition(null);
    setDefinitionRef(undefined);
    setLoadingRuns(false);
    setLoadingDefinition(false);
    setLoadError(null);
    setDispatchRequestedAt(null);
    setResolvedAccount(undefined);
    setUserPickedWorkflow(false);
  }

  const [prevGhAccountKey, setPrevGhAccountKey] = useState(ghAccountKey);
  if (prevGhAccountKey !== ghAccountKey) {
    setPrevGhAccountKey(ghAccountKey);
    setDeleteRun(null);
    // A project switch has already reset the view and seeded it for the new account.
    if (!projectChanged) {
      setWorkflows(EMPTY_WORKFLOWS);
      setRuns(EMPTY_RUNS);
      setSelectedWorkflowId(null);
      setSelectedRunId(null);
      setSelectedRunDetails(null);
      setDefinition(null);
      setDefinitionRef(undefined);
      setLoadError(null);
      setLoadingWorkflows(true);
      setResolvedAccount(undefined);
    }
  }

  const [prevAccountsProject, setPrevAccountsProject] = useState(selectedProject);
  if (prevAccountsProject !== selectedProject) {
    setPrevAccountsProject(selectedProject);
    setAccounts(cachedAccountsFor(selectedProject?.id) ?? EMPTY_ACCOUNTS);
  }

  useEffect(() => {
    if (!selectedProject) {
      return;
    }
    let cancelled = false;
    void readBridge()
      .ghListAccounts({ runtime: selectedProject.location })
      .then((result) => {
        if (!cancelled) {
          writeTtlCache(accountsCache, selectedProject.id, result.accounts);
          setAccounts(result.accounts);
        }
      })
      .catch(() => {
        if (!cancelled && !cachedAccountsFor(selectedProject.id)) setAccounts(EMPTY_ACCOUNTS);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedProject]);

  const [prevWorkflowsKey, setPrevWorkflowsKey] = useState<string | null>(null);
  if (prevWorkflowsKey !== workflowsRequestKey) {
    setPrevWorkflowsKey(workflowsRequestKey);
    if (!selectedProject) {
      setLoadingWorkflows(false);
    } else {
      setLoadingWorkflows(true);
      setLoadError(null);
    }
  }

  useEffect(() => {
    activeWorkflowsKeyRef.current = workflowsRequestKey;
    if (!selectedProject) {
      return;
    }
    let cancelled = false;
    const capturedKey = workflowsRequestKey;
    void dedupeRequest(inFlightWorkflows, workflowsDataKey, () =>
      readBridge().ghListWorkflows({
        projectLocation: selectedProject.location,
        ...(ghAccount ? { ghAccount } : {}),
      }),
    ).then(
      (result) => {
        if (cancelled || activeWorkflowsKeyRef.current !== capturedKey) return;
        const activeWorkflows = result.workflows.filter(
          (workflow) => workflow.state.toLowerCase() === "active",
        );
        writeTtlCache(
          workflowsCache,
          projectAccountCacheKey(selectedProject.id, ghAccount),
          activeWorkflows,
        );
        setWorkflows(activeWorkflows);
        setResolvedAccount(result.account);
        setSelectedWorkflowId((current) =>
          resolveSelectedWorkflowId(
            selectedProject.id,
            activeWorkflows,
            userPickedWorkflowRef.current ? current : null,
          ),
        );
        setLoadingWorkflows(false);
      },
      (error: unknown) => {
        if (cancelled || activeWorkflowsKeyRef.current !== capturedKey) return;
        // Keep whatever the cache seeded — showing a stale list beside the
        // error beats blanking the sidebar on a transient gh failure. An
        // expired entry counts as absent, so this clears once the TTL lapses.
        if (!cachedWorkflowsFor(selectedProject.id, ghAccount)) setWorkflows(EMPTY_WORKFLOWS);
        setLoadError(friendlyError(error));
        setLoadingWorkflows(false);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [ghAccount, selectedProject, workflowsDataKey, workflowsRequestKey]);

  const [prevRunsKey, setPrevRunsKey] = useState<string | null>(null);
  const [prevRunsDataKey, setPrevRunsDataKey] = useState<string | null>(null);
  if (prevRunsKey !== runsRequestKey) {
    setPrevRunsKey(runsRequestKey);
    if (!selectedProject || !selectedWorkflowId) {
      setRuns(EMPTY_RUNS);
      setLoadingRuns(false);
    } else {
      // A refresh keeps the rows on screen, however old their cache entry is.
      if (prevRunsDataKey !== runsDataKey) {
        setRuns(cachedRunsFor(selectedProject.id, selectedWorkflowId, ghAccount) ?? EMPTY_RUNS);
      }
      setLoadingRuns(true);
      setLoadError(null);
    }
    setPrevRunsDataKey(runsDataKey);
  }

  useEffect(() => {
    activeRunsKeyRef.current = runsRequestKey;
    if (!selectedProject || !selectedWorkflowId) {
      return;
    }
    let cancelled = false;
    const capturedKey = runsRequestKey;
    void dedupeRequest(inFlightRuns, runsDataKey, () =>
      readBridge().ghListWorkflowRuns({
        projectLocation: selectedProject.location,
        workflowId: selectedWorkflowId,
        ...(ghAccount ? { ghAccount } : {}),
      }),
    ).then(
      (result) => {
        if (cancelled || activeRunsKeyRef.current !== capturedKey) return;
        writeTtlCache(
          runsCache,
          workflowCacheKey(selectedProject.id, selectedWorkflowId, ghAccount),
          result.runs,
        );
        setRuns(result.runs);
        const openRunId = selectedRunIdRef.current;
        if (openRunId !== null) {
          const freshRun = result.runs.find((candidate) => candidate.id === openRunId);
          const cachedDetail = cachedRunDetailsFor(selectedProject.id, openRunId, ghAccount);
          if (
            freshRun &&
            cachedDetail &&
            !cachedDetailMatchesListRun(cachedDetail, freshRun) &&
            !inFlightRunDetails.has(runDetailsDataKey)
          ) {
            runDetailsCache.delete(runDetailsCacheKey(selectedProject.id, openRunId, ghAccount));
            setRunRefreshVersion((current) => current + 1);
          }
        }
        if (
          dispatchRequestedAt !== null &&
          result.runs.some(
            (run) =>
              run.event === "workflow_dispatch" &&
              new Date(run.createdAt).getTime() >= dispatchRequestedAt - POLL_INTERVAL_MS,
          )
        ) {
          setDispatchRequestedAt(null);
        }
        setLoadingRuns(false);
      },
      (error: unknown) => {
        if (cancelled || activeRunsKeyRef.current !== capturedKey) return;
        setLoadError(friendlyError(error));
        setLoadingRuns(false);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [
    dispatchRequestedAt,
    ghAccount,
    runDetailsDataKey,
    runsDataKey,
    runsRequestKey,
    selectedProject,
    selectedWorkflowId,
  ]);

  const [prevDefinitionKey, setPrevDefinitionKey] = useState<string | null>(null);
  if (prevDefinitionKey !== definitionRequestKey) {
    setPrevDefinitionKey(definitionRequestKey);
    setDefinitionError(null);
    if (!selectedProject || !selectedWorkflowId) {
      setDefinition(null);
      setLoadingDefinition(false);
    } else {
      setDefinition(
        cachedDefinitionFor(selectedProject.id, selectedWorkflowId, ghAccount, definitionRef) ??
          null,
      );
      setLoadingDefinition(true);
    }
  }

  useEffect(() => {
    activeDefinitionKeyRef.current = definitionRequestKey;
    if (!selectedProject || !selectedWorkflowId) {
      return;
    }
    let cancelled = false;
    const capturedKey = definitionRequestKey;
    const cachedDefinition = cachedDefinitionFor(
      selectedProject.id,
      selectedWorkflowId,
      ghAccount,
      definitionRef,
    );
    void dedupeRequest(inFlightDefinitions, definitionDataKey, () =>
      readBridge().ghGetWorkflowDefinition({
        projectLocation: selectedProject.location,
        workflowId: selectedWorkflowId,
        ...(definitionRef ? { ref: definitionRef } : {}),
        ...(ghAccount ? { ghAccount } : {}),
      }),
    ).then(
      (result) => {
        if (cancelled || activeDefinitionKeyRef.current !== capturedKey) return;
        writeTtlCache(
          definitionCache,
          definitionCacheKey(selectedProject.id, selectedWorkflowId, ghAccount, definitionRef),
          result.definition,
        );
        setDefinition(result.definition);
        setLoadingDefinition(false);
      },
      (error: unknown) => {
        if (cancelled || activeDefinitionKeyRef.current !== capturedKey) return;
        if (!cachedDefinition) {
          setDefinition(null);
          setDefinitionError(friendlyError(error));
        }
        setLoadError(friendlyError(error));
        setLoadingDefinition(false);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [
    definitionDataKey,
    definitionRef,
    definitionRequestKey,
    ghAccount,
    selectedProject,
    selectedWorkflowId,
  ]);

  const [prevRunDetailsKey, setPrevRunDetailsKey] = useState<string | null>(null);
  const [prevRunDetailsDataKey, setPrevRunDetailsDataKey] = useState<string | null>(null);
  const matchingListRun =
    selectedRunId !== null ? runs.find((run) => run.id === selectedRunId) : undefined;
  const matchingListRunRef = useRef<GitHubActionsRun | undefined>(matchingListRun);
  useEffect(() => {
    matchingListRunRef.current = matchingListRun;
  }, [matchingListRun]);

  if (prevRunDetailsKey !== runDetailsKey) {
    setPrevRunDetailsKey(runDetailsKey);
    if (!selectedProject || !selectedRunId) {
      setSelectedRunDetails(null);
      setLoadingRun(false);
    } else {
      const cachedDetail = cachedRunDetailsFor(selectedProject.id, selectedRunId, ghAccount);
      const switchingRun = prevRunDetailsDataKey !== runDetailsDataKey;
      if (switchingRun) {
        setSelectedRunDetails(cachedDetail ?? null);
        if (cachedDetail?.workflowId) setSelectedWorkflowId(cachedDetail.workflowId);
      }
      // Completed runs with cached jobs matching the list summary do not need a
      // redundant fetch when revisiting them; explicit refreshes clear the cache first.
      const reuseCompletedCache =
        cachedDetail !== undefined &&
        !workflowRunIsActive(cachedDetail) &&
        cachedDetailMatchesListRun(cachedDetail, matchingListRun);
      setLoadingRun(!reuseCompletedCache);
    }
    setPrevRunDetailsDataKey(runDetailsDataKey);
  }

  useEffect(() => {
    activeRunDetailsKeyRef.current = runDetailsKey;
    if (!selectedProject || !selectedRunId) {
      return;
    }
    const cachedDetail = cachedRunDetailsFor(selectedProject.id, selectedRunId, ghAccount);
    if (
      cachedDetail &&
      !workflowRunIsActive(cachedDetail) &&
      cachedDetailMatchesListRun(cachedDetail, matchingListRunRef.current)
    ) {
      return;
    }
    let cancelled = false;
    const capturedKey = runDetailsKey;
    void dedupeRequest(inFlightRunDetails, runDetailsDataKey, () =>
      readBridge().ghGetWorkflowRun({
        projectLocation: selectedProject.location,
        runId: selectedRunId,
        ...(ghAccount ? { ghAccount } : {}),
      }),
    ).then(
      (result) => {
        if (cancelled || activeRunDetailsKeyRef.current !== capturedKey) return;
        writeBoundedRunDetailCache(
          runDetailsCacheKey(selectedProject.id, selectedRunId, ghAccount),
          result.run,
        );
        setSelectedRunDetails(result.run);
        if (result.run.workflowId) setSelectedWorkflowId(result.run.workflowId);
        setLoadingRun(false);
      },
      (error: unknown) => {
        if (cancelled || activeRunDetailsKeyRef.current !== capturedKey) return;
        if (!cachedDetail) setSelectedRunDetails(null);
        setLoadError(friendlyError(error));
        setLoadingRun(false);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [ghAccount, runDetailsDataKey, runDetailsKey, selectedProject, selectedRunId]);

  const hasActiveRuns = runs.some(workflowRunIsActive);
  useEffect(() => {
    if (!selectedProject || (!hasActiveRuns && dispatchRequestedAt === null)) return;
    const pollTick = () => {
      if (typeof document !== "undefined" && document.hidden) return;
      if (
        dispatchRequestedAt !== null &&
        Date.now() - dispatchRequestedAt >= DISPATCH_DISCOVERY_TIMEOUT_MS
      ) {
        setDispatchRequestedAt(null);
      }
      // Do not bump refresh versions while a prior poll for the same resource is
      // still in flight; otherwise slow (>5s) calls discard responses and overlap.
      if (!inFlightRuns.has(runsDataKey)) {
        setRunsRefreshVersion((current) => current + 1);
      }
      if (selectedRunId && !inFlightRunDetails.has(runDetailsDataKey)) {
        setRunRefreshVersion((current) => current + 1);
      }
    };
    const interval = window.setInterval(pollTick, POLL_INTERVAL_MS);
    const onVisibilityChange = () => {
      if (typeof document !== "undefined" && !document.hidden) pollTick();
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    return () => {
      window.clearInterval(interval);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
    };
  }, [
    dispatchRequestedAt,
    hasActiveRuns,
    runDetailsDataKey,
    runsDataKey,
    selectedProject,
    selectedRunId,
  ]);

  const selectedWorkflow = workflows.find((workflow) => workflow.id === selectedWorkflowId);
  const selectedRun =
    selectedRunDetails?.id === selectedRunId
      ? selectedRunDetails
      : (runs.find((run) => run.id === selectedRunId) ?? null);

  function invalidateRunDetailCache(runId: number) {
    if (!selectedProjectId) return;
    runDetailsCache.delete(runDetailsCacheKey(selectedProjectId, runId, ghAccount));
    inFlightRunDetails.delete(`${selectedProjectId}\0${runId}\0${ghAccountKey}`);
  }

  function selectWorkflow(workflowId: number) {
    userPickedWorkflowRef.current = true;
    setUserPickedWorkflow(true);
    if (workflowId === selectedWorkflowId) {
      setSelectedRunId(null);
      setSelectedRunDetails(null);
      return;
    }
    const cachedRuns = selectedProjectId
      ? cachedRunsFor(selectedProjectId, workflowId, ghAccount)
      : undefined;
    const cachedDefinition = selectedProjectId
      ? cachedDefinitionFor(selectedProjectId, workflowId, ghAccount)
      : undefined;
    setSelectedWorkflowId(workflowId);
    setSelectedRunId(null);
    setSelectedRunDetails(null);
    setRuns(cachedRuns ?? EMPTY_RUNS);
    setDefinition(cachedDefinition ?? null);
    setDefinitionRef(undefined);
    setLoadingRuns(true);
    setLoadingDefinition(true);
  }

  function selectDefinitionRef(ref: string) {
    if (
      !selectedProjectId ||
      !selectedWorkflowId ||
      ref === definitionRef ||
      (definition?.workflowId === selectedWorkflowId && ref === definition.ref)
    ) {
      return;
    }
    setDefinitionRef(ref);
    setDefinition(
      cachedDefinitionFor(selectedProjectId, selectedWorkflowId, ghAccount, ref) ?? null,
    );
    setLoadingDefinition(true);
  }

  /** Back to the default branch after another one turned out not to run the workflow. */
  function resetDefinitionRef() {
    if (!selectedProjectId || !selectedWorkflowId || definitionRef === undefined) return;
    setDefinitionRef(undefined);
    setDefinition(cachedDefinitionFor(selectedProjectId, selectedWorkflowId, ghAccount) ?? null);
    setLoadingDefinition(true);
    setLoadError(null);
  }

  function refresh() {
    inFlightWorkflows.delete(workflowsDataKey);
    inFlightRuns.delete(runsDataKey);
    inFlightDefinitions.delete(definitionDataKey);
    if (selectedRunId) invalidateRunDetailCache(selectedRunId);
    setWorkflowRefreshVersion((current) => current + 1);
    setRunsRefreshVersion((current) => current + 1);
    if (selectedRunId) setRunRefreshVersion((current) => current + 1);
  }

  function refreshRuns() {
    inFlightRuns.delete(runsDataKey);
    setRunsRefreshVersion((current) => current + 1);
  }

  function refreshRun() {
    if (selectedRunId) invalidateRunDetailCache(selectedRunId);
    setRunRefreshVersion((current) => current + 1);
  }

  async function dispatchWorkflow(ref: string, inputs: Record<string, string>) {
    if (!selectedProject || !selectedWorkflow || dispatching) return false;
    setDispatching(true);
    try {
      await readBridge().ghDispatchWorkflow({
        projectLocation: selectedProject.location,
        workflowId: selectedWorkflow.id,
        ref,
        inputs,
        ...(ghAccount ? { ghAccount } : {}),
      });
      setDispatchRequestedAt(Date.now());
      inFlightRuns.delete(runsDataKey);
      setRunsRefreshVersion((current) => current + 1);
      toast.success(t`Workflow dispatch requested.`);
      return true;
    } catch (error) {
      toast.danger(friendlyError(error));
      return false;
    } finally {
      setDispatching(false);
    }
  }

  async function rerunWorkflow(run: GitHubActionsRun, failedOnly: boolean) {
    if (!selectedProject || pendingRunId !== null) return;
    setPendingRunId(run.id);
    try {
      await readBridge().ghRerunWorkflowRun({
        projectLocation: selectedProject.location,
        runId: run.id,
        failedOnly,
        ...(ghAccount ? { ghAccount } : {}),
      });
      invalidateRunDetailCache(run.id);
      inFlightRuns.delete(runsDataKey);
      setRunsRefreshVersion((current) => current + 1);
      setRunRefreshVersion((current) => current + 1);
      toast.success(
        failedOnly ? t`Failed jobs queued to run again.` : t`Workflow queued to run again.`,
      );
    } catch (error) {
      toast.danger(friendlyError(error));
    } finally {
      setPendingRunId(null);
    }
  }

  async function cancelWorkflow(run: GitHubActionsRun) {
    if (!selectedProject || pendingRunId !== null) return;
    setPendingRunId(run.id);
    try {
      await readBridge().ghCancelWorkflowRun({
        projectLocation: selectedProject.location,
        runId: run.id,
        ...(ghAccount ? { ghAccount } : {}),
      });
      invalidateRunDetailCache(run.id);
      inFlightRuns.delete(runsDataKey);
      setRunsRefreshVersion((current) => current + 1);
      setRunRefreshVersion((current) => current + 1);
      toast.success(t`Workflow cancellation requested.`);
    } catch (error) {
      toast.danger(friendlyError(error));
    } finally {
      setPendingRunId(null);
    }
  }

  async function confirmDeleteRun() {
    if (!selectedProject || !deleteRun || pendingRunId !== null) return;
    const runId = deleteRun.id;
    setPendingRunId(runId);
    try {
      await readBridge().ghDeleteWorkflowRun({
        projectLocation: selectedProject.location,
        runId,
        ...(ghAccount ? { ghAccount } : {}),
      });
      invalidateRunDetailCache(runId);
      setRuns((current) => current.filter((run) => run.id !== runId));
      // By the workflow the run was deleted from: another may be on screen by now.
      const cachedRuns = selectedWorkflowId
        ? cachedRunsFor(selectedProject.id, selectedWorkflowId, ghAccount)
        : undefined;
      if (selectedWorkflowId && cachedRuns) {
        writeTtlCache(
          runsCache,
          workflowCacheKey(selectedProject.id, selectedWorkflowId, ghAccount),
          cachedRuns.filter((run) => run.id !== runId),
        );
      }
      if (selectedRunId === runId) {
        setSelectedRunId(null);
        setSelectedRunDetails(null);
      }
      setDeleteRun(null);
      toast.success(t`Workflow run deleted.`);
    } catch (error) {
      toast.danger(friendlyError(error));
    } finally {
      setPendingRunId(null);
    }
  }

  return {
    accounts,
    activeProjects,
    definition,
    definitionError,
    deleteRun,
    dispatching,
    loadError,
    loadingDefinition,
    loadingRun,
    loadingRuns,
    loadingWorkflows,
    openGitHubActions,
    pendingRunId,
    resolvedAccount,
    runs,
    selectedAccount: ghAccount,
    selectedProject,
    selectedRun,
    selectedRunId,
    selectedWorkflow,
    selectedWorkflowId,
    workflows,
    cancelWorkflow,
    confirmDeleteRun,
    dispatchWorkflow,
    refresh,
    refreshRun,
    refreshRuns,
    rerunWorkflow,
    selectDefinitionRef,
    resetDefinitionRef,
    selectRun: setSelectedRunId,
    selectWorkflow,
    setDeleteRun,
  };
}
