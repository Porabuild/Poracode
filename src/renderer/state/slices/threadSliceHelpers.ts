import {
  type AgentInstanceId,
  type SessionRef,
  type Thread,
  type ThreadAttention,
  type ThreadConfig,
  type ThreadPresentationMode,
  type ThreadRuntimeSnapshot,
  type ThreadStatus,
  type ThreadStatusSource,
  areAgentSlashCommandsEqual,
  isThreadConfigEqual,
} from "@/shared/contracts";
import type { ReorderPlacement } from "../reorder";
import { carryPendingThreadInput } from "../pendingThreadInput";
import {
  preservePendingThreadConfig,
  type PendingThreadConfig,
  type ThreadConfigSubmission,
} from "../pendingThreadConfig";
import { stripPlanMode } from "./helpers";
import { deriveTurnTiming } from "./threadTurnHelpers";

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
  updateThreadRuntime: (threadId: string, input: ThreadRuntimeUpdate) => void;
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

export interface ThreadRuntimeUpdate {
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
}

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

export function pinRemoteHomeThreadWorkspace(
  thread: RemoteHomeThreadIdentity,
  workspaceId: string | undefined,
): void {
  pinRemoteHomeThreadWorkspaceImpl?.(thread, workspaceId);
}

export function normalizeRuntimeSnapshotLaunchConfig<T extends ThreadRuntimeSnapshot>(
  snapshot: T,
): Omit<T, "launchConfig"> & { launchConfig: ThreadConfig | null } {
  return { ...snapshot, launchConfig: snapshot.launchConfig ?? null };
}

/**
 * Returns a copy of `record` without `key`, mirroring destructuring rest: the
 * result is always a fresh object so callers can use identity changes as a
 * cheap "map changed" signal.
 */
export function omitRecordKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  const { [key]: _dropped, ...rest } = record;
  return rest;
}

/**
 * Normalizes one renderer-visible row at renderer start. Server-owned rows
 * keep the host's status: the host normalizes live rows at boot and owns every
 * later transition. A renderer startup must never rewrite a projected remote
 * row, a server-sourced row, or (on the managed desktop) an unprojected root
 * row — terminal root rows carry no `threadStatusSource` marker, and their live
 * state belongs to the host. Returns the same row when no rewrite applies.
 */
export function markThreadInactiveOnLaunch(
  thread: Thread,
  preserveHostOwnedRootRows: boolean,
): Thread {
  const isHostOwnedRootRow = preserveHostOwnedRootRows && thread.remoteServerId === undefined;
  if (
    thread.remoteServerId !== undefined ||
    thread.threadStatusSource === "server" ||
    isHostOwnedRootRow ||
    thread.status === "inactive" ||
    thread.status === "error"
  ) {
    return thread;
  }
  return {
    ...thread,
    status: "inactive",
    attention: "none",
  };
}

/**
 * Applies pending-input carry-over and the off-screen "idle means finished"
 * rule to a runtime status update. Pure: the caller decides whether the row
 * actually changes.
 */
export function resolveRuntimeStatusAndAttention(
  thread: Thread,
  update: Pick<ThreadRuntimeUpdate, "status" | "attention" | "forceCloseActiveTurn">,
  isVisible: boolean,
): Pick<Thread, "status" | "attention"> {
  let status = update.status;
  let attention = update.attention;
  if (update.status === "idle" && !update.forceCloseActiveTurn) {
    const pending = carryPendingThreadInput(thread, {
      ...thread,
      status: update.status,
      attention: update.attention,
    });
    status = pending.status;
    attention = pending.attention;
  }
  if (
    status === "idle" &&
    (thread.status === "working" || thread.status === "finished") &&
    !isVisible
  ) {
    status = "finished";
  }
  return { status, attention };
}

export type ThreadTurnTiming = Pick<
  Thread,
  "activeTurnStartedAt" | "lastTurnStartedAt" | "lastTurnEndedAt"
