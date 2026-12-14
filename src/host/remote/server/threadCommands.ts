import { readDatabaseAsync } from "@/host/db/asyncReads";
import { retainThreadToolOverrides } from "@/shared/contracts/config";
import {
  normalizeProviderRuntimeSelection,
  providerRuntimeSelectionRefusal,
  resolveProviderRuntimeStart,
} from "@/shared/providerRuntimeSelection";
import { mkdirSync } from "node:fs";
import {
  remoteProjectCommandResponseSchema,
  remoteProjectCommandResultSchema,
  type RemoteProjectCommand,
  type RemoteProject,
  type RemoteProjectCommandResponse,
} from "@/shared/remote";
import {
  DEFAULT_TERMINAL_SIZE,
  emptyMcpLaunchSnapshot,
  type Project,
  type RemoteThreadCommand,
  type StartThreadPayload,
  type StartThreadResult,
  type Thread,
} from "@/shared/contracts";
import { msg } from "@/shared/messages";
import {
  beginProjectRemoval,
  dbArchiveThreads,
  dbEditThread,
  dbDeleteProject,
  dbDeleteThread,
  dbAssertNoRunningCheckpointRevert,
  dbReorderProjectRelative,
  dbReorderThreadBlockRelative,
  dbSetProjectLastDraftConfig,
  dbSetProjectWorkspace,
  dbSetThreadWorkspace,
  dbUpdateProject,
  dbRegisterProject,
  dbUpsertThread,
  type CatalogIntentCommittedSignal,
} from "@/host/db";
import { dbAssignMainThreadWorktree } from "@/host/db/threadEdits";
import { RemoteHttpError } from "../auth";
import { buildWorktreeLocation, normalizeWorktreePathForComparison } from "@/shared/worktree";
import { makeThreadTitle, titlePromptFromSegments } from "@/shared/threadTitle";
import { resolveHostThreadTitlePrompt } from "@/host/threads/threadLaunchConfig";
import {
  assertPersistedThreadGroupChangeSafe,
  assertRemoteThreadStartExperimentSafe,
  discardPersistedProjectExperiments,
} from "../experimentOwnership";
import { applyRemoteProjectCommand, PROJECT_REMOVAL_CLOSE_TIMEOUT_MS } from "../projectCommands";
import type { RemoteServerContext } from "./context";
import {
  prepareHostWorktree,
  removeHostWorktree,
  requireHostWorktreeGroup,
} from "./hostWorktreeLifecycle";

import { createRemoteThread } from "./threadCreation";
import { importRemoteSession } from "./sessionImportCommand";
import { dbForkThread } from "@/host/db/threadForks";
import { withThreadMutationCustody } from "@/host/supervisor/threadMutationCustody";

export { runRemoteProcedure } from "./threadProcedure";
export { applyRemoteThreadSwitch, retargetRemoteThreadForSwitch } from "./threadSwitch";

/**
 * Applies a remote project command. The DB is the source of truth: new
 * projects are written directly and clones are driven through the supervisor.
 * On the desktop the renderer learns about the change via the broadcast
 * `remote-projects-changed` event (and reloads from the DB on next launch);
 * headless servers have no renderer, so the DB write is the whole story.
 *
 * Legacy kinds read and return the complete catalog; bounded catalog kinds
 * return ONLY the bounded response, so the caller's declaration-aware
 * publication can decide (once) whether the authoritative list must be read at
 * all.
 */
export type RemoteProjectCommandOutcome =
  | {
      readonly kind: "complete";
      readonly projects: readonly Project[];
      readonly broadcastProjects: readonly RemoteProject[];
      readonly response: RemoteProjectCommandResponse;
    }
  | {
      readonly kind: "bounded";
      readonly response: RemoteProjectCommandResponse;
    };

