import { create } from "zustand";
import type {
  Project,
  ProjectRepositories,
  ProjectRepository,
  ProjectRepositoryPatch,
} from "@/shared/contracts";
import { isHomeProject } from "@/shared/homeScope";
import { RemoteClientError } from "@/shared/remote/clientErrors";
import { readBridge } from "@/renderer/bridge";
import { subscribeManagedLoopbackMembershipEvents } from "@/renderer/hostTransport/loopbackHttpWsTransport";
import { useAppStore } from "@/renderer/state/appStore";
import { isRemoteProjectUnreachable } from "@/renderer/state/remoteServers/reachability";
import {
  __reloadKnownRepositoriesForTest,
  rememberRepositories,
  wasSeenWithRepositories,
} from "./knownRepositoryProjects";
import { subscribePairedProjectsChanged } from "./projectsChanged";
import { withRemoteServer } from "./repositoryWorktreeBridge";

interface ProjectRepositoriesEntry {
  /** The last answer. A later failure keeps it and sets `error`. */
  readonly data?: ProjectRepositories;
  readonly error?: unknown;
  readonly loading: boolean;
  /** The host is older than this feature, so repositories cannot be added either. */
  readonly isUnsupported?: boolean;
}

interface ProjectRepositoriesState {
  /** Keyed by the client's project id, which is already distinct per host. */
  entries: Record<string, ProjectRepositoriesEntry>;
  /** The repository chosen in the Git panel. Absent means all of them. */
  filters: Record<string, string>;
  /** Set while `filters` holds a repository that was only picked to commit it. */
  pickedToCommit: Record<string, string>;
  /** The repository of the last commit, as the project id its Git state is kept under. */
  lastCommitted: Record<string, string>;
  /** Status reads that failed, by `repositoryStatusKey`. */
  statusErrors: Record<string, unknown>;
  setFilter: (projectId: string, repositoryId: string | null) => void;
  /** Shows one repository until it is committed, then all of them again. */
  pickToCommit: (projectId: string, repositoryId: string) => void;
  finishCommit: (projectId: string, repositoryId: string, scopedProjectId: string) => void;
  setStatusError: (statusKey: string, error: unknown) => void;
}

export const useProjectRepositoriesStore = create<ProjectRepositoriesState>((set, get) => ({
  entries: {},
  filters: {},
  pickedToCommit: {},
  lastCommitted: {},
  statusErrors: {},
  setFilter: (projectId, repositoryId) =>
    set((state) => {
      const { [projectId]: _previous, ...rest } = state.filters;
      const { [projectId]: _picked, ...pickedToCommit } = state.pickedToCommit;
      return {
        filters: repositoryId === null ? rest : { ...rest, [projectId]: repositoryId },
        pickedToCommit,
      };
    }),
  pickToCommit: (projectId, repositoryId) =>
    set((state) => ({
      filters: { ...state.filters, [projectId]: repositoryId },
      pickedToCommit: { ...state.pickedToCommit, [projectId]: repositoryId },
    })),
  finishCommit: (projectId, repositoryId, scopedProjectId) => {
    set((state) => ({ lastCommitted: { ...state.lastCommitted, [projectId]: scopedProjectId } }));
    if (get().pickedToCommit[projectId] === repositoryId) get().setFilter(projectId, null);
  },
  setStatusError: (statusKey, error) =>
    set((state) => {
      if (state.statusErrors[statusKey] === error) return state;
      const { [statusKey]: _previous, ...rest } = state.statusErrors;
      return { statusErrors: error === undefined ? rest : { ...rest, [statusKey]: error } };
    }),
}));

const FOCUS_REFRESH_INTERVAL_MS = 5_000;
/** How long an older host is not asked again. It may be updated while we run. */
const UNSUPPORTED_RECHECK_MS = 10 * 60_000;

/** Raised by every answer that is newer than the lists still being read. */
const revisions = new Map<string, number>();
const pending = new Map<string, Promise<void>>();
/** A change notice arrived while a list was being read. */
const rereads = new Set<string>();
const watched = new Map<string, number>();
/** When a host last turned out to be too old, by project. */
const unsupportedSince = new Map<string, number>();
let stopListening: (() => void) | undefined;
let lastFocusRefresh = 0;

function setEntry(projectId: string, entry: ProjectRepositoriesEntry): void {
  useProjectRepositoriesStore.setState((state) => ({
    entries: { ...state.entries, [projectId]: entry },
  }));
}

function readProject(projectId: string): Project | undefined {
  return useAppStore.getState().projects.find((project) => project.id === projectId);
}

/** Whether this project has several repositories, or had when it was last searched. */
export function hasKnownRepositories(projectId: string): boolean {
  const data = useProjectRepositoriesStore.getState().entries[projectId]?.data;
  return data ? data.layout !== "single" : wasSeenWithRepositories(projectId);
}

/** The project folder is no repository itself, so Git has nothing to say about it. */
export function hasNoRepositoryAtRoot(projectId: string): boolean {
  const { entries } = useProjectRepositoriesStore.getState();
  const layout = entries[projectId]?.data?.layout;
  return layout === "folder" || layout === "separate";
}

function accept(
  project: Project,
  data: ProjectRepositories,
  options: { isUnsupported?: boolean } = {},
): void {
  revisions.set(project.id, (revisions.get(project.id) ?? 0) + 1);
  if (options.isUnsupported) unsupportedSince.set(project.id, Date.now());
  else unsupportedSince.delete(project.id);
  rememberRepositories(project.id, data.layout !== "single");
  // Without its connection the ordinary Git calls would run on this machine.
  const repositories = data.repositories.map((repository): ProjectRepository => ({
    ...repository,
    location: withRemoteServer(project, repository.location),
  }));
  setEntry(project.id, {
    data: { ...data, projectId: project.id, repositories },
    loading: false,
    ...(options.isUnsupported ? { isUnsupported: true } : {}),
  });
}

