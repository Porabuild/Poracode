import { composerDraftStorage } from "../composerDraftStorage";
import {
  type AppView,
  type BackgroundTask,
  type Thread,
  type ThreadConfig,
  type ThreadServerRequestId,
  type ThreadStatusSource,
  isThreadConfigEqual,
} from "@/shared/contracts";
import {
  reorderThreadBlockInProject,
  reorderThreadsAcrossProjects,
  reorderThreadsInProject,
} from "../reorder";
import { useThreadBackgroundTasksDockStore } from "../threadBackgroundTasksDockStore";
import { useThreadFollowUpQueueStore } from "../threadFollowUpQueueStore";
import { makeThreadTitle, removePaneFromView, replacePaneInView, stripPlanMode } from "./helpers";
import { appendCompletedTurnIfClosed, type TurnCloseUpdate } from "./threadTurnHelpers";
import { hasOwnWindow } from "../auxiliaryThreadWindows";
import { keepAlivePatch, removeKeepAliveId } from "./paneCacheSlice";
import type { SliceCreator } from "./shared";
import { clearRuntimeStructuralChangeHint } from "../runtimeStructuralChanges";
import { forgetRecentRuntimeWireInterest } from "../rendererEventInterests";
import { forgetTimelineMeasurements } from "../timelineMeasurementCache";
import { forgetThreadGalleryCache } from "../threadGalleryCache";
import {
  confirmPendingThreadInput,
  noteThreadInterruptedTurnStated,
  retirePendingProviderSwitch,
} from "../pendingThreadInput";
import { noteRendererCreatedThreadIntent } from "../managedRootCatalog/rootCreateIntent";
import { terminateStaleSubAgentItems } from "./staleSubAgents";
import { msg } from "@lingui/core/macro";
import { i18n } from "@/renderer/i18n/i18n";

import {
  recordPendingThreadConfig,
  beginThreadConfigSubmission,
  finishThreadConfigSubmission,
  preservePendingThreadConfig,
  retainPendingThreadConfigs,
  type ThreadConfigSubmission,
} from "../pendingThreadConfig";

import {
  archiveDoneThreadRow,
  archiveThreadRow,
  markThreadDoneRow,
  markThreadInactiveOnLaunch,
  omitRecordKey,
  pinRemoteHomeThreadWorkspace,
  reconcileRuntimeSnapshotMaps,
  renameThreadRow,
  resolveReconciledSnapshotThread,
  resolveThreadExitedRow,
  resolveThreadWithoutSnapshot,
  resolveUpdatedRuntimeThread,
  setThreadStarredRow,
  shouldArchiveDoneThread,
  shouldKeepThreadAfterArchiveSweep,
  touchThreadRow,
  unarchiveThreadRow,
  unmarkThreadDoneRow,
  updateThreadWorkspaceRow,
  updateThreadWorktreeRow,
  type ThreadSlice,
} from "./threadSliceHelpers";

export type { ThreadSlice } from "./threadSliceHelpers";
export {
  normalizeRuntimeSnapshotLaunchConfig,
  registerRemoteHomeThreadWorkspacePin,
} from "./threadSliceHelpers";