export function runProjectCommand(
  ctx: RemoteServerContext,
  command: RemoteProjectCommand,
  onCatalogCommitted?: CatalogIntentCommittedSignal,
  options: {
    readonly resultMode?: "complete" | "bounded";
    readonly onEffectBoundary?: () => void;
  } = {},
): Promise<RemoteProjectCommandOutcome> {
  return applyRemoteProjectCommand(
    command,
    {
      getProjects: () => readDatabaseAsync("projects", []),
      getProject: (projectId) => readDatabaseAsync("project", [projectId]),
      findProjectByLocation: (location) => readDatabaseAsync("projectByLocation", [location]),
      beginProjectRemoval,
      reorderProject: (input) => dbReorderProjectRelative(input, onCatalogCommitted),
      setProjectWorkspace: (projectId, workspaceId) =>
        dbSetProjectWorkspace(projectId, workspaceId, onCatalogCommitted),
      setProjectLastDraftConfig: (projectId, lastDraftConfig) =>
        dbSetProjectLastDraftConfig(projectId, lastDraftConfig, onCatalogCommitted),
      removeProjectExperiments: (project) =>
        discardPersistedProjectExperiments(project, (payload) =>
          ctx.options.callSupervisor("removeExperimentWorktrees", payload),
        ),
      relocateProjectRuntime: async (projectId, newLocation) => {
        await ctx.options.callSupervisor("relocateProject", { projectId, newLocation });
      },
      hasRunningProjectThread: async (projectId) =>
        (await readDatabaseAsync("projectThreadIds", [projectId, true])).length !== 0,
      listProjectThreadIds: (projectId) => readDatabaseAsync("projectThreadIds", [projectId]),
      upsertProject: (project, sortOrder) => dbRegisterProject(project, sortOrder),
      updateProject: (project, previous) => dbUpdateProject(project, previous),
      deleteProject: (projectId) => dbDeleteProject(projectId),
      closeThread: (threadId) =>
        ctx.options.callSupervisor(
          "closeThreadConfirmed",
          { threadId },
          { requestTimeoutMs: PROJECT_REMOVAL_CLOSE_TIMEOUT_MS },
        ),
      cloneRepo: (input) => ctx.options.callSupervisor("cloneRepo", input),
      makeDirectory: (path) => {
        mkdirSync(path);
      },
      platform: process.platform,
      now: () => new Date().toISOString(),
    },
    options,
  ).then((application) => {
    if (application.kind === "bounded") {
      return {
        kind: "bounded",
        response: remoteProjectCommandResponseSchema.parse(application.response),
      };
    }
    // The broadcast always carries the wire-safe complete list; the response
    // is the parsed per-kind shape (complete or bounded).
    return {
      kind: "complete",
      projects: application.projects,
      broadcastProjects: remoteProjectCommandResultSchema.parse({
        projects: application.projects,
      }).projects,
      response: remoteProjectCommandResponseSchema.parse(application.response),
    };
  });
}

/**
 * Applies thread commands to the durable DB path used by remote snapshots.
 * Returns true only for commands that still have renderer-owned side effects
 * after the host has applied the durable work. `onCatalogCommitted` fires when
 * a narrow catalog write commits, before the change-listener fan-out.
 */