>;

export interface ResolvedRuntimeThreadRow {
  thread: Thread;
  changed: boolean;
  turnTiming: ThreadTurnTiming;
}

/**
 * Builds the next row for `updateThreadRuntime`. The caller still owns the
 * turn-close bookkeeping and the runtime-config bookkeeping maps because both
 * live in the slice state; this helper only derives the row and whether it
 * differs.
 */
export function resolveUpdatedRuntimeThread(
  thread: Thread,
  update: ThreadRuntimeUpdate,
  options: {
    isVisible: boolean;
    nowIso: string;
    pendingConfig: PendingThreadConfig | undefined;
    runtimeConfigChanged: boolean;
  },
): ResolvedRuntimeThreadRow {
  const { status: effectiveStatus, attention: effectiveAttention } =
    resolveRuntimeStatusAndAttention(thread, update, options.isVisible);

  const sessionRefChanged =
    update.sessionRef !== undefined &&
    (thread.sessionRef?.providerSessionId !== update.sessionRef.providerSessionId ||
      thread.sessionRef?.executionIdentity !== update.sessionRef.executionIdentity);
  const nextSessionRef =
    update.sessionRef && sessionRefChanged ? update.sessionRef : thread.sessionRef;

  const statusSourceMatch =
    update.threadStatusSource === undefined ||
    thread.threadStatusSource === update.threadStatusSource;

  const configFromRuntime =
    thread.presentationMode === "gui" || options.runtimeConfigChanged ? update.config : undefined;
  const reportedConfig = configFromRuntime ?? thread.config;
  const nextConfig =
    thread.presentationMode === "gui"
      ? preservePendingThreadConfig(
          {
            ...thread,
            config: reportedConfig,
            ...(update.sessionConfigOptions !== undefined
              ? { sessionConfigOptions: update.sessionConfigOptions }
              : {}),
          },
          options.pendingConfig,
        ).config
      : stripPlanMode(reportedConfig);
  const nextTurnTiming = deriveTurnTiming(thread, effectiveStatus, {
    enteredLiveAt: options.nowIso,
    nowIso: options.nowIso,
  });
  const slashCommandsChanged =
    update.slashCommands !== undefined &&
    !areAgentSlashCommandsEqual(thread.slashCommands, update.slashCommands);
  const sessionConfigOptionsChanged =
    update.sessionConfigOptions !== undefined &&
    JSON.stringify(thread.sessionConfigOptions) !== JSON.stringify(update.sessionConfigOptions);
  // Implicit unmark only on a real turn start (same predicate as updatedAt),
  // not on working rebroadcasts after the user marks done mid-turn.
  const turnStarted = update.status === "working" && thread.status !== "working";
  const activityClearsDone = turnStarted && thread.done;
  const nextUpdatedAt =
    update.updatedAt !== undefined && (turnStarted || update.status === "working")
      ? update.updatedAt
      : turnStarted && options.nowIso > thread.updatedAt
        ? options.nowIso
        : thread.updatedAt;
  const updatedAtChanged = nextUpdatedAt !== thread.updatedAt;
  const nextInterruptedTurn =
    update.interruptedTurn !== undefined
      ? (update.interruptedTurn ?? undefined)
      : turnStarted
        ? undefined
        : thread.interruptedTurn;
  const nextErrorMessage = update.errorMessage ?? thread.errorMessage;

  if (
    thread.status === effectiveStatus &&
    thread.attention === effectiveAttention &&
    isThreadConfigEqual(thread.config, nextConfig) &&
    thread.canResumeWithConfig === update.canResumeWithConfig &&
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
      ? update.errorMessage === undefined || thread.errorMessage === update.errorMessage
      : thread.errorMessage === undefined)
  ) {
    return { thread, changed: false, turnTiming: nextTurnTiming };
  }

  const threadWithoutErrorMessage = { ...thread };
  delete threadWithoutErrorMessage.errorMessage;
  return {
    thread: {
      ...threadWithoutErrorMessage,
      status: effectiveStatus,
      attention: effectiveAttention,
      config: nextConfig,
      canResumeWithConfig: update.canResumeWithConfig,
      ...(update.threadStatusSource !== undefined
        ? { threadStatusSource: update.threadStatusSource }
        : {}),
      ...(nextSessionRef ? { sessionRef: nextSessionRef } : {}),
      ...(update.slashCommands !== undefined ? { slashCommands: update.slashCommands } : {}),
      ...(update.sessionConfigOptions !== undefined
        ? { sessionConfigOptions: update.sessionConfigOptions }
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
    },
    changed: true,
    turnTiming: nextTurnTiming,
  };
}

