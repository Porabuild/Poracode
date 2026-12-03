import { toast } from "@heroui/react";
import { msg } from "@lingui/core/macro";
import type {
  GitHubAccountRef,
  McpServer,
  Project,
  ProjectLocation,
  ProjectScripts,
  ProjectSearchSettings,
  ProjectWorktreeLocation,
} from "@/shared/contracts";
import { areToolOverridesEqual, nonEmptyPluginOverrides } from "@/shared/contracts";
import { friendlyError, msg as resolveMessage } from "@/shared/messages";
import type { RemoteProjectCommand } from "@/shared/remote";
import { RemoteClientError } from "@/shared/remote/clientErrors";
import type { RemoteMcpSettingsScope } from "@/shared/remote/contract/routeSchemas";
import { readBridge } from "@/renderer/bridge";
import { i18n } from "@/renderer/i18n/i18n";
import { useAppStore } from "@/renderer/state/appStore";
import { runRendererAction } from "@/renderer/state/rendererActionStore";
import { presentProjectRemoval } from "@/renderer/state/projectRemovalPresentation";
import { useDevTerminalStore } from "@/renderer/state/devTerminalStore";
import { useFileEditorStore } from "@/renderer/state/fileEditorStore";
import { useGitStore } from "@/renderer/state/gitStore";
import { usePanelStore } from "@/renderer/state/panelStore";
import { useExperimentStore } from "@/renderer/state/experimentStore";
import { closeThreads } from "@/renderer/utils/shellUtils";
import { entityHost, hostHandle, intentHost, isSameHost } from "@/renderer/state/entityHost";
import { loadAuthoritativeProjectMcpServers } from "@/renderer/state/projectSettings/projectSettingsLoader";
import { isRemoteProjectUnreachable } from "@/renderer/state/remoteServers/reachability";
import {
  catalogEditPatch,
  applyCatalogPatchFields,
  dispatchOptimisticCatalogEdit,
} from "@/renderer/state/pendingCatalogEdits";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";

// The home dir doesn't change at runtime, so cache the single IPC roundtrip
// and reuse it across callers (MainView mount effect + WelcomeOverlay
// "Ask Question" path).
let homeScopeLocationPromise: Promise<ProjectLocation> | null = null;

type RemoteProjectPatch = Extract<RemoteProjectCommand, { kind: "update" }>["patch"];

const ghAccountMutationQueues = new Map<string, Promise<boolean>>();

/**
 * Routes one project content intent to the host that owns the project, as an
 * explicit host command. A host-forwarded mirror command never echoes (it
 * belongs to the local path).
 */
function dispatchHostProjectMutation(
  project: Project,
  patch: RemoteProjectPatch,
  apply: () => void,
  onConfirmed?: () => void,
): boolean {
  const host = intentHost(project);
  if (!host) return false;
  const previousView = useAppStore.getState().view;
  apply();
  const paintedView = useAppStore.getState().view;
  const painted = useAppStore.getState().projects.find((row) => row.id === project.id) ?? project;
  const localPatch = catalogEditPatch(project, painted);
  void dispatchOptimisticCatalogEdit({
    kind: "project",
    row: project,
    patch: localPatch,
    ...(Object.keys(patch).length === 1 && "scripts" in patch ? { coalesceKey: "scripts" } : {}),
    apply: () => {},
    write: () => host.runProjectCommand({ kind: "update", projectId: host.hostId, patch }),
    restore: (base) =>
      useAppStore.setState((state) => ({
        ...(state.view === paintedView ? { view: previousView } : {}),
        projects: state.projects.map((row) =>
          row.id === project.id ? applyCatalogPatchFields(row, base, localPatch) : row,
        ),
      })),
  })
    .then(() => onConfirmed?.())
    .catch((error) => toast.danger(friendlyError(error)));
  return true;
}