const UNKNOWN_PROCEDURE_CODES: ReadonlySet<string> = new Set([
  "git_procedure_not_allowed",
  "not_found",
  "procedure_not_found",
  // A 404 without a body that says more.
  "request_failed",
]);

/** A host older than this feature. Its projects have one repository. */
export function isUnsupportedByHost(error: unknown): boolean {
  if (!(error instanceof RemoteClientError)) return false;
  if (error.status === 403) return error.code === "git_procedure_not_allowed";
  return error.status === 404 && UNKNOWN_PROCEDURE_CODES.has(error.code);
}

export function loadProjectRepositories(
  projectId: string,
  options: { refresh?: boolean } = {},
): Promise<void> {
  const running = pending.get(projectId);
  if (running) {
    if (options.refresh) return running.then(() => loadProjectRepositories(projectId, options));
    return running;
  }
  const project = readProject(projectId);
  if (!project || isHomeProject(project) || isRemoteProjectUnreachable(project)) {
    return Promise.resolve();
  }
  const since = unsupportedSince.get(projectId);
  if (!options.refresh && since !== undefined && Date.now() - since < UNSUPPORTED_RECHECK_MS) {
    return Promise.resolve();
  }
  const revision = revisions.get(projectId) ?? 0;
  const { error: _error, ...previous } = useProjectRepositoriesStore.getState().entries[
    projectId
  ] ?? { loading: true };
  setEntry(projectId, { ...previous, loading: true });
  const run = (async () => {
    try {
      const data = await readBridge().listProjectRepositories({
        projectId,
        ...(options.refresh ? { refresh: true } : {}),
      });
      if ((revisions.get(projectId) ?? 0) === revision) accept(project, data);
    } catch (error) {
      if ((revisions.get(projectId) ?? 0) !== revision) return;
      if (isUnsupportedByHost(error))
        accept(project, { projectId, layout: "single", repositories: [] }, { isUnsupported: true });
      else setEntry(projectId, { ...previous, error, loading: false });
    } finally {
      pending.delete(projectId);
      if (rereads.delete(projectId)) void loadProjectRepositories(projectId);
    }
  })();
  pending.set(projectId, run);
  return run;
}

function reload(projectId: string): void {
  if (pending.has(projectId)) rereads.add(projectId);
  else void loadProjectRepositories(projectId);
}

function reloadWatched(belongs: (project: Project) => boolean): void {
  for (const projectId of watched.keys()) {
    const project = readProject(projectId);
    if (project && belongs(project)) reload(projectId);
  }
}

function listen(): () => void {
  const onFocus = () => {
    const now = Date.now();
    if (now - lastFocusRefresh < FOCUS_REFRESH_INTERVAL_MS) return;
    lastFocusRefresh = now;
    reloadWatched(() => true);
  };
  window.addEventListener("focus", onFocus);
  const stopManaged = subscribeManagedLoopbackMembershipEvents((type) => {
    if (type === "remote-projects-changed" || type === "resync-required") {
      reloadWatched((project) => !project.remoteServerId);
    }
  });
  const stopPaired = subscribePairedProjectsChanged((connectionKey) => {
    reloadWatched((project) => project.remoteServerId === connectionKey);
  });
  return () => {
    window.removeEventListener("focus", onFocus);
    stopManaged();
    stopPaired();
  };
}

/** Loads a project's repositories and keeps them current until the result is called. */
export function watchProjectRepositories(projectId: string): () => void {
  const count = watched.get(projectId) ?? 0;
  watched.set(projectId, count + 1);
  stopListening ??= listen();
  if (count === 0) void loadProjectRepositories(projectId);
  return () => {
    const left = (watched.get(projectId) ?? 1) - 1;
    if (left > 0) {
      watched.set(projectId, left);
      return;
    }
    watched.delete(projectId);
    if (watched.size > 0) return;
    stopListening?.();
    stopListening = undefined;
  };
}

async function change(
  projectId: string,
  run: () => Promise<ProjectRepositories>,
): Promise<ProjectRepositories> {
  const data = await run();
  const project = readProject(projectId);
  if (project) accept(project, data);
  return data;
}

export function updateRepository(
  projectId: string,
  repositoryId: string,
  patch: ProjectRepositoryPatch,
): Promise<ProjectRepositories> {
  return change(projectId, () =>
    readBridge().updateProjectRepository({ projectId, repositoryId, patch }),
  );
}

export function addRepository(projectId: string, path: string): Promise<ProjectRepositories> {
  return change(projectId, () => readBridge().addProjectRepository({ projectId, path }));
}

export function removeRepository(
  projectId: string,
  repositoryId: string,
): Promise<ProjectRepositories> {
  return change(projectId, () => readBridge().removeProjectRepository({ projectId, repositoryId }));
}

export function __resetProjectRepositoriesForTest(): void {
  stopListening?.();
  stopListening = undefined;
  lastFocusRefresh = 0;
  for (const map of [revisions, pending, watched, unsupportedSince]) map.clear();
  rereads.clear();
  __reloadKnownRepositoriesForTest({ clear: true });
  useProjectRepositoriesStore.setState({
    entries: {},
    filters: {},
    pickedToCommit: {},
    lastCommitted: {},
    statusErrors: {},
  });
}