export interface RuntimeSnapshotMaps {
  snapshotsById: Map<string, ThreadRuntimeSnapshot>;
  retiredOwnerIds: Set<string>;
  acceptedSnapshots: ThreadRuntimeSnapshot[];
  runtimeLaunchConfigByThreadId: Record<string, ThreadConfig>;
  threadMentionToolsAvailableByThreadId: Record<string, boolean>;
  crossHostThreadReadsAvailableByThreadId: Record<string, boolean>;
}

/**
 * Rebuilds the launch-config and availability maps from a runtime snapshot
 * batch. Owner-mismatched snapshots stay retired so a straggler cannot
 * resurrect a session the thread has switched away from.
 */
export function reconcileRuntimeSnapshotMaps(input: {
  threads: readonly Thread[];
  snapshots: readonly ThreadRuntimeSnapshot[];
  runtimeLaunchConfigByThreadId: Record<string, ThreadConfig>;
  threadMentionToolsAvailableByThreadId: Record<string, boolean>;
  crossHostThreadReadsAvailableByThreadId: Record<string, boolean>;
  requestedThreadIds?: ReadonlySet<string>;
  preserveHostOwnedRootRows?: boolean;
}): RuntimeSnapshotMaps {
  const snapshotsById = new Map(input.snapshots.map((snapshot) => [snapshot.threadId, snapshot]));
  const retiredOwnerIds = new Set(
    input.snapshots
      .filter((snapshot) => {
        const thread = input.threads.find((candidate) => candidate.id === snapshot.threadId);
        return (
          thread && snapshot.agentKind !== undefined && snapshot.agentKind !== thread.agentKind
        );
      })
      .map((snapshot) => snapshot.threadId),
  );
  const acceptedSnapshots = input.snapshots.filter(
    (snapshot) => !retiredOwnerIds.has(snapshot.threadId),
  );
  const preserveEligibility = (id: string) => {
    if (retiredOwnerIds.has(id)) return true;
    if (snapshotsById.has(id)) return false;
    if (input.requestedThreadIds && !input.requestedThreadIds.has(id)) return true;
    const thread = input.threads.find((candidate) => candidate.id === id);
    return (
      thread !== undefined &&
      (thread.remoteServerId !== undefined ||
        thread.threadStatusSource === "server" ||
        input.preserveHostOwnedRootRows === true)
    );
  };

  const runtimeLaunchConfigByThreadId = Object.fromEntries([
    ...Object.entries(input.runtimeLaunchConfigByThreadId).filter(([id]) =>
      retiredOwnerIds.has(id),
    ),
    ...acceptedSnapshots.flatMap((snapshot) =>
      snapshot.launchConfig ? [[snapshot.threadId, snapshot.launchConfig]] : [],
    ),
  ]);
  const threadMentionToolsAvailableByThreadId = Object.fromEntries([
    ...Object.entries(input.threadMentionToolsAvailableByThreadId).filter(([id]) =>
      preserveEligibility(id),
    ),
    ...acceptedSnapshots.flatMap((snapshot) =>
      snapshot.threadMentionToolsAvailable === undefined
        ? []
        : [[snapshot.threadId, snapshot.threadMentionToolsAvailable]],
    ),
  ]);
  const crossHostThreadReadsAvailableByThreadId = Object.fromEntries([
    ...Object.entries(input.crossHostThreadReadsAvailableByThreadId).filter(([id]) =>
      preserveEligibility(id),
    ),
    ...acceptedSnapshots.flatMap((snapshot) =>
      snapshot.crossHostThreadReadsAvailable === undefined
        ? []
        : [[snapshot.threadId, snapshot.crossHostThreadReadsAvailable]],
    ),
  ]);
  return {
    snapshotsById,
    retiredOwnerIds,
    acceptedSnapshots,
    runtimeLaunchConfigByThreadId,
    threadMentionToolsAvailableByThreadId,
    crossHostThreadReadsAvailableByThreadId,
  };
}

