import { readDatabaseAsync } from "@/host/db/asyncReads";
import type { ThreadEditBatch } from "@/host/remote/server/threadMetadataCommands";
import { mkdirSync, statSync } from "node:fs";
import type { Project, RemoteThreadCommand } from "@/shared/contracts";
import {
  type RemoteProjectCommand,
  type RemoteProjectCommandResult,
  remoteProjectCommandResultSchema,
} from "@/shared/remote";
import { resolveImplicitThreadWorktreeBase } from "@/shared/threadWorktreeLaunch";
import type { SharedSettings } from "@/shared/settings";
import {
  beginProjectRemoval,
  dbDeleteProject,
  dbDeleteThread,
  dbReorderProjectRelative,
  dbSetProjectLastDraftConfig,
  dbSetProjectWorkspace,
  dbUpdateProject,
  dbRegisterProject,
  dbUpsertThread,
} from "@/host/db";
import {
  assertPersistedThreadGroupChangeSafe,
  discardPersistedProjectExperiments,
  isExperimentGroup,
} from "@/host/remote/experimentOwnership";
import { applyRemoteProjectCommand } from "@/host/remote/projectCommands";
import { dbCommitThreadEdits } from "@/host/db/threadEdits";
import { ensureHomeProjectRow } from "@/host/schedules";
import {
  createAppThread,
  type AppThreadLauncherDeps,
  type CreateAppThreadLaunchOptions,
  type CreateAppThreadRequest,
  type CreateAppThreadResult,
} from "@/host/threads/appThreadLauncher";
import type { SupervisorCall } from "./supervisorCaller";

/** Host seams the shared app-controls ingress deps depend on. Only the fields
 *  that genuinely differ between the desktop and headless hosts are parameters. */
export interface AppControlsIngressDepsParams {
  /** Typed supervisor RPC entrypoint (`supervisorClient.call`). */
  call: SupervisorCall;
  /** Mirror a thread command to the renderer store; `false` when no UI is up. */
  sendThreadCommand: (command: RemoteThreadCommand) => boolean;
  /** Read the current shared settings from disk. */
  getSharedSettings: () => SharedSettings;
  /** Notify listeners that the project list changed (desktop vs headless surfaces). */
  publishProjectsChanged: () => void;
  prepareWorktree?: AppThreadLauncherDeps["prepareWorktree"];
  /**
   * Publish a bounded thread invalidation for host-local writes the renderer
   * funnel never sees (MCP create_thread and, through the returned deps, MCP
   * metadata updates). Optional for legacy embedders without a remote listener.
   */
  publishThreadsChanged?: (threadIds: readonly string[]) => void;
}

/** The subset of {@link AppControlsMcpIngressDeps} both hosts build identically. */
export interface SharedAppControlsIngressDeps {
  directoryExists(path: string): boolean;
  applyProjectCommand(command: RemoteProjectCommand): Promise<RemoteProjectCommandResult>;
  updateProject(project: Project, previous: Project): Promise<void>;
  /**
   * Launch a thread; the optional per-call admission options stay host-only
   * and ephemeral (never part of the wire request).
   */
  createThread(
    request: CreateAppThreadRequest,
    options?: CreateAppThreadLaunchOptions,
  ): Promise<CreateAppThreadResult>;
  /** Fails closed when durable experiment ownership cannot be read. */
  isExperimentGroup(groupId: string): boolean | Promise<boolean>;
  commitThreadEdits(batch: ThreadEditBatch): Promise<void>;
  publishThreadsChanged?(threadIds: readonly string[]): void;
}

/**
 * Resolve the persisted Home project row, publishing `projects-changed` when
 * this call created it. Both host compositions route scheduled-run and
 * app-controls home-project resolution through here so host-local project
 * creation reaches remote membership instead of silently diverging.
 */
export function ensureHomeProjectWithPublish(publishProjectsChanged: () => void): Promise<Project> {
  return ensureHomeProjectRow(publishProjectsChanged);
}

/**
 * Build the host-agnostic app-controls ingress deps. The DB-direct project /
 * thread wiring is identical across the desktop and headless hosts; the only
 * host-specific seams (`sendThreadCommand`, `getSharedSettings`, and the
 * projects-changed publish) are taken as parameters so behavior is preserved:
 * the desktop still mirrors to its renderer, the headless host stays DB-direct.
 */