export async function applyRemoteThreadCommand(
  ctx: RemoteServerContext,
  command: RemoteThreadCommand,
  onCatalogCommitted?: CatalogIntentCommittedSignal,
  trustedUserPrompt = false,
): Promise<boolean> {
  switch (command.kind) {
    case "fork":
      await dbForkThread(command, onCatalogCommitted);
      return false;
    case "create":
      await createRemoteThread(command, onCatalogCommitted);
      return false;
    case "import-session":
      await importRemoteSession(ctx, command, onCatalogCommitted);
      return false;
    case "prepare-worktree":
      await prepareHostWorktree(ctx, {
        projectId: command.projectId,
        worktreePath: command.worktreePath,
      });
      return false;
    case "start": {
      if (!ctx.options.runThreadMutation) {
        await startPersistedThread(ctx.options, command, undefined, (payload) =>
          trustedUserPrompt
            ? ctx.options.callSupervisor("startThread", payload, { trustedUserPrompt: true })
            : ctx.options.callSupervisor("startThread", payload),
        );
        return false;
      }
      await ctx.options.runThreadMutation(command.threadId, () => {
        const current = ctx.options.captureThreadControlState?.(command.threadId, 0);
        const admit = () => {
          if (current && !current())
            throw new Error("A newer thread control cancelled the launch.");
        };
        const reviewLaunch = async () => {
          await assertRemoteThreadStartExperimentSafe(command.threadId);
          admit();
        };
        return startPersistedThread(ctx.options, command, reviewLaunch, (payload) =>
          ctx.options.callSupervisor("startThread", payload, {
            skipThreadMutation: true,
            assertLaunchCurrent: admit,
            reviewLaunch,
            ...(trustedUserPrompt ? { trustedUserPrompt: true as const } : {}),
          }),
        );
      });
      return false;
    }
    case "rename":
    case "acknowledge":
    case "set-done":
    case "set-starred":
    case "archive":
    case "unarchive":
      if (command.kind === "set-done" && command.done)
        await closeThreadBestEffort(ctx, command.threadId);
      if (!(await dbEditThread(command)))
        throw new RemoteHttpError("thread_not_found", "Thread not found.", 404);
      if (command.kind === "archive") closeRemovedThread(ctx, command.threadId);
      return false;
    case "set-worktree": {
      const assign = async () => {
        await assertRemoteThreadStartExperimentSafe(command.threadId);
        const { thread: previous, project } = await readDatabaseAsync("threadContext", [
          command.threadId,
        ]);
        if (!previous) throw new RemoteHttpError("thread_not_found", "Thread not found.", 404);
        if (previous.worktreePath) {
          const key = (path: string) =>
            normalizeWorktreePathForComparison(path, project?.location.kind === "windows");
          if (key(previous.worktreePath) === key(command.worktreePath)) {
            const branch = command.worktreeBranch;
            if (branch && branch !== previous.worktreeBranch) {
              if (
                !(await dbAssignMainThreadWorktree(
                  {
                    threadId: command.threadId,
                    projectId: previous.projectId,
                    worktreePath: previous.worktreePath,
                    worktreeBranch: branch,
                  },
                  "rename-branch",
                ))
              ) {
                throw new RemoteHttpError(
                  "thread_checkout_conflict",
                  "The thread changed before its branch was updated.",
                  409,
                );
              }
            }
            return;
          }
          throw new RemoteHttpError(
            "thread_checkout_conflict",
            "The thread is already linked to another worktree.",
            409,
          );
        }
        if (
          !(await dbAssignMainThreadWorktree({
            threadId: command.threadId,
            projectId: previous.projectId,
            worktreePath: command.worktreePath,
            ...(command.worktreeBranch ? { worktreeBranch: command.worktreeBranch } : {}),
          }))
        ) {
          throw new RemoteHttpError(
            "thread_checkout_conflict",
            "The thread changed before its worktree was assigned.",
            409,
          );
        }
        if (command.isNewWorktree) {
          await prepareHostWorktree(ctx, {
            projectId: previous.projectId,
            worktreePath: command.worktreePath,
          });
        }
      };
      if (ctx.options.runThreadMutation)
        await ctx.options.runThreadMutation(command.threadId, assign);
      else await assign();
      return false;
    }
    case "set-group":
    case "clear-group": {
      const current = await readDatabaseAsync("thread", [command.threadId]);
      if (!current) throw new RemoteHttpError("thread_not_found", "Thread not found.", 404);
      const groupId = command.kind === "set-group" ? command.groupId : undefined;
      const revision = await assertPersistedThreadGroupChangeSafe(current.groupId, groupId);
      const applied = await dbEditThread({
        kind: "group",
        threadId: command.threadId,
        revision,
        ...(current.groupId ? { expectedGroupId: current.groupId } : {}),
        ...(groupId ? { groupId } : {}),
        ...(command.kind === "set-group" && command.groupName
          ? { groupName: command.groupName }
          : {}),
      });
      if (!applied)
        throw new RemoteHttpError(
          "thread_group_conflict",
          "The group changed before this edit was saved.",
          409,
        );
      return false;
    }
    case "delete":
      if (ctx.threadLiveReadState.pendingRemovalIds.has(command.threadId)) {
        throw new RemoteHttpError(
          "thread_removal_in_progress",
          "Thread removal is in progress.",
          409,
        );
      }
      await dbDeleteThread(command.threadId);
      closeRemovedThread(ctx, command.threadId);
      publishDeletedThreads(ctx, [command.threadId]);
      return false;
    // ── Narrow catalog mutations (mirror-free, bounded {ok:true}) ───────
    case "reorder":
    case "reorder-flat": {
      const outcome = await dbReorderThreadBlockRelative(
        {
          projectId: command.projectId,
          anchorThreadId: command.threadId,
          threadIds: command.kind === "reorder-flat" ? [command.threadId] : command.threadIds,
          targetThreadId: command.targetThreadId,
          placement: command.placement,
          ...(command.kind === "reorder-flat" ? { scope: "catalog" as const } : {}),
        },
        onCatalogCommitted,
      );
      switch (outcome.status) {
        case "applied":
        case "noop":
          return false;
        case "project_missing":
          throw new RemoteHttpError("project_not_found", msg("remote.project.notFound"), 404);
        case "thread_missing":
          // Deleted or never-seen ids: the caller's projection is stale.
          throw new RemoteHttpError("thread_not_found", "Thread not found.", 404);
        case "project_mismatch":
          throw new RemoteHttpError(
            "thread_project_mismatch",
            "Thread is not part of this project.",
            409,
          );
        case "block_duplicate":
          throw new RemoteHttpError(
            "invalid_request",
            "Reorder block contains duplicate thread ids.",
            400,
          );
        case "anchor_mismatch":
          throw new RemoteHttpError(
            "invalid_request",
            "Reorder anchor must be the first thread id in the block.",
            400,
          );
      }
    }
    case "set-workspace": {
      if (
        !(await dbSetThreadWorkspace(command.threadId, command.workspaceId, onCatalogCommitted))
      ) {
        throw new RemoteHttpError("thread_not_found", "Thread not found.", 404);
      }
      return false;
    }
    case "delete-worktree-group": {
      const remove = async () => {
        const project = await readDatabaseAsync("project", [command.projectId]);
        if (!project)
          throw new RemoteHttpError("project_not_found", msg("remote.project.notFound"), 404);
        const groupThreads = await requireHostWorktreeGroup(
          project,
          [command.worktreePath],
          command.threadIds,
        );
        // Preserve dbDeleteThread's refusal before any files are removed. The
        // owning host lock prevents a new revert starting while cleanup awaits.
        await dbAssertNoRunningCheckpointRevert(command.threadIds);
        const worktreeBranch = groupThreads.find((thread) => thread.worktreeBranch)?.worktreeBranch;
        await withPendingThreadRemoval(ctx, command.threadIds, async () => {
          await Promise.all(
            command.threadIds.map((threadId) => closeThreadBestEffort(ctx, threadId)),
          );
          await removeHostWorktree(ctx, {
            projectId: command.projectId,
            worktreePath: command.worktreePath,
            ...(worktreeBranch ? { worktreeBranch } : {}),
            expectedThreadIds: command.threadIds,
          });
          for (const threadId of command.threadIds) await dbDeleteThread(threadId);
          publishDeletedThreads(ctx, command.threadIds);
        });
      };
      if (ctx.options.runThreadMutation)
        await withThreadMutationCustody(ctx.options.runThreadMutation, command.threadIds, remove);
      else await remove();
      return false;
    }
    case "remove-threads": {
      if (command.threadIds[0] !== command.threadId) {
        throw new RemoteHttpError(
          "invalid_request",
          "Bulk thread removal anchor must be the first thread id.",
          400,
        );
      }
      const uniqueIds = [...new Set(command.threadIds)];
      if (uniqueIds.length !== command.threadIds.length) {
        throw new RemoteHttpError(
          "invalid_request",
          "Bulk thread removal contains duplicate thread ids.",
          400,
        );
      }
      const targetIdSet = new Set(uniqueIds);
      const runBulkRemove = async () => {
        if (command.action === "archive") {
          for (const id of await dbArchiveThreads(uniqueIds)) closeRemovedThread(ctx, id);
          return;
        }
        const deletedIds = new Set<string>();
        const skippedIds = new Set<string>();
        let firstWorktreeError: Error | undefined;
        if (command.removeOwnedWorktrees) {
          const currentThreads = await readDatabaseAsync("worktreeThreads", []);
          const worktreeGroups = new Map<
            string,
            {
              projectId: string;
              worktreePath: string;
              normalizedPath: string;
              isWindows: boolean;
            }
          >();
          for (const thread of currentThreads) {
            if (!targetIdSet.has(thread.id) || !thread.worktreePath) continue;
            const { isWindows } = thread;
            const normalizedPath = normalizeWorktreePathForComparison(
              thread.worktreePath,
              isWindows,
            );
            const key = `${thread.projectId}\0${normalizedPath}`;
            if (!worktreeGroups.has(key)) {
              worktreeGroups.set(key, {
                projectId: thread.projectId,
                worktreePath: thread.worktreePath,
                normalizedPath,
                isWindows,
              });
            }
          }
          for (const {
            projectId,
            worktreePath,
            normalizedPath,
            isWindows,
          } of worktreeGroups.values()) {
            const siblings = (await readDatabaseAsync("worktreeThreads", [projectId])).filter(
              (candidate) =>
                candidate.projectId === projectId &&
                candidate.worktreePath !== undefined &&
                normalizeWorktreePathForComparison(candidate.worktreePath, isWindows) ===
                  normalizedPath,
            );
            if (
              siblings.length === 0 ||
              !siblings.every((candidate) => targetIdSet.has(candidate.id))
            ) {
              continue;
            }
            const siblingIds = siblings.map((candidate) => candidate.id);
            const worktreeBranch = siblings.find(
              (candidate) => candidate.worktreeBranch,
            )?.worktreeBranch;
            try {
              await Promise.all(siblingIds.map((threadId) => closeThreadBestEffort(ctx, threadId)));
              await removeHostWorktree(ctx, {
                projectId,
                worktreePath,
                ...(worktreeBranch ? { worktreeBranch } : {}),
                expectedThreadIds: siblingIds,
              });
              for (const siblingId of siblingIds) {
                await dbDeleteThread(siblingId);
                deletedIds.add(siblingId);
              }
            } catch (error) {
              firstWorktreeError ??= error instanceof Error ? error : new Error(String(error));
              for (const siblingId of siblingIds) skippedIds.add(siblingId);
            }
          }
        }
        for (const threadId of uniqueIds) {
          if (skippedIds.has(threadId) || deletedIds.has(threadId)) continue;
          await dbDeleteThread(threadId);
          closeRemovedThread(ctx, threadId);
          deletedIds.add(threadId);
        }
        publishDeletedThreads(ctx, [...deletedIds]);
        if (firstWorktreeError !== undefined) throw firstWorktreeError;
      };
      const remove = async () => {
        if (command.action === "delete") {
          await dbAssertNoRunningCheckpointRevert(uniqueIds);
          if (command.removeOwnedWorktrees) {
            await withPendingThreadRemoval(ctx, uniqueIds, runBulkRemove);
            return;
          }
        }
        await runBulkRemove();
      };
      if (ctx.options.runThreadMutation)
        await withThreadMutationCustody(ctx.options.runThreadMutation, uniqueIds, remove);
      else await remove();
      return false;
    }
  }
}