export function renameProject(projectId: string, name: string): void {
  const store = useAppStore.getState();
  const project = store.projects.find((candidate) => candidate.id === projectId);
  if (!project) return;
  const apply = () => useAppStore.getState().renameProject(projectId, name);
  // The host owns the name, so every client sees the rename. A display alias
  // an older client kept for this project would hide it; drop that alias.
  const host = intentHost(project);
  const clearAlias = () => {
    if (host?.connectionKey)
      useRemoteServersStore.getState().clearProjectNameOverride(host.connectionKey, host.hostId);
  };
  if (dispatchHostProjectMutation(project, { name }, apply, clearAlias)) return;
  apply();
}

export function updateProjectIcon(projectId: string, icon: string | undefined): void {
  const store = useAppStore.getState();
  const project = store.projects.find((candidate) => candidate.id === projectId);
  if (!project) return;
  const apply = () => useAppStore.getState().updateProjectIcon(projectId, icon);
  if (dispatchHostProjectMutation(project, { icon: icon ?? null }, apply)) return;
  apply();
}

export function updateProjectScripts(projectId: string, scripts: ProjectScripts): void {
  const store = useAppStore.getState();
  const project = store.projects.find((candidate) => candidate.id === projectId);
  if (!project) return;
  const apply = () => useAppStore.getState().updateProjectScripts(projectId, scripts);
  if (dispatchHostProjectMutation(project, { scripts }, apply)) return;
  apply();
}

export function updateProjectSearchSettings(
  projectId: string,
  searchSettings: ProjectSearchSettings | undefined,
): void {
  const store = useAppStore.getState();
  const project = store.projects.find((candidate) => candidate.id === projectId);
  if (!project) return;
  const apply = () => useAppStore.getState().updateProjectSearchSettings(projectId, searchSettings);
  if (dispatchHostProjectMutation(project, { searchSettings: searchSettings ?? null }, apply))
    return;
  apply();
}

export function updateProjectWorktreeLocation(
  projectId: string,
  worktreeLocation: ProjectWorktreeLocation | undefined,
): void {
  const store = useAppStore.getState();
  const project = store.projects.find((candidate) => candidate.id === projectId);
  if (!project) return;
  const apply = () =>
    useAppStore.getState().updateProjectWorktreeLocation(projectId, worktreeLocation);
  if (dispatchHostProjectMutation(project, { worktreeLocation: worktreeLocation ?? null }, apply))
    return;
  apply();
}

/** Pin or unpin a branch at the top of the project's branch pickers. */
export function toggleProjectPinnedBranch(projectId: string, branch: string): void {
  const project = useAppStore.getState().projects.find((candidate) => candidate.id === projectId);
  if (!project) return;
  const current = project.pinnedBranches ?? [];
  const pinnedBranches = current.includes(branch)
    ? current.filter((name) => name !== branch)
    : [...current, branch];
  const apply = () => useAppStore.getState().updateProjectPinnedBranches(projectId, pinnedBranches);
  if (
    dispatchHostProjectMutation(
      project,
      { pinnedBranches: pinnedBranches.length > 0 ? pinnedBranches : null },
      apply,
    )
  )
    return;
  apply();
}

/**
 * Turn one Agent Plugin on or off for a project, or with `null` let it follow
 * the global plugin state again. Threads pick the change up on their next launch.
 */
export function setProjectPluginOverride(
  projectId: string,
  pluginName: string,
  enabled: boolean | null,
): void {
  const project = useAppStore.getState().projects.find((candidate) => candidate.id === projectId);
  if (!project) return;
  const { [pluginName]: _, ...rest } = project.pluginOverrides ?? {};
  setProjectPluginOverrides(
    projectId,
    enabled === null ? rest : { ...rest, [pluginName]: enabled },
  );
}

/**
 * Replace a project's whole plugin override map in one host write. Callers
 * that reconcile every switch between linked environments must not send one
 * command per plugin name: the per-key writes race each other and each one
 * carries the full map anyway.
 */
export function setProjectPluginOverrides(
  projectId: string,
  pluginOverrides: Readonly<Record<string, boolean>>,
): void {
  const project = useAppStore.getState().projects.find((candidate) => candidate.id === projectId);
  if (!project) return;
  const next = { ...pluginOverrides };
  if (areToolOverridesEqual(next, project.pluginOverrides ?? {})) return;
  const apply = () => useAppStore.getState().updateProjectPluginOverrides(projectId, next);
  if (
    dispatchHostProjectMutation(
      project,
      { pluginOverrides: nonEmptyPluginOverrides(next) ?? null },
      apply,
    )
  )
    return;
  apply();
}

