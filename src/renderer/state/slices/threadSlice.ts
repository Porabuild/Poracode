import { composerDraftStorage } from "../composerDraftStorage";
import {
  type AgentInstanceId,
  type AppView,
  type SessionRef,
  type Thread,
  type ThreadAttention,
  type ThreadConfig,
  type ThreadPresentationMode,
  type ThreadRuntimeSnapshot,
  type ThreadServerRequestId,
  type ThreadStatus,
  type ThreadStatusSource,
  areAgentSlashCommandsEqual,
  isThreadConfigEqual,
} from "@/shared/contracts";
import {
  reorderThreadBlockInProject,
  reorderThreadsAcrossProjects,
  reorderThreadsInProject,
  type ReorderPlacement,
} from "../reorder";
import { useThreadFollowUpQueueStore } from "../threadFollowUpQueueStore";
import { makeThreadTitle, removePaneFromView, replacePaneInView, stripPlanMode } from "./helpers";
import {
  appendCompletedTurnIfClosed,
  deriveTurnTiming,
  type TurnCloseUpdate,
} from "./threadTurnHelpers";
import { hasOwnWindow } from "../auxiliaryThreadWindows";
import { keepAlivePatch, removeKeepAliveId } from "./paneCacheSlice";
import type { SliceCreator } from "./shared";
import { clearRuntimeStructuralChangeHint } from "../runtimeStructuralChanges";
import { forgetRecentRuntimeWireInterest } from "../rendererEventInterests";
import { forgetTimelineMeasurements } from "../timelineMeasurementCache";
import { forgetThreadGalleryCache } from "../threadGalleryCache";
import {
  carryPendingThreadInput,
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
  type PendingThreadConfig,
  type ThreadConfigSubmission,
} from "../pendingThreadConfig";

type RemoteHomeThreadIdentity = Pick<Thread, "id" | "projectId" | "remoteServerId">;

/**
 * Late-bound writer for paired remote Home thread pins. The remote-servers
 * store owns the persisted map and registers its `workspaceFilings` writer once
 * its store exists; importing that module here would pull the whole
 * remote-server/workspace store graph into this app-store slice module.
 */
let pinRemoteHomeThreadWorkspaceImpl:
  | ((thread: RemoteHomeThreadIdentity, workspaceId: string | undefined) => void)
  | undefined;

export function registerRemoteHomeThreadWorkspacePin(
  pin: (thread: RemoteHomeThreadIdentity, workspaceId: string | undefined) => void,
): void {
  pinRemoteHomeThreadWorkspaceImpl = pin;
}

function pinRemoteHomeThreadWorkspace(
  thread: RemoteHomeThreadIdentity,
  workspaceId: string | undefined,
): void {
  pinRemoteHomeThreadWorkspaceImpl?.(thread, workspaceId);
}