/** Empty-prompt reopen takes launch state from the host, never a stale client. */
export async function ensureRemoteThreadRunning(
  ctx: RemoteServerContext,
  threadId: string,
  initialSize: StartThreadPayload["initialSize"],
  callOptions?: import("@/host/supervisor/SupervisorClient").SupervisorCallOptions,
): Promise<StartThreadResult> {
  const { thread, project } = await readDatabaseAsync("threadContext", [threadId]);
  if (!thread) throw new RemoteHttpError("thread_not_found", "Thread not found.", 404);
  const selection = normalizeProviderRuntimeSelection(thread);
  const refusal = providerRuntimeSelectionRefusal(selection);
  if (refusal) throw new RemoteHttpError("unsupported_runtime_selection", refusal, 400);
  if (!project) throw new RemoteHttpError("project_not_found", msg("remote.project.notFound"), 404);
  const mcpSnapshot =
    ctx.options.resolveMcpLaunchSnapshot?.(thread.projectId, thread.config.mcpServerOverrides) ??
    emptyMcpLaunchSnapshot();
  const launch: StartThreadPayload = {
    threadId,
    projectLocation: thread.worktreePath
      ? buildWorktreeLocation(project.location, thread.worktreePath)
      : project.location,
    agentKind: selection.agentKind,
    ...(thread.agentInstanceId ? { agentInstanceId: thread.agentInstanceId } : {}),
    config: selection.config,
    prompt: "",
    initialSize,
    ...(selection.sessionRef ? { sessionRef: selection.sessionRef } : {}),
    ...(selection.presentationMode ? { presentationMode: selection.presentationMode } : {}),
    ...mcpSnapshot,
  };
  return callOptions
    ? ctx.options.callSupervisor("ensureThreadRunning", launch, callOptions)
    : ctx.options.callSupervisor("ensureThreadRunning", launch);
}