/** Set (or, with `undefined`, clear) the base ref new worktrees fork from. */
export function updateProjectWorktreeBaseBranch(
  projectId: string,
  baseBranch: string | undefined,
): void {
  const project = useAppStore.getState().projects.find((candidate) => candidate.id === projectId);
  if (!project) return;
  const apply = () => useAppStore.getState().updateProjectWorktreeBaseBranch(projectId, baseBranch);
  if (dispatchHostProjectMutation(project, { worktreeBaseBranch: baseBranch ?? null }, apply))
    return;
  apply();
}

/** Send only changed rows with the prior values observed by the editor. */
export async function saveProjectMcpServers(
  projectId: string,
  mcpServers: McpServer[],
  previous: McpServer[],
): Promise<void> {
  const changedMessage = msg`Provider settings changed. Reload before saving.`;
  const project = useAppStore.getState().projects.find((candidate) => candidate.id === projectId);
  if (!project) throw new Error(resolveMessage("remote.project.notFound"));
  const host = entityHost(project);
  if (!host) {
    if (JSON.stringify(project.mcpServers ?? []) !== JSON.stringify(previous)) {
      throw new Error(i18n._(changedMessage));
    }
    useAppStore.getState().updateProjectMcpServers(projectId, mcpServers);
    return;
  }
  const scope = { kind: "project", projectId: host.hostId } as const;
  const previousById = new Map(previous.map((server) => [server.id, server]));
  const nextIds = new Set(mcpServers.map((server) => server.id));
  const upserts = mcpServers.filter(
    (server) => JSON.stringify(server) !== JSON.stringify(previousById.get(server.id)),
  );
  const removals = previous.filter((server) => !nextIds.has(server.id));
  if (upserts.length === 0 && removals.length === 0) return;
  try {
    await host.withClient(async (client) => {
      for (const server of upserts) {
        if (!host.isCurrent()) throw new Error(i18n._(msg`Connection failed.`));
        await client.commandMcpServers({
          kind: "compare-and-set-project",
          scope,
          serverId: server.id,
          expected: previousById.get(server.id) ?? null,
          desired: server,
        });
      }
      for (const server of removals) {
        if (!host.isCurrent()) throw new Error(i18n._(msg`Connection failed.`));
        await client.commandMcpServers({
          kind: "compare-and-set-project",
          scope,
          serverId: server.id,
          expected: server,
          desired: null,
        });
      }
    });
  } catch (error) {
    if (error instanceof RemoteClientError && error.code === "mcp_project_edit_conflict") {
      throw new Error(i18n._(changedMessage), { cause: error });
    }
    throw error;
  } finally {
    if (host.isCurrent()) {
      await loadAuthoritativeProjectMcpServers(projectId).catch(() => undefined);
    }
  }
}

/** Undefined means both scopes are device-local and can use local persistence. */
export function resolveMcpServerOwnerMove(from: string | undefined, to: string | undefined) {
  const projects = useAppStore.getState().projects;
  const sourceProject = from === undefined ? undefined : projects.find((row) => row.id === from);
  const targetProject = to === undefined ? undefined : projects.find((row) => row.id === to);
  const sourceHost = from === undefined ? hostHandle(undefined) : entityHost(sourceProject);
  const targetHost = to === undefined ? hostHandle(undefined) : entityHost(targetProject);
  if (
    (from === undefined || sourceProject) &&
    (to === undefined || targetProject) &&
    !sourceHost &&
    !targetHost
  )
    return;

  return async (serverId: string): Promise<void> => {
    if (
      !sourceHost ||
      !targetHost ||
      !isSameHost(sourceHost, targetHost) ||
      !sourceHost.isCurrent() ||
      !targetHost.isCurrent()
    ) {
      throw new Error(i18n._(msg`Connection failed.`));
    }
    const scope = (id: string | undefined, hostId: string): RemoteMcpSettingsScope =>
      id === undefined ? { kind: "global" } : { kind: "project", projectId: hostId };
    await sourceHost.withClient((client) => {
      if (!sourceHost.isCurrent() || !targetHost.isCurrent()) {
        return Promise.reject(new Error(i18n._(msg`Connection failed.`)));
      }
      return client.commandMcpServers({
        kind: "move",
        source: scope(from, sourceHost.hostId),
        destination: scope(to, targetHost.hostId),
        serverId,
      });
    });
    if (!sourceHost.isCurrent()) return;
    await Promise.allSettled(
      [from, to].flatMap((id) =>
        id === undefined ? [] : [loadAuthoritativeProjectMcpServers(id)],
      ),
    );
  };
}