export interface ThreadSlice {
  /** Volatile GUI intent, retaining field revisions while dispatches are in flight. */
  pendingThreadConfigByThreadId: Record<string, PendingThreadConfig>;
  markThreadConfigSubmitted: (
    threadId: string,
    config: ThreadConfig,
  ) => ThreadConfigSubmission | undefined;
  finishThreadConfigSubmission: (
    threadId: string,
    submission: ThreadConfigSubmission | undefined,
    restore: boolean,
  ) => void;
  threads: Thread[];
  /** Optimistic local and projected-remote rows whose host launches are not authoritative yet. */
  provisioningWorktreeThreadIds: Record<string, true>;
  /**
   * Last confirmed runtime config, separate from unsubmitted GUI intent.
   * Terminal drafts retain the existing repeated-echo guard; GUI drafts use
   * pendingThreadConfigByThreadId so genuine acknowledgements remain authoritative.
   */
  lastRuntimeConfigByThreadId: Record<string, ThreadConfig>;
  /** Supervisor-owned effective launch config for active runtime-only MCP state. */
  runtimeLaunchConfigByThreadId: Record<string, ThreadConfig>;
  /** Launch-time availability for structured @thread references in each live session. */
  threadMentionToolsAvailableByThreadId: Record<string, boolean>;
  crossHostThreadReadsAvailableByThreadId: Record<string, boolean>;
  /**
   * Ephemeral timestamp (ms) of the last time each thread was visible in a
   * pane. Used by `sweepStaleThreads` so that opening an old thread resets its
   * unload clock without bumping `updatedAt` (which would reshuffle sidebar
   * sort). Not persisted — recreated as the user navigates after launch.
   */
  lastViewedAtByThreadId: Record<string, number>;
  /**
   * Names of the custom (user/project) MCP servers that were enabled when the
   * thread's current session launched. Written by the launch effect right
   * before `startThread`; shown read-only in the active composer's MCP menu.
   * Not persisted — sessions do not survive an app restart, and a resume goes
   * back through the launch effect which repopulates it.
   */
  mcpLaunchCustomServerNamesByThreadId: Record<string, readonly string[]>;
  setThreadMcpLaunchCustomServerNames: (threadId: string, names: readonly string[]) => void;
  /**
   * Ephemeral session-map reset at renderer start. `preserveHostOwnedRootRows`
   * excludes every host-owned root row (no projection marker) from the status
   * sweep: on the managed desktop those rows are the co-located server's, and
   * a renderer start must not rewrite their status (F12).
   */
  markThreadsInactiveOnLaunch: (options?: { readonly preserveHostOwnedRootRows?: boolean }) => void;
  createThread: (input: {
    threadId?: string;
    projectId: string;
    /** Workspace tag for Home threads; see {@link Thread}'s `workspaceId`. */
    workspaceId?: string;
    remoteServerId?: string;
    remoteId?: string;
    agentKind: Thread["agentKind"];
    agentInstanceId?: AgentInstanceId;
    config: ThreadConfig;
    prompt: string;
    /** Explicit title; defaults to a prompt-derived one when omitted. */
    title?: string;
    worktreePath?: string;
    worktreeBranch?: string;
    worktreeProvisioning?: boolean;
    /**
     * Internal: this producer persists the row through its own host intent and
     * must not be marked as a pending managed-root create+launch (experiment
     * candidates; see `rootCreateIntent.ts`).
     */
    suppressHostCreateIntent?: boolean;
    groupId?: string;
    groupName?: string;
    replacePaneId?: string;
    presentationMode?: ThreadPresentationMode;
    /** `false` adds the row without switching the active view to it (orchestrator-created children). */
    focus?: boolean;
    /** Orchestrator thread that created this one (metadata only). */
    parentThreadId?: string;
  }) => Thread;
  deleteThread: (threadId: string) => void;
  renameThread: (threadId: string, title: string) => void;
  /** Re-file a Home thread into a workspace; `undefined` = visible in every workspace. */
  setThreadWorkspace: (threadId: string, workspaceId: string | undefined) => void;
  setThreadWorktree: (
    threadId: string,
    worktreePath: string,
    worktreeBranch?: string,
    options?: { preserveProvisioning?: boolean },
  ) => void;
  finishWorktreeProvisioning: (threadId: string) => void;
  updateThreadConfig: (threadId: string, config: ThreadConfig) => void;
  updateThreadRuntime: (
    threadId: string,
    input: {
      status: ThreadStatus;
      attention: ThreadAttention;
      /**
       * Provider that owns the emitting session. When it disagrees with the
       * thread's current provider the update is a straggler from a session the
       * thread has already been switched away from, so its `sessionRef` is
       * dropped rather than merged. Absent on updates with no session behind
       * them (and from hosts predating the field), which stay unfiltered.
       */
      agentKind?: string;
      config?: ThreadConfig;
      /** Undefined preserves the current snapshot; null clears an authoritative snapshot. */
      launchConfig?: ThreadConfig | null;
      threadMentionToolsAvailable?: boolean;
      crossHostThreadReadsAvailable?: boolean;
      sessionRef?: SessionRef;
      slashCommands?: Thread["slashCommands"];
      sessionConfigOptions?: Thread["sessionConfigOptions"];
      canResumeWithConfig: boolean;
      threadStatusSource?: ThreadStatusSource;
      forceCloseActiveTurn?: boolean;
      errorMessage?: string;
      /** Null clears a cut-off turn; undefined keeps it until a turn starts. */
      interruptedTurn?: Thread["interruptedTurn"] | null;
      /** Host-authoritative last-activity timestamp when emitted/persisted. */
      updatedAt?: string;
    },
  ) => void;
  /**
   * Reassign a live thread to a different provider in place, keeping its id,
   * title, and transcript. Unlike `updateThreadRuntime` this deliberately
   * clears `sessionRef`: the monotonic merge there can only ever adopt a newer
   * ref, and shipping the old provider's session id to the new adapter would
   * make it try to resume a session that is not its own.
   */
  applyProviderSwitch: (
    threadId: string,
    input: {
      agentKind: string;
      agentInstanceId?: string;
      config: ThreadConfig;
      presentationMode: ThreadPresentationMode;
    },
  ) => void;
  archiveThread: (threadId: string) => void;
  unarchiveThread: (threadId: string) => void;
  markThreadDone: (threadId: string) => void;
  unmarkThreadDone: (threadId: string) => void;
  starThread: (threadId: string) => void;
  unstarThread: (threadId: string) => void;
  purgeStaleArchivedThreads: (maxAgeDays: number) => void;
  archiveOldDoneThreads: (maxAgeDays: number) => void;
  markThreadExited: (threadId: string) => void;
  touchThread: (threadId: string, updatedAt?: string) => void;
  markThreadViewed: (threadId: string) => void;
  markThreadsViewed: (threadIds: readonly string[]) => void;
  reconcileRuntimeSnapshots: (
    snapshots: ThreadRuntimeSnapshot[],
    requestedThreadIds?: ReadonlySet<string>,
    options?: { readonly preserveHostOwnedRootRows?: boolean },
  ) => void;
  reorderThreads: (sourceId: string, targetId: string, placement: ReorderPlacement) => void;
  /** Like `reorderThreads`, but the target may belong to another project (flat sidebar list). */
  reorderThreadsAcrossProjects: (
    sourceId: string,
    targetId: string,
    placement: ReorderPlacement,
  ) => void;
  reorderThreadBlock: (blockIds: string[], targetId: string, placement: ReorderPlacement) => void;
}