export interface ResolvedSnapshotThreadRow {
  thread: Thread;
  changed: boolean;
  turnTiming: ThreadTurnTiming;
}

/**
 * Builds the next row for a thread that has a runtime snapshot in
 * `reconcileRuntimeSnapshots`.
 */
export function resolveReconciledSnapshotThread(
  thread: Thread,
  snapshot: ThreadRuntimeSnapshot,
  options: {
    nowIso: string;
    pendingConfig: PendingThreadConfig | undefined;
    lastRuntimeConfig: ThreadConfig | undefined;
  },
): ResolvedSnapshotThreadRow {
  const runtime = carryPendingThreadInput(thread, {
    ...thread,
    status: snapshot.status,
    attention: snapshot.attention,
    canResumeWithConfig: snapshot.canResumeWithConfig,
    ...(snapshot.sessionRef ? { sessionRef: snapshot.sessionRef } : {}),
  });
  const lastRuntimeConfig = options.lastRuntimeConfig ?? thread.config;
  const runtimeConfigChanged =
    snapshot.config !== undefined && !isThreadConfigEqual(lastRuntimeConfig, snapshot.config);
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
          options.pendingConfig,
        ).config
      : stripPlanMode(reportedConfig);
  const nextTurnTiming = deriveTurnTiming(thread, runtime.status, {
    enteredLiveAt: thread.activeTurnStartedAt ?? thread.updatedAt ?? options.nowIso,
    nowIso: options.nowIso,
  });
  const slashCommandsChanged = !areAgentSlashCommandsEqual(
    thread.slashCommands,
    snapshot.slashCommands,
  );
  const sessionConfigOptionsChanged =
    snapshot.sessionConfigOptions !== undefined &&
    JSON.stringify(thread.sessionConfigOptions) !== JSON.stringify(snapshot.sessionConfigOptions);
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
    return { thread, changed: false, turnTiming: nextTurnTiming };
  }

  const threadWithoutErrorMessage = { ...thread };
  delete threadWithoutErrorMessage.errorMessage;
  return {
    thread: {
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
      ...(snapshot.slashCommands !== undefined ? { slashCommands: snapshot.slashCommands } : {}),
      ...(snapshot.sessionConfigOptions !== undefined
        ? { sessionConfigOptions: snapshot.sessionConfigOptions }
        : {}),
      ...nextTurnTiming,
    },
    changed: true,
    turnTiming: nextTurnTiming,
  };
}

/**
 * Applies the "snapshot absent" sweep to one row. Host-owned, unrequested,
 * launching, and already-settled rows pass through untouched; everything else
 * becomes inactive for this renderer.
 */
export function resolveThreadWithoutSnapshot(
  thread: Thread,
  requestedThreadIds: ReadonlySet<string> | undefined,
  preserveHostOwnedRootRows: boolean,
): Thread {
  if (
    thread.remoteServerId !== undefined ||
    thread.threadStatusSource === "server" ||
    (preserveHostOwnedRootRows && thread.remoteServerId === undefined) ||
    (requestedThreadIds !== undefined && !requestedThreadIds.has(thread.id)) ||
    thread.status === "launching" ||
    ((thread.status === "inactive" || thread.status === "error") &&
      thread.sessionConfigOptions == null)
  ) {
    return thread;
  }
  if (thread.status === "inactive" || thread.status === "error") {
    return { ...thread, sessionConfigOptions: null };
  }
  return carryPendingThreadInput(thread, {
    ...thread,
    status: "inactive",
    attention: "none",
    sessionConfigOptions: null,
  });
}