export function updateProjectGhAccount(
  projectId: string,
  ghAccount: GitHubAccountRef | undefined,
): Promise<boolean> {
  const store = useAppStore.getState();
  const project = store.projects.find((candidate) => candidate.id === projectId);
  if (!project) return Promise.resolve(false);
  const apply = () => useAppStore.getState().updateProjectGhAccount(projectId, ghAccount);
  const host = intentHost(project);
  if (!host) {
    apply();
    return Promise.resolve(true);
  }

  // Serialized per project, so a later choice never lands before an earlier one.
  const key = projectId;
  const execute = async (): Promise<boolean> => {
    try {
      await host.runProjectCommand({
        kind: "update",
        projectId: host.hostId,
        patch: { ghAccount: ghAccount ?? null },
      });
      apply();
      return true;
    } catch (error) {
      toast.danger(friendlyError(error));
      return false;
    }
  };
  const previous = ghAccountMutationQueues.get(key);
  const current = previous ? previous.catch(() => false).then(execute) : execute();
  ghAccountMutationQueues.set(key, current);
  void current.then(() => {
    if (ghAccountMutationQueues.get(key) === current) {
      ghAccountMutationQueues.delete(key);
    }
  });
  return current;
}

export function loadHomeScopeLocation(): Promise<ProjectLocation> {
  if (!homeScopeLocationPromise) {
    homeScopeLocationPromise = readBridge()
      .getHomeScopeLocation()
      .catch((err) => {
        homeScopeLocationPromise = null;
        throw err;
      });
  }
  return homeScopeLocationPromise;
}

export async function ensureHomeScopeProject(): Promise<Project> {
  const location = await loadHomeScopeLocation();
  return useAppStore.getState().ensureHomeProject(location);
}

export function setProjectDisabled(projectId: string, disabled: boolean): void {
  const store = useAppStore.getState();
  const project = store.projects.find((p) => p.id === projectId);
  if (!project) return;
  if ((project.disabled ?? false) === disabled) return;

  const apply = () => useAppStore.getState().setProjectDisabled(projectId, disabled);
  const cleanup = () => {
    // A later toggle may already have re-enabled this project while awaiting ACK.
    if (useAppStore.getState().projects.find((row) => row.id === projectId)?.disabled !== disabled)
      return;
    if (disabled) {
      // A distro belongs to the host the project lives on, so only that host's
      // other projects keep it in use.
      const wslDistro = project.location.kind === "wsl" ? project.location.distro : undefined;
      const releaseWslDistro =
        wslDistro &&
        !useAppStore
          .getState()
          .projects.some(
            (candidate) =>
              !candidate.disabled &&
              candidate.remoteServerId === project.remoteServerId &&
              candidate.location.kind === "wsl" &&
              candidate.location.distro === wslDistro,
          )
          ? wslDistro
          : undefined;
      // The owning host drops its watch; an unreachable host cannot be asked and
      // replaces the watch when it returns.
      if (!isRemoteProjectUnreachable(project)) {
        void readBridge()
          .gitUnwatchProject({
            projectId,
            ...(releaseWslDistro ? { releaseWslDistro } : {}),
          })
          .catch(() => undefined);
      }

      useGitStore.getState().clearStatus(projectId);

      const termStore = useDevTerminalStore.getState();
      if (termStore.source === "project" && termStore.activeProjectId === projectId) {
        termStore.closePanel();
      }

      const panelStore = usePanelStore.getState();
      if (panelStore.gitReviewContext?.projectId === projectId) {
        panelStore.setGitOverlayOpen(false);
        panelStore.setGitReviewContext(null);
      }
      if (panelStore.filesPanelContext?.projectId === projectId) {
        panelStore.setFilesPanelContext(null);
        useFileEditorStore.getState().clearSession();
      }
    }
  };

  if (dispatchHostProjectMutation(project, { disabled }, apply, cleanup)) return;
  apply();
  cleanup();
}