export const createThreadSlice: SliceCreator<ThreadSlice> = (set, get) => ({
  threads: [],
  provisioningWorktreeThreadIds: {},
  pendingThreadConfigByThreadId: {},
  lastRuntimeConfigByThreadId: {},
  runtimeLaunchConfigByThreadId: {},
  threadMentionToolsAvailableByThreadId: {},
  crossHostThreadReadsAvailableByThreadId: {},
  lastViewedAtByThreadId: {},
  mcpLaunchCustomServerNamesByThreadId: {},
  setThreadMcpLaunchCustomServerNames: (threadId, names) =>
    set((state) => ({
      mcpLaunchCustomServerNamesByThreadId: {
        ...state.mcpLaunchCustomServerNamesByThreadId,
        [threadId]: names,
      },
    })),
  markThreadsInactiveOnLaunch: (options) =>
    set((state) => {
      let changed = false;

      const preserveHostOwnedRootRows = options?.preserveHostOwnedRootRows === true;
      const threads = state.threads.map((thread) => {
        const next = markThreadInactiveOnLaunch(thread, preserveHostOwnedRootRows);
        if (next !== thread) changed = true;
        return next;
      });

      const hasLaunchState =
        Object.keys(state.runtimeLaunchConfigByThreadId).length > 0 ||
        Object.keys(state.threadMentionToolsAvailableByThreadId).length > 0 ||
        Object.keys(state.crossHostThreadReadsAvailableByThreadId).length > 0;
      return changed || hasLaunchState
        ? {
            threads,
            runtimeLaunchConfigByThreadId: {},
            threadMentionToolsAvailableByThreadId: {},
            crossHostThreadReadsAvailableByThreadId: {},
          }
        : {};
    }),
  createThread: ({
    threadId,
    projectId,
    workspaceId,
    remoteServerId,
    remoteId,
    agentKind,
    agentInstanceId,
    config,
    prompt,
    title,
    worktreePath,
    worktreeBranch,
    worktreeProvisioning,
    suppressHostCreateIntent,
    groupId,
    groupName,
    replacePaneId: replacePaneIdParam,
    presentationMode,
    focus,
    parentThreadId,
  }) => {
    const now = new Date().toISOString();
    const thread: Thread = {
      id: threadId ?? crypto.randomUUID(),
      projectId,
      ...(workspaceId ? { workspaceId } : {}),
      ...(remoteServerId ? { remoteServerId } : {}),
      ...(remoteId ? { remoteId } : {}),
      // Audio-first and attachment-only launches have no text to derive a title from.
      title: title?.trim() || makeThreadTitle(prompt) || i18n._(msg`New thread`),
      agentKind,
      ...(agentInstanceId ? { agentInstanceId } : {}),
      config,
      status: "launching",
      attention: "none",
      canResumeWithConfig: false,
      archived: false,
      done: false,
      starred: false,
      presentationMode: presentationMode ?? "terminal",
      threadStatusSource: (presentationMode ?? "terminal") !== "terminal" ? "server" : undefined,
      ...(worktreePath ? { worktreePath } : {}),
      ...(worktreeBranch ? { worktreeBranch } : {}),
      ...(groupId ? { groupId } : {}),
      ...(groupName ? { groupName } : {}),
      ...(parentThreadId ? { parentThreadId } : {}),
      createdAt: now,
      updatedAt: now,
      activeTurnStartedAt: now,
    };

    set((state) => {
      let nextView: AppView;
      if (focus === false) {
        // Add the row without stealing the user's current view (a fan-out of
        // orchestrator-created threads must not flip the active pane).
        nextView = state.view;
      } else if (replacePaneIdParam && state.view.kind === "thread") {
        const idx = state.view.panes.indexOf(replacePaneIdParam);
        if (idx !== -1) {
          nextView = replacePaneInView(state.view, replacePaneIdParam, thread.id);
        } else {
          nextView = { kind: "thread", panes: [thread.id] };
        }
      } else {
        nextView = { kind: "thread", panes: [thread.id] };
      }
      return {
        threads: [thread, ...state.threads],
        provisioningWorktreeThreadIds: worktreeProvisioning
          ? { ...state.provisioningWorktreeThreadIds, [thread.id]: true }
          : state.provisioningWorktreeThreadIds,
        view: nextView,
        ...(focus !== false && state.lastDraftProjectId === projectId
          ? { lastDraftProjectId: null }
          : {}),
        lastRuntimeConfigByThreadId: {
          ...state.lastRuntimeConfigByThreadId,
          [thread.id]: thread.config,
        },
        // A focused launch replaces the current pane; keep that outgoing
        // terminal mounted so switching back still has its xterm buffer.
        ...(focus === false
          ? {}
          : keepAlivePatch({ ...state, threads: [thread, ...state.threads] }, thread.id)),
      };
    });
    // A paired Home host never receives this client workspace on create, and a
    // desktop cold restart has no resident mirrored row: pin the client filing
    // so catalog and history projection can restore it.
    pinRemoteHomeThreadWorkspace(thread, thread.workspaceId);

    // Central managed-root create intent: the managed desktop records that this
    // unprojected row still needs a host create+launch (or an explicit
    // exemption). See managedRootCatalog/rootCreateIntent.ts.
    noteRendererCreatedThreadIntent({
      id: thread.id,
      ...(remoteServerId !== undefined ? { remoteServerId } : {}),
      ...(worktreeProvisioning !== undefined ? { worktreeProvisioning } : {}),
      ...(suppressHostCreateIntent !== undefined ? { suppressHostCreateIntent } : {}),
    });
    return thread;
  },
  applyProviderSwitch: (threadId, input) => {
    let droppedBackgroundTasks: readonly BackgroundTask[] | undefined;
    set((state) => {
      const now = new Date().toISOString();
      let changed = false;
      let previousAgentKind: string | undefined;
      let previousAgentInstanceId: string | undefined;
      let previousPresentationMode: Thread["presentationMode"];
      const threads = state.threads.map((thread): Thread => {
        if (thread.id !== threadId) return thread;
        changed = true;
        previousAgentKind = thread.agentKind;
        previousAgentInstanceId = thread.agentInstanceId;
        previousPresentationMode = thread.presentationMode;
        // Everything dropped here belongs to the provider being left behind:
        // its session, its instance, its slash commands, and any error it
        // failed with. Only the thread's identity and transcript carry over.
        const {
          sessionRef: _clearedSessionRef,
          agentInstanceId: _clearedInstanceId,
          slashCommands: _clearedSlashCommands,
          sessionConfigOptions: _clearedSessionConfigOptions,
          errorMessage: _clearedError,
          doneAt: _clearedDoneAt,
          threadStatusSource: _clearedStatusSource,
          ...rest
        } = thread;
        return {
          ...rest,
          agentKind: input.agentKind,
          ...(input.agentInstanceId ? { agentInstanceId: input.agentInstanceId } : {}),
          config: input.config,
          presentationMode: input.presentationMode,
          ...(input.presentationMode !== "terminal"
            ? { threadStatusSource: "server" as ThreadStatusSource }
            : {}),
          status: "launching",
          attention: "none",
          canResumeWithConfig: false,
          done: false,
          updatedAt: now,
          activeTurnStartedAt: now,
        };
      });
      if (!changed) return {};
      // The old provider's authoritative launch snapshot describes a session
      // that no longer exists; drop it so the new provider's first launch owns
      // it. Skip clearing on the desktop host's same-provider retarget echo so
      // an in-flight switch launch keeps its pending-input and pre-switch guards.
      if (
        previousAgentKind !== input.agentKind ||
        (previousAgentInstanceId || undefined) !== (input.agentInstanceId || undefined) ||
        previousPresentationMode !== input.presentationMode
      ) {
        confirmPendingThreadInput(threadId);
        retirePendingProviderSwitch(threadId);
      }
      const { [threadId]: _droppedPendingConfig, ...pendingThreadConfigByThreadId } =
        state.pendingThreadConfigByThreadId;
      const { [threadId]: _droppedLaunchConfig, ...runtimeLaunchConfigByThreadId } =
        state.runtimeLaunchConfigByThreadId;
      const { [threadId]: _droppedMentionTools, ...threadMentionToolsAvailableByThreadId } =
        state.threadMentionToolsAvailableByThreadId;
      const { [threadId]: _droppedCrossHostReads, ...crossHostThreadReadsAvailableByThreadId } =
        state.crossHostThreadReadsAvailableByThreadId;
      // Any approval or user-input prompt still open belongs to the session
      // being abandoned. Nothing resolves it once that session is gone, so
      // leaving it would block the pane on an answer no agent is waiting for.
      const { [threadId]: _droppedRequests, ...runtimeRequestsByThread } =
        state.runtimeRequestsByThread;
      // Context usage is merged, not replaced, so an old window size the new
      // provider never reports would survive mixed into its numbers — a 200k
      // Claude window rendered under a Codex thread.
      const { [threadId]: _droppedContext, ...runtimeContextByThread } =
        state.runtimeContextByThread;
      // Background tasks belong to the abandoned session's process; the new
      // provider reports its own set (or none).
      const { [threadId]: _droppedBackgroundTasks, ...runtimeBackgroundTasksByThread } =
        state.runtimeBackgroundTasksByThread;
      droppedBackgroundTasks = _droppedBackgroundTasks;
      // A steer staged against the abandoned session has nothing left to
      // consume it; no `thread-reset` is emitted on this path to clear it.
      const { [threadId]: _droppedSteer, ...pendingSteerByThreadId } = state.pendingSteerByThreadId;
      // The sub-agent overlay points at a `tool_call` of the session being
      // abandoned; nothing will ever stream into it again.
      const { [threadId]: _droppedOverlay, ...openSubAgentByThread } = state.openSubAgentByThread;
      // The old provider's turn never closes — its session is gone — so an open
      // turn left `true` here would keep the pane "working" under the new one.
      const { [threadId]: _droppedOpenTurn, ...runtimeOpenTurnByThread } =
        state.runtimeOpenTurnByThread;
      // Custom MCP servers are named per launch; the new provider's launch
      // records its own set.
      const { [threadId]: _droppedMcpNames, ...mcpLaunchCustomServerNamesByThreadId } =
        state.mcpLaunchCustomServerNamesByThreadId;
      // Sub-agents and Crossagents runs still shown as running belong to the
      // session being torn down; the supervisor cancels them with it, but their
      // rows would keep spinning here and hold the composer dock open. Finalize
      // them now, before the new provider paints anything, so every row above
      // the divider reads as settled history. The plan and goal docks already
      // scope themselves to the current provider era.
      const items = state.runtimeItemsByIdByThread[threadId];
      const settledItems = items
        ? terminateStaleSubAgentItems(threadId, items, { force: true })
        : undefined;
      return {
        threads,
        ...(settledItems
          ? {
              runtimeItemsByIdByThread: {
                ...state.runtimeItemsByIdByThread,
                [threadId]: settledItems,
              },
              runtimeStructuralVersionByThread: {
                ...state.runtimeStructuralVersionByThread,
                [threadId]: (state.runtimeStructuralVersionByThread[threadId] ?? 0) + 1,
              },
            }
          : {}),
        pendingThreadConfigByThreadId,
        runtimeLaunchConfigByThreadId,
        threadMentionToolsAvailableByThreadId,
        crossHostThreadReadsAvailableByThreadId,
        ...(state.runtimeRequestsByThread[threadId] ? { runtimeRequestsByThread } : {}),
        ...(state.runtimeContextByThread[threadId] ? { runtimeContextByThread } : {}),
        ...(state.runtimeBackgroundTasksByThread[threadId]
          ? { runtimeBackgroundTasksByThread }
          : {}),
        ...(state.pendingSteerByThreadId[threadId] ? { pendingSteerByThreadId } : {}),
        ...(threadId in state.openSubAgentByThread ? { openSubAgentByThread } : {}),
        ...(threadId in state.runtimeOpenTurnByThread ? { runtimeOpenTurnByThread } : {}),
        ...(threadId in state.mcpLaunchCustomServerNamesByThreadId
          ? { mcpLaunchCustomServerNamesByThreadId }
          : {}),
        lastRuntimeConfigByThreadId: {
          ...state.lastRuntimeConfigByThreadId,
          [threadId]: input.config,
        },
      };
    });
    if (droppedBackgroundTasks && droppedBackgroundTasks.length > 0) {
      useThreadBackgroundTasksDockStore.getState().recordFinished(
        threadId,
        droppedBackgroundTasks.map((task) => ({ task, endedBy: "exited" })),
      );
    }
  },
  deleteThread: (threadId) => {
    set((state) => {
      composerDraftStorage()?.remove("thread", threadId);
      clearRuntimeStructuralChangeHint(threadId);
      forgetRecentRuntimeWireInterest(threadId);
      forgetTimelineMeasurements(threadId);
      forgetThreadGalleryCache(threadId);
      confirmPendingThreadInput(threadId);
      retirePendingProviderSwitch(threadId);
      const nextThreads = state.threads.filter((thread) => thread.id !== threadId);
      const chatPromptAnchorIds = omitRecordKey(state.chatPromptAnchorIds ?? {}, threadId);
      const chatScrollToPromptRequests = omitRecordKey(
        state.chatScrollToPromptRequests ?? {},
        threadId,
      );

      if (nextThreads.length === state.threads.length) {
        return { chatPromptAnchorIds, chatScrollToPromptRequests };
      }

      useThreadFollowUpQueueStore.getState().setQueue(threadId, null);

      let nextView = state.view;
      if (state.view.kind === "thread") {
        nextView = removePaneFromView(state.view, threadId);
      }

      const runtimeItemIdsByThread = omitRecordKey(state.runtimeItemIdsByThread, threadId);
      const runtimeItemsByIdByThread = omitRecordKey(state.runtimeItemsByIdByThread, threadId);
      const runtimeRequestsByThread = omitRecordKey(state.runtimeRequestsByThread, threadId);
      const runtimeContextByThread = omitRecordKey(state.runtimeContextByThread, threadId);
      const runtimeBackgroundTasksByThread = omitRecordKey(
        state.runtimeBackgroundTasksByThread,
        threadId,
      );
      const runtimeStructuralVersionByThread = omitRecordKey(
        state.runtimeStructuralVersionByThread,
        threadId,
      );
      const runtimeCompletedTurnsByThread = omitRecordKey(
        state.runtimeCompletedTurnsByThread,
        threadId,
      );
      const lastRuntimeConfigByThreadId = omitRecordKey(
        state.lastRuntimeConfigByThreadId,
        threadId,
      );
      const pendingThreadConfigByThreadId = omitRecordKey(
        state.pendingThreadConfigByThreadId,
        threadId,
      );
      const runtimeLaunchConfigByThreadId = omitRecordKey(
        state.runtimeLaunchConfigByThreadId,
        threadId,
      );
      const threadMentionToolsAvailableByThreadId = omitRecordKey(
        state.threadMentionToolsAvailableByThreadId,
        threadId,
      );
      const crossHostThreadReadsAvailableByThreadId = omitRecordKey(
        state.crossHostThreadReadsAvailableByThreadId,
        threadId,
      );
      const lastViewedAtByThreadId = omitRecordKey(state.lastViewedAtByThreadId, threadId);
      const mcpLaunchCustomServerNamesByThreadId = omitRecordKey(
        state.mcpLaunchCustomServerNamesByThreadId,
        threadId,
      );
      const provisioningWorktreeThreadIds = omitRecordKey(
        state.provisioningWorktreeThreadIds,
        threadId,
      );
      const threadDraftContents = omitRecordKey(state.threadDraftContents, threadId);
      // The thread is gone — drop it from the keep-alive cache so its terminal
      // disposes and doesn't leak.
      const keepAlivePaneIds = removeKeepAliveId(state.keepAlivePaneIds, threadId);
      return {
        threads: nextThreads,
        threadDraftContents,
        mcpLaunchCustomServerNamesByThreadId,
        provisioningWorktreeThreadIds,
        pendingThreadLaunches: omitRecordKey(state.pendingThreadLaunches, threadId),
        pendingLaunchSegments: omitRecordKey(state.pendingLaunchSegments, threadId),
        pendingLaunchUserMessageItemIds: omitRecordKey(
          state.pendingLaunchUserMessageItemIds,
          threadId,
        ),
        runtimeItemIdsByThread,
        chatPromptAnchorIds,
        chatScrollToPromptRequests,
        runtimeItemsByIdByThread,
        runtimeRequestsByThread,
        runtimeContextByThread,
        runtimeBackgroundTasksByThread,
        runtimeStructuralVersionByThread,
        runtimeCompletedTurnsByThread,
        lastRuntimeConfigByThreadId,
        pendingThreadConfigByThreadId,
        runtimeLaunchConfigByThreadId,
        threadMentionToolsAvailableByThreadId,
        crossHostThreadReadsAvailableByThreadId,
        lastViewedAtByThreadId,
        keepAlivePaneIds,
        view: nextView,
      };
    });
    useThreadBackgroundTasksDockStore.getState().clearThread(threadId);
  },
  renameThread: (threadId, title) =>
    set((state) => ({
      threads: state.threads.map((thread) =>
        thread.id === threadId ? renameThreadRow(thread, title) : thread,
      ),
    })),
  setThreadWorkspace: (threadId, workspaceId) => {
    const thread = get().threads.find((t) => t.id === threadId);
    if (!thread || thread.workspaceId === workspaceId) return;
    set((state) => ({
      threads: state.threads.map((t) =>
        t.id === threadId ? updateThreadWorkspaceRow(t, workspaceId, new Date().toISOString()) : t,
      ),
    }));
    // A genuine move or explicit unfile is client-owned for paired Home
    // threads; persist it outside the set callback, after the row changed.
    pinRemoteHomeThreadWorkspace(thread, workspaceId);
  },
  setThreadWorktree: (threadId, worktreePath, worktreeBranch, options) =>
    set((state) => ({
      threads: state.threads.map((thread) =>
        thread.id === threadId
          ? updateThreadWorktreeRow(thread, worktreePath, worktreeBranch, new Date().toISOString())
          : thread,
      ),
      provisioningWorktreeThreadIds: options?.preserveProvisioning
        ? state.provisioningWorktreeThreadIds
        : omitRecordKey(state.provisioningWorktreeThreadIds, threadId),
    })),
  finishWorktreeProvisioning: (threadId) =>
    set((state) => {
      if (!state.provisioningWorktreeThreadIds[threadId]) return {};
      const { [threadId]: _finished, ...provisioningWorktreeThreadIds } =
        state.provisioningWorktreeThreadIds;
      return { provisioningWorktreeThreadIds };
    }),
  updateThreadConfig: (threadId, config) =>
    set((state) => {
      let changed = false;
      const pendingThreadConfigByThreadId = {
        ...state.pendingThreadConfigByThreadId,
      };
      const threads = state.threads.map((thread) => {
        if (thread.id !== threadId) return thread;
        const nextConfig = thread.presentationMode === "gui" ? config : stripPlanMode(config);
        if (isThreadConfigEqual(thread.config, nextConfig)) return thread;
        changed = true;
        const pending = recordPendingThreadConfig(
          thread,
          nextConfig,
          pendingThreadConfigByThreadId[threadId],
        );
        if (pending) pendingThreadConfigByThreadId[threadId] = pending;
        else delete pendingThreadConfigByThreadId[threadId];
        // Deliberately no `updatedAt` bump: picking a model/effort/mode in the
        // composer is not thread activity, and bumping it would reshuffle the
        // sidebar (and the relative-time label) before anything was sent. The
        // send path touches the thread on submit instead.
        return {
          ...thread,
          config: nextConfig,
        };
      });
      return changed ? { threads, pendingThreadConfigByThreadId } : {};
    }),
  markThreadConfigSubmitted: (threadId, config) => {
    let submission: ThreadConfigSubmission | undefined;
    set((state) => {
      const pending = state.pendingThreadConfigByThreadId[threadId];
      if (!pending) return {};
      const started = beginThreadConfigSubmission(pending, config);
      submission = started.submission;
      return {
        pendingThreadConfigByThreadId: {
          ...state.pendingThreadConfigByThreadId,
          [threadId]: started.pending,
        },
      };
    });
    return submission;
  },
  finishThreadConfigSubmission: (threadId, submission, restore) => {
    if (!submission) return;
    set((state) => {
      const thread = state.threads.find((row) => row.id === threadId);
      if (!thread) return {};
      const pending = state.pendingThreadConfigByThreadId[threadId];
      const remaining = finishThreadConfigSubmission(thread, pending, submission, restore);
      if (remaining === pending) return {};
      const next = { ...state.pendingThreadConfigByThreadId };
      if (remaining) next[threadId] = remaining;
      else delete next[threadId];
      const restored = restore ? preservePendingThreadConfig(thread, remaining) : thread;
      return {
        pendingThreadConfigByThreadId: next,
        ...(restored !== thread
          ? {
              threads: state.threads.map((row) => (row.id === threadId ? restored : row)),
            }
          : {}),
      };
    });
  },
  updateThreadRuntime: (threadId, input) =>
    set((state) => {
      const currentThread = state.threads.find((thread) => thread.id === threadId);
      if (
        currentThread &&
        input.agentKind !== undefined &&
        input.agentKind !== currentThread.agentKind
      ) {
        return {};
      }
      if (currentThread && input.interruptedTurn !== undefined) {
        noteThreadInterruptedTurnStated(threadId);
      }
      let changed = false;
      let turnUpdate: TurnCloseUpdate = {
        runtimeCompletedTurnsByThread: state.runtimeCompletedTurnsByThread,
      };
      // A thread in its own window stays on screen whatever this window shows.
      const isVisible =
        (state.view.kind === "thread" && state.view.panes.includes(threadId)) ||
        hasOwnWindow(threadId);
      const nowIso = new Date().toISOString();

      // Track confirmed config independently of the GUI's next-turn edits.
      const lastRuntimeConfig = state.lastRuntimeConfigByThreadId[threadId];
      const runtimeConfigChanged =
        input.config !== undefined &&
        (lastRuntimeConfig === undefined || !isThreadConfigEqual(lastRuntimeConfig, input.config));
      const nextLastRuntimeConfig = runtimeConfigChanged ? input.config : lastRuntimeConfig;
      const previousLaunchConfig = state.runtimeLaunchConfigByThreadId[threadId];
      const launchConfigChanged =
        input.launchConfig === undefined
          ? false
          : input.launchConfig === null
            ? previousLaunchConfig !== undefined
            : previousLaunchConfig === undefined ||
              !isThreadConfigEqual(previousLaunchConfig, input.launchConfig);

      const threads: Thread[] = state.threads.map((thread): Thread => {
        if (thread.id !== threadId) {
          return thread;
        }

        const row = resolveUpdatedRuntimeThread(thread, input, {
          isVisible,
          nowIso,
          pendingConfig: state.pendingThreadConfigByThreadId[threadId],
          runtimeConfigChanged,
        });
        if (!row.changed) return thread;

        turnUpdate = appendCompletedTurnIfClosed(
          { ...state, ...turnUpdate },
          thread.id,
          thread,
          row.turnTiming,
        );
        changed = true;
        return row.thread;
      });

      const retainedPending = retainPendingThreadConfigs(
        state.pendingThreadConfigByThreadId,
        threads,
      );
      const pendingConfigMapPatch =
        retainedPending !== state.pendingThreadConfigByThreadId
          ? { pendingThreadConfigByThreadId: retainedPending }
          : undefined;
      const runtimeConfigMapPatch: Pick<ThreadSlice, "lastRuntimeConfigByThreadId"> | undefined =
        runtimeConfigChanged
          ? {
              lastRuntimeConfigByThreadId: {
                ...state.lastRuntimeConfigByThreadId,
                [threadId]: nextLastRuntimeConfig!,
              },
            }
          : undefined;
      let launchConfigMapPatch: Pick<ThreadSlice, "runtimeLaunchConfigByThreadId"> | undefined;
      if (launchConfigChanged && input.launchConfig !== undefined) {
        launchConfigMapPatch =
          input.launchConfig === null
            ? {
                runtimeLaunchConfigByThreadId: Object.fromEntries(
                  Object.entries(state.runtimeLaunchConfigByThreadId).filter(
                    ([id]) => id !== threadId,
                  ),
                ),
              }
            : {
                runtimeLaunchConfigByThreadId: {
                  ...state.runtimeLaunchConfigByThreadId,
                  [threadId]: input.launchConfig,
                },
              };
      }
      const mentionToolsChanged =
        input.threadMentionToolsAvailable !== undefined &&
        state.threadMentionToolsAvailableByThreadId[threadId] !== input.threadMentionToolsAvailable;
      const mentionToolsPatch = mentionToolsChanged
        ? {
            threadMentionToolsAvailableByThreadId: {
              ...state.threadMentionToolsAvailableByThreadId,
              [threadId]: input.threadMentionToolsAvailable!,
            },
          }
        : undefined;
      const crossHostReadsPatch =
        input.crossHostThreadReadsAvailable !== undefined &&
        state.crossHostThreadReadsAvailableByThreadId[threadId] !==
          input.crossHostThreadReadsAvailable
          ? {
              crossHostThreadReadsAvailableByThreadId: {
                ...state.crossHostThreadReadsAvailableByThreadId,
                [threadId]: input.crossHostThreadReadsAvailable,
              },
            }
          : undefined;

      if (!changed) {
        if (
          !pendingConfigMapPatch &&
          !runtimeConfigMapPatch &&
          !launchConfigMapPatch &&
          !mentionToolsPatch &&
          !crossHostReadsPatch
        ) {
          return {};
        }
        return {
          ...(pendingConfigMapPatch ?? {}),
          ...(runtimeConfigMapPatch ?? {}),
          ...(launchConfigMapPatch ?? {}),
          ...(mentionToolsPatch ?? {}),
          ...(crossHostReadsPatch ?? {}),
        };
      }
      const turnsChanged =
        turnUpdate.runtimeCompletedTurnsByThread !== state.runtimeCompletedTurnsByThread;
      return {
        threads,
        ...(turnsChanged ? turnUpdate : {}),
        ...(pendingConfigMapPatch ?? {}),
        ...(runtimeConfigMapPatch ?? {}),
        ...(launchConfigMapPatch ?? {}),
        ...(mentionToolsPatch ?? {}),
        ...(crossHostReadsPatch ?? {}),
      };
    }),
  archiveThread: (threadId) =>
    set((state) => {
      const thread = state.threads.find((t) => t.id === threadId);
      if (!thread || thread.archived) return {};

      const now = new Date().toISOString();
      const threads = state.threads.map((t) => (t.id === threadId ? archiveThreadRow(t, now) : t));

      let nextView = state.view;
      if (state.view.kind === "thread") {
        nextView = removePaneFromView(state.view, threadId);
      }

      // Archived threads leave the cache so their terminal disposes.
      forgetRecentRuntimeWireInterest(threadId);
      const keepAlivePaneIds = removeKeepAliveId(state.keepAlivePaneIds, threadId);
      return { threads, view: nextView, keepAlivePaneIds };
    }),
  unarchiveThread: (threadId) =>
    set((state) => {
      const thread = state.threads.find((t) => t.id === threadId);
      if (!thread || !thread.archived) return {};

      return {
        threads: state.threads.map((t) =>
          t.id === threadId ? unarchiveThreadRow(t, new Date().toISOString()) : t,
        ),
      };
    }),
  markThreadDone: (threadId) =>
    set((state) => {
      const thread = state.threads.find((t) => t.id === threadId);
      if (!thread || thread.done) return {};

      const now = new Date().toISOString();
      const threads = state.threads.map((t) => (t.id === threadId ? markThreadDoneRow(t, now) : t));

      let nextView = state.view;
      if (state.view.kind === "thread") {
        nextView = removePaneFromView(state.view, threadId);
      }

      // A done thread leaves the pane (and soon the view), so its terminal
      // disposes; keep-alive would only retain a dead buffer.
      const keepAlivePaneIds = removeKeepAliveId(state.keepAlivePaneIds, threadId);
      return { threads, view: nextView, keepAlivePaneIds };
    }),
  unmarkThreadDone: (threadId) =>
    set((state) => {
      const thread = state.threads.find((t) => t.id === threadId);
      if (!thread || !thread.done) return {};
      return {
        threads: state.threads.map((t) => (t.id === threadId ? unmarkThreadDoneRow(t) : t)),
      };
    }),
  starThread: (threadId) =>
    set((state) => {
      const thread = state.threads.find((t) => t.id === threadId);
      if (!thread || thread.starred) return {};
      return {
        threads: state.threads.map((t) => (t.id === threadId ? setThreadStarredRow(t, true) : t)),
      };
    }),
  unstarThread: (threadId) =>
    set((state) => {
      const thread = state.threads.find((t) => t.id === threadId);
      if (!thread || !thread.starred) return {};
      return {
        threads: state.threads.map((t) => (t.id === threadId ? setThreadStarredRow(t, false) : t)),
      };
    }),
  purgeStaleArchivedThreads: (maxAgeDays) => {
    const purgedThreadIds: string[] = [];
    set((state) => {
      const cutoff = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
      const nextThreads = state.threads.filter((thread) => {
        const keep = shouldKeepThreadAfterArchiveSweep(thread, cutoff);
        if (!keep) {
          purgedThreadIds.push(thread.id);
          forgetTimelineMeasurements(thread.id);
          forgetThreadGalleryCache(thread.id);
          confirmPendingThreadInput(thread.id);
        }
        return keep;
      });
      if (nextThreads.length === state.threads.length) return {};
      const keptThreadIds = new Set(nextThreads.map((thread) => thread.id));
      return {
        threads: nextThreads,
        chatPromptAnchorIds: Object.fromEntries(
          Object.entries(state.chatPromptAnchorIds ?? {}).filter(([id]) => keptThreadIds.has(id)),
        ),
        chatScrollToPromptRequests: Object.fromEntries(
          Object.entries(state.chatScrollToPromptRequests ?? {}).filter(([id]) =>
            keptThreadIds.has(id),
          ),
        ),
      };
    });
    if (purgedThreadIds.length > 0) {
      const dockStore = useThreadBackgroundTasksDockStore.getState();
      for (const id of purgedThreadIds) dockStore.clearThread(id);
    }
  },
  archiveOldDoneThreads: (maxAgeDays) =>
    set((state) => {
      if (maxAgeDays <= 0) return {};
      const cutoff = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
      let changed = false;
      const visiblePanes =
        state.view.kind === "thread" ? new Set(state.view.panes) : new Set<string>();
      const archivedAt = new Date().toISOString();

      const threads = state.threads.map((t) => {
        if (!shouldArchiveDoneThread(t, cutoff)) return t;
        changed = true;
        return archiveDoneThreadRow(t, archivedAt);
      });

      if (!changed) return {};

      let nextView = state.view;
      if (state.view.kind === "thread") {
        for (const t of threads) {
          if (t.archived && visiblePanes.has(t.id) && nextView.kind === "thread") {
            nextView = removePaneFromView(nextView, t.id);
          }
        }
      }

      return { threads, view: nextView };
    }),
  markThreadExited: (threadId) => {
    let exitedBackgroundTasks: readonly BackgroundTask[] | undefined;
    set((state) => {
      let changed = false;
      let turnUpdate: TurnCloseUpdate = {
        runtimeCompletedTurnsByThread: state.runtimeCompletedTurnsByThread,
      };
      const nowIso = new Date().toISOString();

      const threads: Thread[] = state.threads.map((thread): Thread => {
        if (thread.id !== threadId) {
          return thread;
        }

        const row = resolveThreadExitedRow(thread, nowIso);
        if (!row.changed) return thread;

        turnUpdate = appendCompletedTurnIfClosed(
          { ...state, ...turnUpdate },
          thread.id,
          thread,
          row.turnTiming,
        );

        changed = true;
        return row.thread;
      });

      const turnsChanged =
        turnUpdate.runtimeCompletedTurnsByThread !== state.runtimeCompletedTurnsByThread;
      const { [threadId]: droppedLaunchConfig, ...runtimeLaunchConfigByThreadId } =
        state.runtimeLaunchConfigByThreadId;
      const { [threadId]: droppedMentionTools, ...threadMentionToolsAvailableByThreadId } =
        state.threadMentionToolsAvailableByThreadId;
      const { [threadId]: droppedCrossHostReads, ...crossHostThreadReadsAvailableByThreadId } =
        state.crossHostThreadReadsAvailableByThreadId;
      // Background work dies with the agent process, and a session can exit
      // without a draining `background_tasks.changed` (CLI crash, close,
      // unload) — the list must not outlive it.
      const { [threadId]: droppedBackgroundTasks, ...runtimeBackgroundTasksByThread } =
        state.runtimeBackgroundTasksByThread;
      exitedBackgroundTasks = droppedBackgroundTasks;
      const launchConfigPatch = droppedLaunchConfig ? { runtimeLaunchConfigByThreadId } : undefined;
      const mentionToolsPatch = droppedMentionTools
        ? { threadMentionToolsAvailableByThreadId }
        : undefined;
      const crossHostReadsPatch =
        droppedCrossHostReads !== undefined
          ? { crossHostThreadReadsAvailableByThreadId }
          : undefined;
      const backgroundTasksPatch = droppedBackgroundTasks
        ? { runtimeBackgroundTasksByThread }
        : undefined;
      if (!changed) {
        return {
          ...(turnsChanged ? turnUpdate : {}),
          ...(launchConfigPatch ?? {}),
          ...(mentionToolsPatch ?? {}),
          ...(crossHostReadsPatch ?? {}),
          ...(backgroundTasksPatch ?? {}),
        };
      }
      return {
        threads,
        ...(turnsChanged ? turnUpdate : {}),
        ...(launchConfigPatch ?? {}),
        ...(mentionToolsPatch ?? {}),
        ...(crossHostReadsPatch ?? {}),
        ...(backgroundTasksPatch ?? {}),
      };
    });
    if (exitedBackgroundTasks && exitedBackgroundTasks.length > 0) {
      useThreadBackgroundTasksDockStore.getState().recordFinished(
        threadId,
        exitedBackgroundTasks.map((task) => ({ task, endedBy: "exited" })),
      );
    }
  },
  touchThread: (threadId, updatedAt) =>
    set((state) => {
      const candidate = updatedAt ?? new Date().toISOString();
      let changed = false;
      const threads = state.threads.map((thread) => {
        if (thread.id !== threadId) return thread;
        const next = touchThreadRow(thread, candidate);
        if (next !== thread) changed = true;
        return next;
      });
      return changed ? { threads } : {};
    }),
  markThreadViewed: (threadId) =>
    set((state) => {
      const now = Date.now();
      if (state.lastViewedAtByThreadId[threadId] === now) return {};
      return {
        lastViewedAtByThreadId: {
          ...state.lastViewedAtByThreadId,
          [threadId]: now,
        },
      };
    }),
  markThreadsViewed: (threadIds) =>
    set((state) => {
      if (threadIds.length === 0) return {};
      const now = Date.now();
      let changed = false;
      let next = state.lastViewedAtByThreadId;
      for (const threadId of threadIds) {
        if (next[threadId] === now) continue;
        if (!changed) {
          next = { ...next };
          changed = true;
        }
        next[threadId] = now;
      }
      return changed ? { lastViewedAtByThreadId: next } : {};
    }),
  reconcileRuntimeSnapshots: (snapshots, requestedThreadIds, options) =>
    set((state) => {
      const {
        snapshotsById,
        runtimeLaunchConfigByThreadId,
        threadMentionToolsAvailableByThreadId,
        crossHostThreadReadsAvailableByThreadId,
      } = reconcileRuntimeSnapshotMaps({
        threads: state.threads,
        snapshots,
        runtimeLaunchConfigByThreadId: state.runtimeLaunchConfigByThreadId,
        threadMentionToolsAvailableByThreadId: state.threadMentionToolsAvailableByThreadId,
        crossHostThreadReadsAvailableByThreadId: state.crossHostThreadReadsAvailableByThreadId,
        ...(requestedThreadIds !== undefined ? { requestedThreadIds } : {}),
        ...(options?.preserveHostOwnedRootRows !== undefined
          ? { preserveHostOwnedRootRows: options.preserveHostOwnedRootRows }
          : {}),
      });
      let changed = false;
      let turnUpdate: TurnCloseUpdate = {
        runtimeCompletedTurnsByThread: state.runtimeCompletedTurnsByThread,
      };
      const nowIso = new Date().toISOString();

      let lastRuntimeConfigByThreadId = state.lastRuntimeConfigByThreadId;
      let runtimeConfigMapChanged = false;

      function recordRuntimeConfig(threadId: string, config: ThreadConfig): void {
        const prev = lastRuntimeConfigByThreadId[threadId];
        if (prev !== undefined && isThreadConfigEqual(prev, config)) return;
        if (!runtimeConfigMapChanged) {
          lastRuntimeConfigByThreadId = { ...lastRuntimeConfigByThreadId };
          runtimeConfigMapChanged = true;
        }
        lastRuntimeConfigByThreadId[threadId] = config;
      }

      const threads = state.threads.map((thread) => {
        const snapshot = snapshotsById.get(thread.id);

        if (snapshot) {
          if (snapshot.agentKind !== undefined && snapshot.agentKind !== thread.agentKind)
            return thread;
          const row = resolveReconciledSnapshotThread(thread, snapshot, {
            nowIso,
            pendingConfig: state.pendingThreadConfigByThreadId[thread.id],
            lastRuntimeConfig: lastRuntimeConfigByThreadId[thread.id],
          });
          if (snapshot.config !== undefined) {
            recordRuntimeConfig(thread.id, snapshot.config);
          }
          if (!row.changed) return thread;

          turnUpdate = appendCompletedTurnIfClosed(
            { ...state, ...turnUpdate },
            thread.id,
            thread,
            row.turnTiming,
          );

          changed = true;
          return row.thread;
        }

        const next = resolveThreadWithoutSnapshot(
          thread,
          requestedThreadIds,
          options?.preserveHostOwnedRootRows === true,
        );
        if (next !== thread) changed = true;
        return next;
      });

      const turnsChanged =
        turnUpdate.runtimeCompletedTurnsByThread !== state.runtimeCompletedTurnsByThread;
      const pendingConfigMapPatch = {
        pendingThreadConfigByThreadId: retainPendingThreadConfigs(
          state.pendingThreadConfigByThreadId,
          threads,
        ),
      };
      const runtimeConfigPatch = runtimeConfigMapChanged
        ? { lastRuntimeConfigByThreadId }
        : undefined;
      if (!changed) {
        return {
          ...(turnsChanged ? turnUpdate : {}),
          ...pendingConfigMapPatch,
          ...(runtimeConfigPatch ?? {}),
          runtimeLaunchConfigByThreadId,
          threadMentionToolsAvailableByThreadId,
          crossHostThreadReadsAvailableByThreadId,
        };
      }
      return {
        threads,
        ...(turnsChanged ? turnUpdate : {}),
        ...pendingConfigMapPatch,
        ...(runtimeConfigPatch ?? {}),
        runtimeLaunchConfigByThreadId,
        threadMentionToolsAvailableByThreadId,
        crossHostThreadReadsAvailableByThreadId,
      };
    }),
  reorderThreads: (sourceId, targetId, placement) =>
    set((state) => {
      const threads = reorderThreadsInProject(state.threads, sourceId, targetId, placement);

      if (threads === state.threads) {
        return {};
      }

      return { threads };
    }),
  reorderThreadsAcrossProjects: (sourceId, targetId, placement) =>
    set((state) => {
      const threads = reorderThreadsAcrossProjects(state.threads, sourceId, targetId, placement);

      if (threads === state.threads) {
        return {};
      }

      return { threads };
    }),
  reorderThreadBlock: (blockIds, targetId, placement) =>
    set((state) => {
      const threads = reorderThreadBlockInProject(state.threads, blockIds, targetId, placement);

      if (threads === state.threads) {
        return {};
      }

      return { threads };
    }),
});

export type { ThreadServerRequestId };