/**
 * Builds the next row when the agent process exits. Returns the same row when
 * the exited state is already settled.
 */
export function resolveThreadExitedRow(thread: Thread, nowIso: string): ResolvedRuntimeThreadRow {
  const turnTiming = deriveTurnTiming(thread, "inactive", {
    enteredLiveAt: nowIso,
    nowIso,
  });

  if (
    thread.status === "inactive" &&
    thread.attention === "none" &&
    thread.sessionConfigOptions == null &&
    thread.activeTurnStartedAt === turnTiming.activeTurnStartedAt &&
    thread.lastTurnStartedAt === turnTiming.lastTurnStartedAt &&
    thread.lastTurnEndedAt === turnTiming.lastTurnEndedAt
  ) {
    return { thread, changed: false, turnTiming };
  }

  return {
    thread: {
      ...thread,
      status: "inactive",
      attention: "none",
      threadStatusSource: undefined,
      sessionConfigOptions: null,
      ...turnTiming,
    },
    changed: true,
    turnTiming,
  };
}

export function renameThreadRow(thread: Thread, title: string): Thread {
  return { ...thread, title };
}

export function updateThreadWorkspaceRow(
  thread: Thread,
  workspaceId: string | undefined,
  updatedAt: string,
): Thread {
  const { workspaceId: _dropped, ...rest } = thread;
  return {
    ...rest,
    ...(workspaceId ? { workspaceId } : {}),
    updatedAt,
  };
}

export function updateThreadWorktreeRow(
  thread: Thread,
  worktreePath: string,
  worktreeBranch: string | undefined,
  updatedAt: string,
): Thread {
  return {
    ...thread,
    worktreePath,
    ...(worktreeBranch ? { worktreeBranch } : {}),
    updatedAt,
  };
}

export function archiveThreadRow(thread: Thread, now: string): Thread {
  return { ...thread, archived: true, archivedAt: now, updatedAt: now };
}

export function unarchiveThreadRow(thread: Thread, updatedAt: string): Thread {
  return { ...thread, archived: false, archivedAt: undefined, updatedAt };
}

export function markThreadDoneRow(thread: Thread, now: string): Thread {
  return { ...thread, done: true, doneAt: now, starred: false };
}

export function unmarkThreadDoneRow(thread: Thread): Thread {
  return { ...thread, done: false, doneAt: undefined };
}

export function setThreadStarredRow(thread: Thread, starred: boolean): Thread {
  return { ...thread, starred };
}

/** Keeps only a forward-moving `updatedAt`; returns the same row otherwise. */
export function touchThreadRow(thread: Thread, candidate: string): Thread {
  const nextUpdatedAt = candidate > thread.updatedAt ? candidate : thread.updatedAt;
  if (nextUpdatedAt === thread.updatedAt) return thread;
  return { ...thread, updatedAt: nextUpdatedAt };
}

export function shouldKeepThreadAfterArchiveSweep(thread: Thread, cutoff: number): boolean {
  return !thread.archived || new Date(thread.archivedAt ?? thread.updatedAt).getTime() > cutoff;
}

export function shouldArchiveDoneThread(thread: Thread, cutoff: number): boolean {
  if (!thread.done || thread.archived || thread.starred) return false;
  return new Date(thread.doneAt ?? thread.updatedAt).getTime() <= cutoff;
}

export function archiveDoneThreadRow(thread: Thread, archivedAt: string): Thread {
  return { ...thread, archived: true, archivedAt };
}
