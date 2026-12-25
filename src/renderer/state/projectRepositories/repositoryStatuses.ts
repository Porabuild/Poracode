import { mapWithConcurrency } from "@/shared/concurrency";
import type { Project } from "@/shared/contracts";
import { readBridge } from "@/renderer/bridge";
import { useGitStore } from "@/renderer/state/gitStore";
import { useProjectRepositoriesStore } from "./projectRepositoriesStore";
import { isRepositoryFolder, owningProject, repositoryScopeOf } from "./repositoryScope";

const MAX_CONCURRENT_STATUS_READS = 4;
const EVENT_DELAY_MS = 500;
/** Added folders are outside the project's file watcher, and browsers get no events. */
const SWEEP_INTERVAL_MS = 15_000;

interface StatusConsumer {
  readonly projects: readonly Project[];
  readonly isPassive: boolean;
}

interface StatusWatch {
  /** Every surface showing this project, with the repositories it needs. */
  readonly consumers: Map<symbol, StatusConsumer>;
  readonly stop: () => void;
  timer?: ReturnType<typeof setTimeout>;
  running?: Promise<void>;
  again: boolean;
}

const watches = new Map<string, StatusWatch>();

/** Reads one repository's status into the Git store. A failure is kept as an error. */
export async function readRepositoryStatus(project: Project): Promise<void> {
  const { setStatusError } = useProjectRepositoriesStore.getState();
  try {
    const status = await readBridge().getGitStatus({ projectLocation: project.location });
    if (!status.isRepo) throw new Error(`${project.name}: not a Git repository`);
    useGitStore.getState().setStatus(project.id, status);
    setStatusError(project.id, undefined);
  } catch (error) {
    setStatusError(project.id, error);
  }
}

/** Status, branches and review availability of the repository the Git panel acts on. */
export async function readRepositoryDetails(
  project: Project,
  options: { fetchRemote?: boolean } = {},
): Promise<void> {
  const { setStatusError } = useProjectRepositoriesStore.getState();
  if (options.fetchRemote) {
    await readBridge()
      .gitFetch({ projectLocation: project.location, remote: "origin", prune: true })
      .catch(() => undefined);
  }
  try {
    const snapshot = await readBridge().gitProjectSnapshot({
      projectLocation: project.location,
      includeGhCheck: !useGitStore.getState().ghAvailable[project.id],
    });
    const store = useGitStore.getState();
    if (snapshot.branches) store.setBranches(project.id, snapshot.branches);
    if (snapshot.worktrees) store.setWorktrees(project.id, snapshot.worktrees);
    if (snapshot.ghAvailable) store.setGhAvailable(project.id, true);
    if (!snapshot.status?.isRepo) throw new Error(`${project.name}: not a Git repository`);
    store.setStatus(project.id, snapshot.status);
    setStatusError(project.id, undefined);
  } catch (error) {
    setStatusError(project.id, error);
  }
}

function refresh(watch: StatusWatch, exceptId?: string): Promise<void> {
  if (watch.running) {
    watch.again = true;
    return watch.running;
  }
  const targets = new Map(
    [...watch.consumers.values()]
      .flatMap((consumer) => consumer.projects)
      .map((project) => [project.id, project]),
  );
  if (exceptId !== undefined) targets.delete(exceptId);
  watch.running = mapWithConcurrency(
    [...targets.values()],
    MAX_CONCURRENT_STATUS_READS,
    readRepositoryStatus,
  ).then(() => {
    delete watch.running;
    if (!watch.again) return;
    watch.again = false;
    if (watch.consumers.size > 0) schedule(watch);
  });
  return watch.running;
}

function schedule(watch: StatusWatch): void {
  if (watch.timer !== undefined) return;
  watch.timer = setTimeout(() => {
    delete watch.timer;
    if (!document.hidden) void refresh(watch);
  }, EVENT_DELAY_MS);
}

function watchKey(projectId: string, worktreePath: string | undefined): string {
  return worktreePath ? `${projectId}#tree:${worktreePath}` : projectId;
}

function startWatch(projectId: string, worktreePath: string | undefined): StatusWatch {
  const hasLiveConsumer = () => [...watch.consumers.values()].some((entry) => !entry.isPassive);
  const onFocus = () => {
    if (hasLiveConsumer()) schedule(watch);
  };
  window.addEventListener("focus", onFocus);
  // The host names a linked, WSL or outside checkout by the repository's own folder.
  const isWatchedFolder = (path: string) =>
    [...watch.consumers.values()].some((consumer) =>
      consumer.projects.some((project) => isRepositoryFolder(project, path)),
    );
  const stopEvents = readBridge().onSupervisorEvent?.((event) => {
    if (event.type !== "git-changed" && event.type !== "project-tree-changed") return;
    if (event.projectId !== projectId) return;
    const path = event.worktreePath || undefined;
    if (path === worktreePath || (path && isWatchedFolder(path))) schedule(watch);
  });
  const sweep = setInterval(() => {
    if (!document.hidden && hasLiveConsumer()) void refresh(watch);
  }, SWEEP_INTERVAL_MS);
  const watch: StatusWatch = {
    consumers: new Map(),
    again: false,
    stop: () => {
      window.removeEventListener("focus", onFocus);
      stopEvents?.();
      clearInterval(sweep);
      clearTimeout(watch.timer);
    },
  };
  return watch;
}

/**
 * Keeps the status of these repositories current while a surface shows them.
 * Surfaces of one checkout share a single reader. `projects` come from
 * `repositoryProject` or `repositoryCheckoutProject`, all of one checkout.
 *
 * A passive surface, such as a sidebar row, reads what is still unknown and
 * then follows change events only, so a long list does not poll Git.
 */
export function watchRepositoryStatuses(
  projects: readonly Project[],
  options: { isPassive?: boolean } = {},
): () => void {
  const first = projects[0];
  if (!first) return () => undefined;
  const projectId = owningProject(first).id;
  const worktreePath = repositoryScopeOf(first)?.checkout?.worktreePath;
  const key = watchKey(projectId, worktreePath);
  const watch = watches.get(key) ?? startWatch(projectId, worktreePath);
  watches.set(key, watch);
  const consumer = Symbol();
  const isPassive = options.isPassive ?? false;
  watch.consumers.set(consumer, { projects, isPassive });
  const { statuses } = useGitStore.getState();
  if (!isPassive || projects.some((project) => !statuses[project.id])) void refresh(watch);
  return () => {
    watch.consumers.delete(consumer);
    if (watch.consumers.size > 0) return;
    watch.stop();
    watches.delete(key);
  };
}

/** Reads the watched repositories again now, without `exceptId` if its caller reads that one. */
export function refreshRepositoryStatuses(
  projectId: string,
  worktreePath?: string,
  exceptId?: string,
): Promise<void> {
  const watch = watches.get(watchKey(projectId, worktreePath));
  return watch ? refresh(watch, exceptId) : Promise.resolve();
}