/**
 * Re-point a project at a new folder after the user moved it, on whichever
 * host owns the project. The repo itself isn't copied: the host repairs its
 * git worktrees, rebuilds watchers and caches, then stores the new location.
 * It refuses while the project has running threads, whose captured working
 * directory can't be updated live.
 */
/**
 * Whether a project's folder cannot change right now because one of its
 * threads is running; says so. Checked before a folder is offered for choosing
 * and again before the change is sent.
 */
export function isFolderChangeBlockedByRunningThread(projectId: string): boolean {
  const running = useAppStore
    .getState()
    .threads.some((thread) => thread.projectId === projectId && thread.status === "working");
  if (running)
    toast.danger(i18n._(msg`Stop the project's running threads before changing its folder.`));
  return running;
}

export async function relocateProject(projectId: string, path: string): Promise<void> {
  const project = useAppStore.getState().projects.find((candidate) => candidate.id === projectId);
  const host = entityHost(project);
  if (!project || !host || isFolderChangeBlockedByRunningThread(projectId)) return;
  try {
    await host.runProjectCommand({ kind: "relocate", projectId: host.hostId, path });
  } catch (error) {
    toast.danger(friendlyError(error));
    return;
  }
  toast.success(i18n._(msg`Project folder updated. Reopen any terminals in this project.`));
}

/** Choose a project's new folder with this machine's folder dialog. */
export async function pickProjectFolder(project: Project): Promise<string | null> {
  // WSL folders are browsed via their `\\wsl.localhost` UNC path (the native
  // dialog can open them); the host derives the location kind from the pick.
  const location = project.location;
  const currentPath = location.kind === "wsl" ? location.uncPath : location.path;
  const picked = await readBridge().pickFolder(currentPath || undefined);
  return picked && picked !== currentPath ? picked : null;
}

export function deleteProject(projectId: string): void {
  void runRendererAction(`project:remove:${projectId}`, () => deleteProjectAsync(projectId));
}

async function deleteProjectAsync(projectId: string): Promise<void> {
  const project = useAppStore.getState().projects.find((candidate) => candidate.id === projectId);
  const host = intentHost(project);
  if (project && host) {
    // The host cascades its threads and broadcasts membership; its catalog
    // removes the rows. This client's own surfaces close once the host
    // confirmed the removal.
    try {
      await presentProjectRemoval(project, async () => {
        await host.runProjectCommand({ kind: "remove", projectId: host.hostId });
        closeProjectSurfaces(projectId);
      });
    } catch (error) {
      toast.danger(friendlyError(error));
    }
    return;
  }
  // A removal the host already applied, mirrored into this client.
  useAppStore.getState().deleteProject(projectId);
  useExperimentStore.getState().removeProjectExperiments(projectId);
  closeProjectSurfaces(projectId);
}

/** Closes this client's dev-terminal tabs, panels and caches for a removed project. */
function closeProjectSurfaces(projectId: string): void {
  // The owning host already retired every project thread with the removal
  // command, so re-sending one close per thread only adds round trips.
  const termStore = useDevTerminalStore.getState();
  void closeThreads(termStore.removeTabsForProject(projectId));
  if (termStore.source === "project" && termStore.activeProjectId === projectId) {
    termStore.closePanel();
  }
  useGitStore.getState().clearStatus(projectId);
  const panelStore = usePanelStore.getState();
  if (panelStore.gitReviewContext?.projectId === projectId) {
    panelStore.setGitOverlayOpen(false);
    panelStore.setGitReviewContext(null);
  }
  if (panelStore.filesPanelContext?.projectId === projectId) {
    panelStore.setFilesPanelContext(null);
    useFileEditorStore.getState().clearSession();
  }
}