export function normalizeRuntimeSnapshotLaunchConfig<T extends ThreadRuntimeSnapshot>(
  snapshot: T,
): Omit<T, "launchConfig"> & { launchConfig: ThreadConfig | null } {
  return { ...snapshot, launchConfig: snapshot.launchConfig ?? null };
}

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

      // Server-owned rows keep the host's status: the host normalizes live
      // rows at boot and owns every later transition. A renderer startup must
      // never rewrite a projected remote row, a server-sourced row, or (on the
      // managed desktop) an unprojected root row — terminal root rows carry no
      // `threadStatusSource` marker, and their live state belongs to the host.
      const preserveHostOwnedRootRows = options?.preserveHostOwnedRootRows === true;
      const threads = state.threads.map((thread) => {
        const isHostOwnedRootRow = preserveHostOwnedRootRows && thread.remoteServerId === undefined;
        if (
          thread.remoteServerId !== undefined ||
          thread.threadStatusSource === "server" ||
          isHostOwnedRootRow
        ) {
          return thread;
        }
        if (thread.status === "inactive" || thread.status === "error") {
          return thread;
        }

        changed = true;
        return {
          ...thread,
          status: "inactive" as ThreadStatus,
          attention: "none" as ThreadAttention,
        };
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
  applyProviderSwitch: (threadId, input) =>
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
          status: "launching" as ThreadStatus,
          attention: "none" as ThreadAttention,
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
    }),
  deleteThread: (threadId) =>
    set((state) => {
      composerDraftStorage()?.remove("thread", threadId);
      clearRuntimeStructuralChangeHint(threadId);
      forgetRecentRuntimeWireInterest(threadId);
      forgetTimelineMeasurements(threadId);
      forgetThreadGalleryCache(threadId);
      confirmPendingThreadInput(threadId);
      retirePendingProviderSwitch(threadId);
      const nextThreads = state.threads.filter((thread) => thread.id !== threadId);
      const chatPromptAnchorIds = Object.fromEntries(
        Object.entries(state.chatPromptAnchorIds).filter(([id]) => id !== threadId),
      );

      if (nextThreads.length === state.threads.length) {
        return { chatPromptAnchorIds };
      }

      useThreadFollowUpQueueStore.getState().setQueue(threadId, null);

      let nextView = state.view;
      if (state.view.kind === "thread") {
        nextView = removePaneFromView(state.view, threadId);
      }

      const { [threadId]: _droppedItemIds, ...runtimeItemIdsByThread } =
        state.runtimeItemIdsByThread;
      const { [threadId]: _droppedItems, ...runtimeItemsByIdByThread } =
        state.runtimeItemsByIdByThread;
      const { [threadId]: _droppedReqs, ...runtimeRequestsByThread } =
        state.runtimeRequestsByThread;
      const { [threadId]: _droppedContext, ...runtimeContextByThread } =
        state.runtimeContextByThread;
      const { [threadId]: _droppedBackgroundTasks, ...runtimeBackgroundTasksByThread } =
        state.runtimeBackgroundTasksByThread;
      const { [threadId]: _droppedVersion, ...runtimeStructuralVersionByThread } =
        state.runtimeStructuralVersionByThread;
      const { [threadId]: _droppedTurns, ...runtimeCompletedTurnsByThread } =
        state.runtimeCompletedTurnsByThread;
      const { [threadId]: _droppedRuntimeConfig, ...lastRuntimeConfigByThreadId } =
        state.lastRuntimeConfigByThreadId;
      const { [threadId]: _droppedPendingConfig, ...pendingThreadConfigByThreadId } =
        state.pendingThreadConfigByThreadId;
      const { [threadId]: _droppedLaunchConfig, ...runtimeLaunchConfigByThreadId } =
        state.runtimeLaunchConfigByThreadId;
      const { [threadId]: _droppedMentionTools, ...threadMentionToolsAvailableByThreadId } =
        state.threadMentionToolsAvailableByThreadId;
      const { [threadId]: _droppedCrossHostReads, ...crossHostThreadReadsAvailableByThreadId } =
        state.crossHostThreadReadsAvailableByThreadId;
      const { [threadId]: _droppedLastViewed, ...lastViewedAtByThreadId } =
        state.lastViewedAtByThreadId;
      const { [threadId]: _droppedMcpLaunch, ...mcpLaunchCustomServerNamesByThreadId } =
        state.mcpLaunchCustomServerNamesByThreadId;
      const { [threadId]: _droppedProvisioning, ...provisioningWorktreeThreadIds } =
        state.provisioningWorktreeThreadIds;
      const { [threadId]: _droppedThreadDraft, ...threadDraftContents } = state.threadDraftContents;
      // The thread is gone — drop it from the keep-alive cache so its terminal
      // disposes and doesn't leak.
      const keepAlivePaneIds = removeKeepAliveId(state.keepAlivePaneIds, threadId);
      return {
        threads: nextThreads,
        threadDraftContents,
        mcpLaunchCustomServerNamesByThreadId,
        provisioningWorktreeThreadIds,
        pendingThreadLaunches: Object.fromEntries(
          Object.entries(state.pendingThreadLaunches).filter(([id]) => id !== threadId),
        ),
        pendingLaunchSegments: Object.fromEntries(
          Object.entries(state.pendingLaunchSegments).filter(([id]) => id !== threadId),
        ),
        pendingLaunchUserMessageItemIds: Object.fromEntries(
          Object.entries(state.pendingLaunchUserMessageItemIds).filter(([id]) => id !== threadId),
        ),
        runtimeItemIdsByThread,
        chatPromptAnchorIds,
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
    }),
  renameThread: (threadId, title) =>
    set((state) => ({
      threads: state.threads.map((thread) =>
        thread.id === threadId ? { ...thread, title } : thread,
      ),
    })),
  setThreadWorkspace: (threadId, workspaceId) => {
    const thread = get().threads.find((t) => t.id === threadId);
    if (!thread || thread.workspaceId === workspaceId) return;
    set((state) => ({
      threads: state.threads.map((t) => {
        if (t.id !== threadId) return t;
        const { workspaceId: _dropped, ...rest } = t;
        return {
          ...rest,
          ...(workspaceId ? { workspaceId } : {}),
          updatedAt: new Date().toISOString(),
        };
      }),
    }));
    // A genuine move or explicit unfile is client-owned for paired Home
    // threads; persist it outside the set callback, after the row changed.
    pinRemoteHomeThreadWorkspace(thread, workspaceId);
  },
  setThreadWorktree: (threadId, worktreePath, worktreeBranch, options) =>
    set((state) => {
      const { [threadId]: _droppedProvisioning, ...provisioningWorktreeThreadIds } =
        state.provisioningWorktreeThreadIds;
      return {
        threads: state.threads.map((thread) =>
          thread.id === threadId
            ? {
                ...thread,
                worktreePath,
                ...(worktreeBranch ? { worktreeBranch } : {}),
                updatedAt: new Date().toISOString(),
              }
            : thread,
        ),
        provisioningWorktreeThreadIds: options?.preserveProvisioning
          ? state.provisioningWorktreeThreadIds
          : provisioningWorktreeThreadIds,
      };
    }),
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
      const pendingThreadConfigByThreadId = { ...state.pendingThreadConfigByThreadId };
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
          ? { threads: state.threads.map((row) => (row.id === threadId ? restored : row)) }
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

        let effectiveStatus = input.status;
        let effectiveAttention = input.attention;
        if (input.status === "idle" && !input.forceCloseActiveTurn) {
          const pending = carryPendingThreadInput(thread, {
            ...thread,
            status: input.status,
            attention: input.attention,
          });
          effectiveStatus = pending.status;
          effectiveAttention = pending.attention;
        }
        if (
          effectiveStatus === "idle" &&
          (thread.status === "working" || thread.status === "finished") &&
          !isVisible
        ) {
          effectiveStatus = "finished";
        }

        const sessionRefChanged =
          input.sessionRef !== undefined &&
          (thread.sessionRef?.providerSessionId !== input.sessionRef.providerSessionId ||
            thread.sessionRef?.executionIdentity !== input.sessionRef.executionIdentity);
        const nextSessionRef =
          input.sessionRef && sessionRefChanged ? input.sessionRef : thread.sessionRef;

        const statusSourceMatch =
          input.threadStatusSource === undefined ||
          thread.threadStatusSource === input.threadStatusSource;

        const configFromRuntime =
          thread.presentationMode === "gui" || runtimeConfigChanged ? input.config : undefined;
        const reportedConfig = configFromRuntime ?? thread.config;
        const nextConfig =
          thread.presentationMode === "gui"
            ? preservePendingThreadConfig(
                {
                  ...thread,
                  config: reportedConfig,
                  ...(input.sessionConfigOptions !== undefined
                    ? { sessionConfigOptions: input.sessionConfigOptions }
                    : {}),
                },
                state.pendingThreadConfigByThreadId[threadId],
              ).config
            : stripPlanMode(reportedConfig);
        const nextTurnTiming = deriveTurnTiming(thread, effectiveStatus, {
          enteredLiveAt: nowIso,
          nowIso,
        });
        const slashCommandsChanged =
          input.slashCommands !== undefined &&
          !areAgentSlashCommandsEqual(thread.slashCommands, input.slashCommands);
        const sessionConfigOptionsChanged =
          input.sessionConfigOptions !== undefined &&
          JSON.stringify(thread.sessionConfigOptions) !==
            JSON.stringify(input.sessionConfigOptions);
        // Implicit unmark only on a real turn start (same predicate as updatedAt),
        // not on working rebroadcasts after the user marks done mid-turn.
        const turnStarted = input.status === "working" && thread.status !== "working";
        const activityClearsDone = turnStarted && thread.done;
        const nextUpdatedAt =
          input.updatedAt !== undefined && (turnStarted || input.status === "working")
            ? input.updatedAt
            : turnStarted && nowIso > thread.updatedAt
              ? nowIso
              : thread.updatedAt;
        const updatedAtChanged = nextUpdatedAt !== thread.updatedAt;
        const nextInterruptedTurn =
          input.interruptedTurn !== undefined
            ? (input.interruptedTurn ?? undefined)
            : turnStarted
              ? undefined
              : thread.interruptedTurn;
        const nextErrorMessage = input.errorMessage ?? thread.errorMessage;

        if (
          thread.status === effectiveStatus &&
          thread.attention === effectiveAttention &&
          isThreadConfigEqual(thread.config, nextConfig) &&
          thread.canResumeWithConfig === input.canResumeWithConfig &&
          statusSourceMatch &&
          !slashCommandsChanged &&
          !sessionConfigOptionsChanged &&
          !sessionRefChanged &&
          !updatedAtChanged &&
          thread.activeTurnStartedAt === nextTurnTiming.activeTurnStartedAt &&
          thread.lastTurnStartedAt === nextTurnTiming.lastTurnStartedAt &&
          thread.lastTurnEndedAt === nextTurnTiming.lastTurnEndedAt &&
          thread.interruptedTurn === nextInterruptedTurn &&
          (effectiveStatus === "error"
            ? input.errorMessage === undefined || thread.errorMessage === input.errorMessage
            : thread.errorMessage === undefined)
        ) {
          return thread;
        }

        turnUpdate = appendCompletedTurnIfClosed(
          { ...state, ...turnUpdate },
          thread.id,
          thread,
          nextTurnTiming,
        );

        changed = true;
        const threadWithoutErrorMessage = { ...thread };
        delete threadWithoutErrorMessage.errorMessage;
        return {
          ...threadWithoutErrorMessage,
          status: effectiveStatus,
          attention: effectiveAttention,
          config: nextConfig,
          canResumeWithConfig: input.canResumeWithConfig,
          ...(input.threadStatusSource !== undefined
            ? { threadStatusSource: input.threadStatusSource }
            : {}),
          ...(nextSessionRef ? { sessionRef: nextSessionRef } : {}),
          ...(input.slashCommands !== undefined ? { slashCommands: input.slashCommands } : {}),
          ...(input.sessionConfigOptions !== undefined
            ? { sessionConfigOptions: input.sessionConfigOptions }
            : {}),
          ...(nextInterruptedTurn !== thread.interruptedTurn
            ? { interruptedTurn: nextInterruptedTurn }
            : {}),
          ...(effectiveStatus === "error" && nextErrorMessage !== undefined
            ? { errorMessage: nextErrorMessage }
            : {}),
          ...(updatedAtChanged ? { updatedAt: nextUpdatedAt } : {}),
          ...(activityClearsDone ? { done: false, doneAt: undefined } : {}),
          ...nextTurnTiming,
        };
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
      const threads = state.threads.map((t) =>
        t.id === threadId ? { ...t, archived: true, archivedAt: now, updatedAt: now } : t,
      );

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
          t.id === threadId
            ? { ...t, archived: false, archivedAt: undefined, updatedAt: new Date().toISOString() }
            : t,
        ),
      };
    }),
  markThreadDone: (threadId) =>
    set((state) => {
      const thread = state.threads.find((t) => t.id === threadId);
      if (!thread || thread.done) return {};

      const now = new Date().toISOString();
      const threads = state.threads.map((t) =>
        t.id === threadId ? { ...t, done: true, doneAt: now, starred: false } : t,
      );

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
        threads: state.threads.map((t) =>
          t.id === threadId ? { ...t, done: false, doneAt: undefined } : t,
        ),
      };
    }),
  starThread: (threadId) =>
    set((state) => {
      const thread = state.threads.find((t) => t.id === threadId);
      if (!thread || thread.starred) return {};
      return {
        threads: state.threads.map((t) => (t.id === threadId ? { ...t, starred: true } : t)),
      };
    }),
  unstarThread: (threadId) =>
    set((state) => {
      const thread = state.threads.find((t) => t.id === threadId);
      if (!thread || !thread.starred) return {};
      return {
        threads: state.threads.map((t) => (t.id === threadId ? { ...t, starred: false } : t)),
      };
    }),
  purgeStaleArchivedThreads: (maxAgeDays) =>
    set((state) => {
      const cutoff = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
      const nextThreads = state.threads.filter((thread) => {
        const keep =
          !thread.archived || new Date(thread.archivedAt ?? thread.updatedAt).getTime() > cutoff;
        if (!keep) {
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
          Object.entries(state.chatPromptAnchorIds).filter(([id]) => keptThreadIds.has(id)),
        ),
      };
    }),
  archiveOldDoneThreads: (maxAgeDays) =>
    set((state) => {
      if (maxAgeDays <= 0) return {};
      const cutoff = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
      let changed = false;
      const visiblePanes =
        state.view.kind === "thread" ? new Set(state.view.panes) : new Set<string>();
      const archivedAt = new Date().toISOString();

      const threads = state.threads.map((t) => {
        if (!t.done || t.archived || t.starred) return t;
        if (new Date(t.doneAt ?? t.updatedAt).getTime() > cutoff) return t;
        changed = true;
        return { ...t, archived: true, archivedAt };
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
  markThreadExited: (threadId) =>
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

        const nextTurnTiming = deriveTurnTiming(thread, "inactive", {
          enteredLiveAt: nowIso,
          nowIso,
        });

        if (
          thread.status === "inactive" &&
          thread.attention === "none" &&
          thread.sessionConfigOptions == null &&
          thread.activeTurnStartedAt === nextTurnTiming.activeTurnStartedAt &&
          thread.lastTurnStartedAt === nextTurnTiming.lastTurnStartedAt &&
          thread.lastTurnEndedAt === nextTurnTiming.lastTurnEndedAt
        ) {
          return thread;
        }

        turnUpdate = appendCompletedTurnIfClosed(
          { ...state, ...turnUpdate },
          thread.id,
          thread,
          nextTurnTiming,
        );

        changed = true;
        return {
          ...thread,
          status: "inactive",
          attention: "none",
          threadStatusSource: undefined,
          sessionConfigOptions: null,
          ...nextTurnTiming,
        };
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
    }),
  touchThread: (threadId, updatedAt) =>
    set((state) => {
      const candidate = updatedAt ?? new Date().toISOString();
      let changed = false;
      const threads = state.threads.map((thread) => {
        if (thread.id !== threadId) return thread;
        const nextUpdatedAt = candidate > thread.updatedAt ? candidate : thread.updatedAt;
        if (nextUpdatedAt === thread.updatedAt) return thread;
        changed = true;
        return { ...thread, updatedAt: nextUpdatedAt };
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
      const snapshotsById = new Map(snapshots.map((snapshot) => [snapshot.threadId, snapshot]));
      const retiredOwnerIds = new Set(
        snapshots
          .filter((snapshot) => {
            const thread = state.threads.find((candidate) => candidate.id === snapshot.threadId);
            return (
              thread && snapshot.agentKind !== undefined && snapshot.agentKind !== thread.agentKind
            );
          })
          .map((snapshot) => snapshot.threadId),
      );
      const acceptedSnapshots = snapshots.filter(
        (snapshot) => !retiredOwnerIds.has(snapshot.threadId),
      );
      const preserveEligibility = (id: string) => {
        if (retiredOwnerIds.has(id)) return true;
        if (snapshotsById.has(id)) return false;
        if (requestedThreadIds && !requestedThreadIds.has(id)) return true;
        const thread = state.threads.find((candidate) => candidate.id === id);
        return (
          thread !== undefined &&
          (thread.remoteServerId !== undefined ||
            thread.threadStatusSource === "server" ||
            options?.preserveHostOwnedRootRows === true)
        );
      };

      const runtimeLaunchConfigByThreadId = Object.fromEntries([
        ...Object.entries(state.runtimeLaunchConfigByThreadId).filter(([id]) =>
          retiredOwnerIds.has(id),
        ),
        ...acceptedSnapshots.flatMap((snapshot) =>
          snapshot.launchConfig ? [[snapshot.threadId, snapshot.launchConfig]] : [],
        ),
      ]);
      const threadMentionToolsAvailableByThreadId = Object.fromEntries([
        ...Object.entries(state.threadMentionToolsAvailableByThreadId).filter(([id]) =>
          preserveEligibility(id),
        ),
        ...acceptedSnapshots.flatMap((snapshot) =>
          snapshot.threadMentionToolsAvailable === undefined
            ? []
            : [[snapshot.threadId, snapshot.threadMentionToolsAvailable]],
        ),
      ]);
      const crossHostThreadReadsAvailableByThreadId = Object.fromEntries([
        ...Object.entries(state.crossHostThreadReadsAvailableByThreadId).filter(([id]) =>
          preserveEligibility(id),
        ),
        ...acceptedSnapshots.flatMap((snapshot) =>
          snapshot.crossHostThreadReadsAvailable === undefined
            ? []
            : [[snapshot.threadId, snapshot.crossHostThreadReadsAvailable]],
        ),
      ]);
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
          const runtime = carryPendingThreadInput(thread, {
            ...thread,
            status: snapshot.status,
            attention: snapshot.attention,
            canResumeWithConfig: snapshot.canResumeWithConfig,
            ...(snapshot.sessionRef ? { sessionRef: snapshot.sessionRef } : {}),
          });
          const lastRuntimeConfig = lastRuntimeConfigByThreadId[thread.id] ?? thread.config;
          const runtimeConfigChanged =
            snapshot.config !== undefined &&
            !isThreadConfigEqual(lastRuntimeConfig, snapshot.config);
          if (snapshot.config !== undefined) {
            recordRuntimeConfig(thread.id, snapshot.config);
          }
          const sessionRefChanged =
            (thread.sessionRef?.providerSessionId ?? "") !==
              (snapshot.sessionRef?.providerSessionId ?? "") ||
            (thread.sessionRef?.discoveredAt ?? "") !== (snapshot.sessionRef?.discoveredAt ?? "") ||
            thread.sessionRef?.executionIdentity !== snapshot.sessionRef?.executionIdentity;

          const configFromRuntime =
            thread.presentationMode === "gui" || runtimeConfigChanged ? snapshot.config : undefined;
          const reportedConfig = configFromRuntime ?? thread.config;
          const nextConfig =
            thread.presentationMode === "gui"
              ? preservePendingThreadConfig(
                  {
                    ...thread,
                    config: reportedConfig,
                    ...(snapshot.sessionConfigOptions !== undefined
                      ? { sessionConfigOptions: snapshot.sessionConfigOptions }
                      : {}),
                  },
                  state.pendingThreadConfigByThreadId[thread.id],
                ).config
              : stripPlanMode(reportedConfig);
          const nextTurnTiming = deriveTurnTiming(thread, runtime.status, {
            enteredLiveAt: thread.activeTurnStartedAt ?? thread.updatedAt ?? nowIso,
            nowIso,
          });
          const slashCommandsChanged = !areAgentSlashCommandsEqual(
            thread.slashCommands,
            snapshot.slashCommands,
          );

          const sessionConfigOptionsChanged =
            snapshot.sessionConfigOptions !== undefined &&
            JSON.stringify(thread.sessionConfigOptions) !==
              JSON.stringify(snapshot.sessionConfigOptions);
          const nextErrorMessage =
            runtime.status === "error" ? (snapshot.errorMessage ?? thread.errorMessage) : undefined;

          if (
            thread.status === runtime.status &&
            thread.attention === runtime.attention &&
            isThreadConfigEqual(thread.config, nextConfig) &&
            thread.canResumeWithConfig === snapshot.canResumeWithConfig &&
            thread.threadStatusSource === snapshot.threadStatusSource &&
            (runtime.status === "error"
              ? snapshot.errorMessage === undefined || thread.errorMessage === snapshot.errorMessage
              : thread.errorMessage === undefined) &&
            thread.activeTurnStartedAt === nextTurnTiming.activeTurnStartedAt &&
            thread.lastTurnStartedAt === nextTurnTiming.lastTurnStartedAt &&
            thread.lastTurnEndedAt === nextTurnTiming.lastTurnEndedAt &&
            !slashCommandsChanged &&
            !sessionConfigOptionsChanged &&
            !sessionRefChanged
          ) {
            return thread;
          }

          turnUpdate = appendCompletedTurnIfClosed(
            { ...state, ...turnUpdate },
            thread.id,
            thread,
            nextTurnTiming,
          );

          changed = true;
          const threadWithoutErrorMessage = { ...thread };
          delete threadWithoutErrorMessage.errorMessage;
          return {
            ...threadWithoutErrorMessage,
            status: runtime.status,
            attention: runtime.attention,
            config: nextConfig,
            canResumeWithConfig: snapshot.canResumeWithConfig,
            ...(snapshot.threadStatusSource !== undefined
              ? { threadStatusSource: snapshot.threadStatusSource }
              : {}),
            ...(runtime.status === "error" && nextErrorMessage !== undefined
              ? { errorMessage: nextErrorMessage }
              : {}),
            ...(snapshot.sessionRef ? { sessionRef: snapshot.sessionRef } : {}),
            ...(snapshot.slashCommands !== undefined
              ? { slashCommands: snapshot.slashCommands }
              : {}),
            ...(snapshot.sessionConfigOptions !== undefined
              ? { sessionConfigOptions: snapshot.sessionConfigOptions }
              : {}),
            ...nextTurnTiming,
          };
        }

        if (
          thread.remoteServerId !== undefined ||
          thread.threadStatusSource === "server" ||
          (options?.preserveHostOwnedRootRows === true && thread.remoteServerId === undefined) ||
          (requestedThreadIds !== undefined && !requestedThreadIds.has(thread.id)) ||
          thread.status === "launching" ||
          ((thread.status === "inactive" || thread.status === "error") &&
            thread.sessionConfigOptions == null)
        ) {
          return thread;
        }

        changed = true;
        if (thread.status === "inactive" || thread.status === "error") {
          return { ...thread, sessionConfigOptions: null };
        }
        return carryPendingThreadInput(thread, {
          ...thread,
          status: "inactive" as ThreadStatus,
          attention: "none" as ThreadAttention,
          sessionConfigOptions: null,
        });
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