export function buildSharedAppControlsIngressDeps(
  params: AppControlsIngressDepsParams,
): SharedAppControlsIngressDeps {
  const {
    call,
    sendThreadCommand,
    getSharedSettings,
    publishProjectsChanged,
    publishThreadsChanged,
  } = params;
  return {
    ...(publishThreadsChanged ? { publishThreadsChanged } : {}),
    isExperimentGroup,
    directoryExists: (path) => {
      try {
        return statSync(path).isDirectory();
      } catch {
        return false;
      }
    },
    applyProjectCommand: async (command) => {
      const application = await applyRemoteProjectCommand(command, {
        getProjects: () => readDatabaseAsync("projects", []),
        getProject: (id) => readDatabaseAsync("project", [id]),
        findProjectByLocation: (location) => readDatabaseAsync("projectByLocation", [location]),
        beginProjectRemoval,
        reorderProject: (input) => dbReorderProjectRelative(input),
        setProjectWorkspace: (projectId, workspaceId) =>
          dbSetProjectWorkspace(projectId, workspaceId),
        setProjectLastDraftConfig: (projectId, lastDraftConfig) =>
          dbSetProjectLastDraftConfig(projectId, lastDraftConfig),
        removeProjectExperiments: (project) =>
          discardPersistedProjectExperiments(project, (payload) =>
            call("removeExperimentWorktrees", payload),
          ),
        relocateProjectRuntime: async (projectId, newLocation) => {
          await call("relocateProject", { projectId, newLocation });
        },
        hasRunningProjectThread: async (id) =>
          (await readDatabaseAsync("projectThreadIds", [id, true])).length > 0,
        listProjectThreadIds: (id) => readDatabaseAsync("projectThreadIds", [id]),
        upsertProject: (project, sortOrder) => dbRegisterProject(project, sortOrder),
        updateProject: (project, previous) => dbUpdateProject(project, previous),
        deleteProject: (projectId) => dbDeleteProject(projectId),
        closeThread: (threadId) =>
          call("closeThreadConfirmed", { threadId }).catch(() => ({ confirmed: false })),
        cloneRepo: (input) => call("cloneRepo", input),
        makeDirectory: (path) => {
          mkdirSync(path);
        },
        platform: process.platform,
        now: () => new Date().toISOString(),
      });
      // App-controls only issues legacy kinds, whose response is the complete
      // result; a bounded response here would be a programming error.
      const parsed = remoteProjectCommandResultSchema.parse(application.response);
      publishProjectsChanged();
      return parsed;
    },
    updateProject: async (project, previous) => {
      await dbUpdateProject(project, previous);
      publishProjectsChanged();
    },
    createThread: async (request, options) => {
      const result = await createAppThread(
        {
          startThread: (payload) => call("startThread", payload),
          getAgentStatuses: (wslDistros) => call("getAgentStatuses", { wslDistros }),
          getPlugins: (projectLocation) =>
            call("listPlugins", { projectLocation }).then((inventory) => inventory.plugins),
          addWorktree: (payload) => call("gitAddWorktree", payload),
          listWorktrees: (projectLocation) =>
            call("gitListWorktrees", { projectLocation }).then(({ worktrees }) => worktrees),
          resolveWorktreeBase: async (project) => {
            const snapshot = await call("gitProjectSnapshot", {
              projectLocation: project.location,
              includeGhCheck: false,
            }).catch(() => null);
            return resolveImplicitThreadWorktreeBase(
              project.worktreeBaseBranch,
              snapshot?.branches?.branches ?? [],
              snapshot?.branches?.defaultBranch,
              snapshot?.status?.tracking || undefined,
            );
          },
          ...(params.prepareWorktree ? { prepareWorktree: params.prepareWorktree } : {}),
          removeWorktree: ({ location, path, deleteBranch }) =>
            call("gitRemoveWorktree", {
              projectLocation: location,
              path,
              force: true,
              deleteBranch,
            }).then(() => undefined),
          sendThreadCommand,
          ensureHomeProject: () => ensureHomeProjectWithPublish(publishProjectsChanged),
          getProject: (id) => readDatabaseAsync("project", [id]),
          getSharedSettings,
          upsertThread: dbUpsertThread,
          deleteThread: dbDeleteThread,
          threadExists: async (threadId) => (await readDatabaseAsync("thread", [threadId])) != null,
          onUncertainLaunch: (threadId) => publishThreadsChanged?.([threadId]),
        },
        request,
        options,
      );
      // The new row bypassed the renderer→RPC `databaseChanged` funnel, so its
      // membership invalidation must be published explicitly (headless hosts
      // have no renderer to relay it).
      publishThreadsChanged?.([result.threadId]);
      return result;
    },
    commitThreadEdits: async (batch) => {
      const group = batch.commands.find(
        (command) =>
          command.threadId === batch.threadId &&
          (command.kind === "set-group" || command.kind === "clear-group"),
      );
      const revision = group
        ? await assertPersistedThreadGroupChangeSafe(
            batch.expectedGroupId,
            group.kind === "set-group" ? group.groupId : undefined,
          )
        : undefined;
      return dbCommitThreadEdits(batch, revision);
    },
  };
}