/** Qualified before the remote command records dispatch or prepares a checkout. */
export function qualifyPersistedThreadRuntimeStart(
  command: Extract<RemoteThreadCommand, { kind: "start" }>,
  saved: Thread | null,
) {
  const normalized = normalizeProviderRuntimeSelection(command);
  const config =
    saved?.agentKind === normalized.agentKind
      ? retainThreadToolOverrides(normalized.config, saved.config)
      : normalized.config;
  const start = resolveProviderRuntimeStart(
    { ...normalized, config, sessionRef: undefined as StartThreadPayload["sessionRef"] },
    saved ?? undefined,
  );
  if (start.refusal)
    throw new RemoteHttpError(
      "unsupported_runtime_selection",
      start.refusal,
      start.ownerChanged ? 409 : 400,
    );
  return start.selection;
}

/** Host-local admission does not replace the caller's runtime retirement ownership. */
export async function startPersistedThread(
  host: Pick<RemoteServerContext["options"], "callSupervisor" | "resolveMcpLaunchSnapshot">,
  command: Extract<RemoteThreadCommand, { kind: "start" }>,
  admitLaunch?: () => void | Promise<void>,
  dispatchLaunch?: (payload: StartThreadPayload) => Promise<StartThreadResult>,
): Promise<void> {
  command = normalizeProviderRuntimeSelection(command);
  if (admitLaunch) await admitLaunch();
  const { project, thread: saved } = await readDatabaseAsync("threadContext", [
    command.threadId,
    command.projectId,
  ]);
  if (!project) {
    throw new RemoteHttpError("project_not_found", msg("remote.project.notFound"), 404);
  }

  const now = new Date().toISOString();
  const selection = qualifyPersistedThreadRuntimeStart(command, saved);
  const { config, sessionRef } = selection;
  const presentationMode = selection.presentationMode ?? "terminal";
  // An explicit title wins below, so only a derived title reads agent statuses.
  const titlePrompt =
    command.title !== undefined
      ? ""
      : await resolveHostThreadTitlePrompt(
          (wslDistros) => host.callSupervisor("getAgentStatuses", { wslDistros }),
          command.agentKind,
          project.location,
          titlePromptFromSegments(command.prompt, command.segments),
        );
  const worktreePath = saved?.worktreePath ?? command.worktreePath;
  if (saved?.worktreePath) {
    const key = (path: string) =>
      normalizeWorktreePathForComparison(path, project.location.kind === "windows");
    if (
      saved.projectId !== command.projectId ||
      (command.worktreePath && key(command.worktreePath) !== key(saved.worktreePath))
    ) {
      throw new RemoteHttpError(
        "thread_checkout_conflict",
        "The saved thread checkout changed before launch.",
        409,
      );
    }
  }
  const worktreeBranch = saved?.worktreeBranch ?? command.worktreeBranch;
  const thread: Thread = {
    id: command.threadId,
    projectId: command.projectId,
    // The renderer's mirror of this command honors an explicit title/group
    // (a remote fork inherits both from its source), so the durable row must
    // too — otherwise the next client snapshot strips them back. The same
    // applies to every other semantically applicable creation field the
    // command carries (worktree, parent/pr lineage, workspace); the supervisor
    // launch below additionally honors the client's exact `initialSize`.
    title: command.title ?? (makeThreadTitle(titlePrompt) || "New thread"),
    agentKind: command.agentKind,
    ...(command.agentInstanceId ? { agentInstanceId: command.agentInstanceId } : {}),
    config,
    ...(sessionRef ? { sessionRef } : {}),
    status: "launching",
    attention: "none",
    canResumeWithConfig: saved?.canResumeWithConfig === true && sessionRef !== undefined,
    archived: false,
    done: false,
    starred: false,
    presentationMode,
    ...(presentationMode !== "terminal" ? { threadStatusSource: "server" } : {}),
    ...(command.groupId ? { groupId: command.groupId } : {}),
    ...(command.groupName ? { groupName: command.groupName } : {}),
    ...(worktreePath ? { worktreePath } : {}),
    ...(worktreeBranch ? { worktreeBranch } : {}),
    ...(command.parentThreadId ? { parentThreadId: command.parentThreadId } : {}),
    ...(command.prNumber ? { prNumber: command.prNumber } : {}),
    ...(command.workspaceId ? { workspaceId: command.workspaceId } : {}),
    createdAt: now,
    updatedAt: now,
    activeTurnStartedAt: now,
  };
  if (admitLaunch) await admitLaunch();
  // Rust preserves the exact existing slot, including fractional ordering.
  await dbUpsertThread(thread, -Date.now(), undefined, saved);

  const projectLocation = worktreePath
    ? buildWorktreeLocation(project.location, worktreePath)
    : project.location;
  const mcpSnapshot =
    host.resolveMcpLaunchSnapshot?.(command.projectId, config.mcpServerOverrides) ??
    emptyMcpLaunchSnapshot();
  // The durable row written above IS the retained evidence: a failed supervisor
  // response does NOT prove the provider never started (the launch may have
  // spawned before the reply was lost), so the row is deliberately not deleted
  // here. Absence must never be treated as proof of no effect; the route's
  // receipt already records `uncertain`, and a later resume reconciles the real
  // session state while the row keeps any client reconcile read truthful.
  if (admitLaunch) await admitLaunch();
  const launch: StartThreadPayload = {
    threadId: command.threadId,
    projectLocation,
    agentKind: command.agentKind,
    ...(command.agentInstanceId ? { agentInstanceId: command.agentInstanceId } : {}),
    config,
    ...(sessionRef ? { sessionRef } : {}),
    prompt: command.prompt,
    ...(command.segments ? { segments: command.segments } : {}),
    initialSize: command.initialSize ?? DEFAULT_TERMINAL_SIZE,
    ...(selection.presentationMode ? { presentationMode } : {}),
    ...(command.userMessageItemId ? { userMessageItemId: command.userMessageItemId } : {}),
    ...(command.automaticPrompt ? { automaticPrompt: true } : {}),
    // Per-turn context reaches the launch only; the row and title above never see it.
    ...(command.clientContext ? { clientContext: command.clientContext } : {}),
    ...mcpSnapshot,
  };
  if (dispatchLaunch) await dispatchLaunch(launch);
  else await host.callSupervisor("startThread", launch);
}

async function closeThreadBestEffort(ctx: RemoteServerContext, threadId: string): Promise<void> {
  await ctx.options.callSupervisor("closeThread", { threadId }).catch(() => undefined);
}

function closeRemovedThread(ctx: RemoteServerContext, threadId: string): void {
  // Dispatch the cancelling control now and make later launches join its
  // settlement. The catalog response can leave while the runtime retires.
  const close = closeThreadBestEffort(ctx, threadId);
  void ctx.options.runThreadMutation?.(threadId, () => close).catch(() => undefined);
}

async function withPendingThreadRemoval(
  ctx: RemoteServerContext,
  threadIds: readonly string[],
  remove: () => Promise<void>,
): Promise<void> {
  const finish = ctx.threadLiveReadState.beginRemoval(threadIds);
  let completed = false;
  try {
    ctx.publishThreadsChanged(threadIds);
    await remove();
    completed = true;
  } finally {
    finish();
    if (!completed) ctx.publishThreadsChanged(threadIds);
  }
}

function publishDeletedThreads(ctx: RemoteServerContext, threadIds: string[]): void {
  ctx.publishSupervisorEvent({ type: "remote-threads-changed", threadIds, deleted: true });
}
