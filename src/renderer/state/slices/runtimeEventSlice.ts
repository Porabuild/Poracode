import type {
  BackgroundTask,
  CanonicalRequestType,
  FileCheckpointRecord,
  FileCheckpointTurn,
  RequestPayload,
  RuntimeContentStreamKind,
  RuntimeEvent,
  ThreadContextUsage,
} from "@/shared/contracts";
import type { PersistedRuntimeItem } from "@/shared/ipc";
import type { HistoryRuntimeItem } from "@/shared/remote/historyPresentation";
import type { ChatScrollToPromptRequest } from "./viewSlice";
import type { SliceCreator } from "./shared";
import {
  collectFinishedBackgroundTasksFromEvents,
  useThreadBackgroundTasksDockStore,
} from "../threadBackgroundTasksDockStore";
import { clearRuntimeStructuralChangeHint } from "../runtimeStructuralChanges";
import { retainPendingThreadInputItems } from "../pendingThreadInput";
import { forgetThreadGalleryCache } from "../threadGalleryCache";
import { forgetThreadPromptIndex, invalidateThreadPromptIndex } from "../threadPromptIndexCache";
import {
  applyRuntimeEventsToState,
  applyRuntimeEventBatchesToState,
  mergeCompletedTurns,
} from "./runtimeEventReducer";
import {
  markLiveCrossagentItems,
  terminateStaleSubAgentItems,
  type StaleSubAgentReconcileOptions,
} from "./staleSubAgents";
import { hydrateRuntimeStream } from "./runtimeStreamRetention";
import {
  estimateRuntimeChatItemEntryBytes,
  estimateThreadRuntimeItemBytes,
  withThreadRuntimeBytes,
} from "../inactiveRuntimeRetention";
import type { RuntimeChatItem } from "./runtimeChatItem";
import {
  clearThreadStreamRevealProgress,
  recordRuntimeStreamEvents,
  resetAllStreamRevealProgress,
} from "@/renderer/hooks/streamRevealProgress";
import {
  getRuntimeItemPayload as readRuntimeItemPayload,
  isVisibleUserPromptItem,
  type CheckpointRuntimeItem,
} from "@/shared/runtimeItemVisibility";

export type { RuntimeChatItem } from "./runtimeChatItem";

function withHistoricalScrollPrompts(
  requests: Record<string, ChatScrollToPromptRequest> | undefined,
  threadId: string,
  items: readonly RuntimeChatItem[],
): Record<string, ChatScrollToPromptRequest> | undefined {
  const active = requests?.[threadId];
  if (!active || !requests) return undefined;
  let nextExisting: Set<string> | undefined;
  for (const item of items) {
    if (!isVisibleUserPromptItem(item) || active.existingPromptIds.has(item.id)) continue;
    nextExisting ??= new Set(active.existingPromptIds);
    nextExisting.add(item.id);
  }
  if (!nextExisting) return undefined;
  return {
    ...requests,
    [threadId]: {
      ...active,
      existingPromptIds: nextExisting,
    },
  };
}

/**
 * Frozen "Worked for X" record for a turn that has finished. Persisted so the
 * chat can keep prior turn timings visible across reloads. The most recent
 * turn is normally displayed by the live tail loader; this list lets older
 * turns keep their indicator in place.
 *
 * `anchorItemId` is the last canonical item present in the thread at the
 * moment the turn closed — the renderer hangs the inline indicator beneath
 * that row in the timeline.
 */
export interface CompletedTurnRecord {
  startedAt: number;
  endedAt: number;
  anchorItemId: string | null;
}

export function toRuntimeChatItem(
  item: PersistedRuntimeItem | HistoryRuntimeItem,
): RuntimeChatItem {
  return retainHydratedItemStreams({
    id: item.id,
    type: item.type as RuntimeChatItem["type"],
    state: item.state,
    payload: item.payload,
    streams: item.streams as RuntimeChatItem["streams"],
    ...("detailsDeferred" in item && item.detailsDeferred
      ? { detailsDeferred: true as const }
      : {}),
    ...(item.parentItemId ? { parentItemId: item.parentItemId } : {}),
  });
}

/** Also covers direct slice hydration; remote snapshots enter via toRuntimeChatItem. */
function retainHydratedItemStreams(item: RuntimeChatItem): RuntimeChatItem {
  let next = item;
  for (const [stream, text] of Object.entries(item.streams) as Array<
    [RuntimeContentStreamKind, string]
  >) {
    const retained = hydrateRuntimeStream(text, item.streamRetention?.[stream]);
    if (retained.text === text && retained.retention === item.streamRetention?.[stream]) continue;
    if (next === item) {
      next = {
        ...item,
        streams: { ...item.streams },
        streamRetention: { ...item.streamRetention },
      };
    }
    next.streams[stream] = retained.text;
    if (retained.retention) next.streamRetention![stream] = retained.retention;
  }
  return next;
}

export interface OpenRuntimeRequest {
  requestId: string;
  threadId: string;
  requestType: CanonicalRequestType;
  payload: RequestPayload;
  receivedAt: string;
}

export interface RuntimeEventSlice {
  /** Append-only ordered item ids per thread (newest at the end). */
  runtimeItemIdsByThread: Record<string, readonly string[]>;
  /** O(1) item lookup by id for each thread. */
  runtimeItemsByIdByThread: Record<string, Record<string, RuntimeChatItem>>;
  /**
   * Running admission estimate of the ids and items above, updated by every
   * reducer item mutation and slice trim/hydrate/evict. Session-local; never
   * persisted. Drives the inactive-thread retention budget.
   */
  runtimeBytesByThread: Record<string, number>;
  /** Open approval / user-input requests per thread. */
  runtimeRequestsByThread: Record<string, OpenRuntimeRequest[]>;
  /** Latest provider-reported context usage per GUI thread. */
  runtimeContextByThread: Record<string, ThreadContextUsage>;
  /**
   * Live provider-reported background tasks per thread (REPLACE semantics from
   * `background_tasks.changed`). Session-scoped only: never hydrated from the
   * DB, and dropped when the session exits, because the work dies with the
   * agent process.
   */
  runtimeBackgroundTasksByThread: Record<string, readonly BackgroundTask[]>;
  /**
   * Per-thread monotonic counter that bumps only on grouping-affecting changes
   * (item add/remove/payload mutation). Excludes `content.delta` so that
   * streaming text does not invalidate cached timeline groupings. Selectors
   * (e.g. `selectVisibleThreadTimelineEntries`) use this for O(1) cache
   * validation instead of recomputing a per-item fingerprint on every read.
   */
  runtimeStructuralVersionByThread: Record<string, number>;
  /** Frozen per-turn timing windows accumulated during the session. */
  runtimeCompletedTurnsByThread: Record<string, ReadonlyArray<CompletedTurnRecord>>;
  /**
   * Tracks whether the runtime event stream's current turn is open per thread:
   * `true` after `turn.started`, `false` after `turn.completed`. Gates
   * `reopenGuiTurnForLiveRuntimeActivity` so trailing runtime events that land
   * AFTER a turn's `turn.completed` (and its `idle` status) cannot flip a
   * settled GUI thread back to "working". Absent (`undefined`) means we have no
   * turn-boundary evidence yet, so reopen stays permitted (premature-idle
   * safety net). See reopenGuiTurnForLiveRuntimeActivity.
   */
  runtimeOpenTurnByThread: Record<string, boolean>;
  /** File-backed checkpoint snapshots keyed by checkpoint item id. */
  fileCheckpointsByThread: Record<string, Record<string, FileCheckpointRecord>>;
  /** Completed turn file diffs keyed by the turn anchor/checkpoint item id. */
  fileCheckpointTurnsByThread: Record<string, Record<string, FileCheckpointTurn>>;
  /**
   * Transcript hydration status driven by chatRuntimePersister: "pending"
   * while the first DB read for a pane is in flight, "failed" when it errored
   * (retryable), absent when idle or complete. Lets the pane show loading and
   * retry states instead of a false "No messages yet" (WS6).
   */
  runtimeHydrationStatus: Record<string, "pending" | "failed">;
  setRuntimeHydrationStatus(threadId: string, status: "pending" | "failed" | null): void;
  /**
   * Remote threads (keyed `desktopId<NUL>remoteThreadId`) whose
   * unknown-checkpoint authoritative reload budget is exhausted with an
   * uncovered truncation still pending - the transcript may not reflect a
   * deletion the server made. Drives the pane's resync banner (WS6).
   */
  applyRuntimeEvent(threadId: string, event: RuntimeEvent): void;
  applyRuntimeEvents(threadId: string, events: RuntimeEvent[]): void;
  /**
   * Apply runtime events for multiple threads in one Zustand `set()`. Used by
   * the rAF flush when several chats stream concurrently.
   */
  applyRuntimeEventBatches(
    batches: ReadonlyArray<{ threadId: string; events: RuntimeEvent[] }>,
  ): void;
  clearThreadRuntimeEvents(
    threadId: string,
    options?: {
      keepOpenRequests?: boolean;
      keepTranscript?: boolean;
      keepPromptIndex?: boolean;
    },
  ): void;
  /**
   * Force-terminate any still-running sub-agent tool_call items in a thread.
   * Used when a thread has no live agent attached (after DB hydration, or when
   * a structured session exits / is about to be replaced on resume) — without
   * this, parents that never completed (denied permissions, crashes, abrupt
   * exits) keep appearing in the active sub-agent dock forever. Crossagent
   * rows observed live this app session are kept unless `force` is set: the
   * supervisor still owns those runs and their settle tile ends them
   * authoritatively. `force` is for paths that already tore the owning
   * supervisor session down (provider switch, backend supervisor reset).
   * `preserveCrossagent` keeps unobserved Crossagent rows too, for data
   * sources whose host settles orphaned runs itself (see terminateStaleSubAgentItems).
   * Background agent rows stay running unless `sessionEnded` or `force` is set.
   */
  reconcileStaleSubAgents(
    threadId: string,
    options?: Readonly<StaleSubAgentReconcileOptions>,
  ): void;
  /**
   * `reconcileStaleSubAgents` for every thread with items in memory, in one
   * state write. Used when the backend supervisor is replaced: every run it
   * owned died with it, so pass `force` — live-observation records are cleared
   * by the caller before this runs. `matchesThread` scopes the sweep (a local
   * backend reset must not touch remote-host threads, whose hosts live on).
   */
  reconcileAllStaleSubAgents(
    options?: Readonly<
      StaleSubAgentReconcileOptions & {
        matchesThread?: (threadId: string) => boolean;
      }
    >,
  ): void;
  /** Replace the persisted item list for a thread (used during DB hydration). */
  hydrateThreadRuntimeItems(threadId: string, items: RuntimeChatItem[]): void;
  /** Prepend an older persisted page while preserving newer live items. */
  prependThreadRuntimeItems(
    threadId: string,
    items: RuntimeChatItem[],
    /** Older hidden controls relocate only when their canonical page arrives. */
    sparseControlIds?: ReadonlySet<string>,
  ): void;
  /** Relocate one retained control after its canonical source order is proven. */
  moveThreadRuntimeItemBefore(threadId: string, itemId: string, beforeItemId: string): void;
  /**
   * Remove `count` items of a thread starting at `startIndex` (indices into the
   * current id list). Used by the bounded visible window (chatRuntimePersister)
   * to trim history that the DB still holds; the pane reloads trimmed ranges
   * lazily through the existing older-page cursor.
   */
  trimThreadRuntimeItems(
    threadId: string,
    startIndex: number,
    count: number,
    preserveIds?: ReadonlySet<string>,
  ): void;
  removeThreadRuntimeItem(threadId: string, itemId: string): void;
  /** Drop an inactive transcript projection without deleting its SQLite rows. */
  evictThreadRuntimeItems(threadId: string): void;
  /** Replace the completed-turn list wholesale (bounded-window cap/drop). */
  replaceThreadCompletedTurns(threadId: string, turns: ReadonlyArray<CompletedTurnRecord>): void;
  /** Replace the persisted completed-turn list (used during DB hydration). */
  hydrateThreadCompletedTurns(threadId: string, turns: ReadonlyArray<CompletedTurnRecord>): void;
  /**
   * Seed the latest persisted context-window usage for a thread. Skipped if a
   * fresher value already exists in the live store (the active provider stream
   * is the source of truth once it's flowing).
   */
  hydrateThreadContextUsage(threadId: string, usage: ThreadContextUsage): void;
  hydrateThreadFileCheckpoints(
    threadId: string,
    checkpoints: readonly FileCheckpointRecord[],
    turns: readonly FileCheckpointTurn[],
  ): void;
  upsertThreadFileCheckpoint(threadId: string, checkpoint: FileCheckpointRecord): void;
  upsertThreadFileCheckpointTurn(threadId: string, checkpoint: FileCheckpointTurn): void;
}

/** Read older prompt-only user rows without rewriting the stored history; the
 * shared accessor supplies their stable empty-content copy. */
export function getRuntimeItemPayload<T>(
  item: CheckpointRuntimeItem,
  expectedType: string,
): T | undefined {
  const payload = readRuntimeItemPayload<unknown>(item, expectedType);
  if (expectedType === "user_message" && (!payload || typeof payload !== "object")) {
    return undefined;
  }
  return payload as T | undefined;
}

/**
 * Fresh per-thread runtime maps. Extracted so a full reset (e.g. the mobile
 * client switching desktops) can restore EVERY runtime map by spreading this,
 * instead of a hand-maintained list that silently drifts when a new map is
 * added here. The slice creator below spreads it too, so a newly-added map is
 * a type error until it lands in this factory.
 */
const runtimeHydrationPendingStartedAtMs = new Map<string, number>();

export function getRuntimeHydrationPendingStartedAtMs(threadId: string): number | undefined {
  return runtimeHydrationPendingStartedAtMs.get(threadId);
}

export function createInitialRuntimeEventState(): Pick<
  RuntimeEventSlice,
  | "runtimeItemIdsByThread"
  | "runtimeItemsByIdByThread"
  | "runtimeBytesByThread"
  | "runtimeRequestsByThread"
  | "runtimeContextByThread"
  | "runtimeBackgroundTasksByThread"
  | "runtimeStructuralVersionByThread"
  | "runtimeCompletedTurnsByThread"
  | "runtimeOpenTurnByThread"
  | "fileCheckpointsByThread"
  | "fileCheckpointTurnsByThread"
  | "runtimeHydrationStatus"
> {
  runtimeHydrationPendingStartedAtMs.clear();
  resetAllStreamRevealProgress();
  return {
    runtimeItemIdsByThread: {},
    runtimeItemsByIdByThread: {},
    runtimeBytesByThread: {},
    runtimeRequestsByThread: {},
    runtimeContextByThread: {},
    runtimeBackgroundTasksByThread: {},
    runtimeStructuralVersionByThread: {},
    runtimeCompletedTurnsByThread: {},
    runtimeOpenTurnByThread: {},
    fileCheckpointsByThread: {},
    fileCheckpointTurnsByThread: {},
    runtimeHydrationStatus: {},
  };
}

export const createRuntimeEventSlice: SliceCreator<RuntimeEventSlice> = (set, get) => ({
  ...createInitialRuntimeEventState(),

  setRuntimeHydrationStatus: (threadId, status) =>
    set((state) => {
      if (status === null) {
        runtimeHydrationPendingStartedAtMs.delete(threadId);
        if (!(threadId in state.runtimeHydrationStatus)) return {};
        const { [threadId]: _removed, ...runtimeHydrationStatus } = state.runtimeHydrationStatus;
        return { runtimeHydrationStatus };
      }
      if (status === "pending") {
        if (!runtimeHydrationPendingStartedAtMs.has(threadId)) {
          runtimeHydrationPendingStartedAtMs.set(threadId, Date.now());
        }
      } else {
        runtimeHydrationPendingStartedAtMs.delete(threadId);
      }
      if (state.runtimeHydrationStatus[threadId] === status) return {};
      return {
        runtimeHydrationStatus: {
          ...state.runtimeHydrationStatus,
          [threadId]: status,
        },
      };
    }),

  applyRuntimeEvent: (threadId, event) => {
    get().applyRuntimeEvents(threadId, [event]);
  },

  applyRuntimeEvents: (threadId, events) => {
    markLiveCrossagentItems(threadId, events);
    const prevState = get();
    const finished = collectFinishedBackgroundTasksFromEvents(
      prevState.runtimeBackgroundTasksByThread[threadId],
      events,
    );
    const next = applyRuntimeEventsToState(prevState, threadId, events);
    if (Object.keys(next).length > 0) {
      const nextItemsByThread = next.runtimeItemsByIdByThread ?? prevState.runtimeItemsByIdByThread;
      recordRuntimeStreamEvents(
        threadId,
        events,
        prevState.runtimeItemsByIdByThread[threadId],
        nextItemsByThread[threadId],
      );
      set(next);
    }
    if (finished.length > 0) {
      useThreadBackgroundTasksDockStore.getState().recordFinished(threadId, finished);
    }
  },

  applyRuntimeEventBatches: (batches) => {
    for (const batch of batches) markLiveCrossagentItems(batch.threadId, batch.events);
    const prevState = get();
    let relevantByThread: Map<string, RuntimeEvent[]> | undefined;
    for (const batch of batches) {
      for (const event of batch.events) {
        if (event.type !== "background_tasks.changed" && event.type !== "session.exited") continue;
        if (!relevantByThread) relevantByThread = new Map();
        const list = relevantByThread.get(batch.threadId);
        if (list) list.push(event);
        else relevantByThread.set(batch.threadId, [event]);
      }
    }
    const next = applyRuntimeEventBatchesToState(prevState, batches);
    if (Object.keys(next).length > 0) {
      const nextItemsByThread = next.runtimeItemsByIdByThread ?? prevState.runtimeItemsByIdByThread;
      for (const batch of batches) {
        if (batch.events.length === 0) continue;
        recordRuntimeStreamEvents(
          batch.threadId,
          batch.events,
          prevState.runtimeItemsByIdByThread[batch.threadId],
          nextItemsByThread[batch.threadId],
        );
      }
      set(next);
    }
    if (relevantByThread) {
      const dockStore = useThreadBackgroundTasksDockStore.getState();
      for (const [threadId, threadEvents] of relevantByThread) {
        const entries = collectFinishedBackgroundTasksFromEvents(
          prevState.runtimeBackgroundTasksByThread[threadId],
          threadEvents,
        );
        if (entries.length > 0) dockStore.recordFinished(threadId, entries);
      }
    }
  },

  clearThreadRuntimeEvents: (threadId, options) =>
    set((state) => {
      if (options?.keepTranscript || options?.keepPromptIndex)
        invalidateThreadPromptIndex(threadId);
      else forgetThreadPromptIndex(threadId);
      if (!options?.keepTranscript) {
        clearThreadStreamRevealProgress(threadId);
      }
      clearRuntimeStructuralChangeHint(threadId);
      forgetThreadGalleryCache(threadId);
      if (
        !(threadId in state.runtimeItemIdsByThread) &&
        !(threadId in state.runtimeItemsByIdByThread) &&
        !(threadId in state.runtimeBytesByThread) &&
        !(threadId in state.runtimeRequestsByThread) &&
        !(threadId in state.runtimeContextByThread) &&
        !(threadId in state.runtimeBackgroundTasksByThread) &&
        !(threadId in state.runtimeStructuralVersionByThread) &&
        !(threadId in state.runtimeCompletedTurnsByThread) &&
        !(threadId in state.runtimeOpenTurnByThread)
      ) {
        return {};
      }
      if (!options?.keepTranscript) {
        retainPendingThreadInputItems(threadId, state.runtimeItemsByIdByThread[threadId]);
      }
      const { [threadId]: _droppedItemIds, ...runtimeItemIdsByThread } =
        state.runtimeItemIdsByThread;
      const { [threadId]: _droppedItems, ...runtimeItemsByIdByThread } =
        state.runtimeItemsByIdByThread;
      const { [threadId]: _droppedBytes, ...runtimeBytesByThread } = state.runtimeBytesByThread;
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
      const { [threadId]: _droppedOpenTurn, ...runtimeOpenTurnByThread } =
        state.runtimeOpenTurnByThread;
      return {
        ...(options?.keepTranscript
          ? {}
          : {
              runtimeItemIdsByThread,
              runtimeItemsByIdByThread,
              runtimeBytesByThread,
              runtimeStructuralVersionByThread,
              runtimeCompletedTurnsByThread,
            }),
        ...(options?.keepOpenRequests ? {} : { runtimeRequestsByThread }),
        runtimeContextByThread,
        runtimeBackgroundTasksByThread,
        runtimeOpenTurnByThread,
      };
    }),

  reconcileStaleSubAgents: (threadId, options) =>
    set((state) => {
      const items = state.runtimeItemsByIdByThread[threadId];
      if (!items) return {};
      const nextItems = terminateStaleSubAgentItems(threadId, items, options);
      if (!nextItems) return {};
      return {
        runtimeItemsByIdByThread: {
          ...state.runtimeItemsByIdByThread,
          [threadId]: nextItems,
        },
        runtimeBytesByThread: withThreadRuntimeBytes(
          state.runtimeBytesByThread,
          threadId,
          estimateThreadRuntimeItemBytes(state.runtimeItemIdsByThread[threadId], nextItems),
        ),
        runtimeStructuralVersionByThread: {
          ...state.runtimeStructuralVersionByThread,
          [threadId]: (state.runtimeStructuralVersionByThread[threadId] ?? 0) + 1,
        },
      };
    }),

  reconcileAllStaleSubAgents: (options) =>
    set((state) => {
      let runtimeItemsByIdByThread = state.runtimeItemsByIdByThread;
      let runtimeBytesByThread = state.runtimeBytesByThread;
      let runtimeStructuralVersionByThread = state.runtimeStructuralVersionByThread;
      let changed = false;
      for (const [threadId, items] of Object.entries(state.runtimeItemsByIdByThread)) {
        if (options?.matchesThread && !options.matchesThread(threadId)) continue;
        const nextItems = terminateStaleSubAgentItems(threadId, items, options);
        if (!nextItems) continue;
        changed = true;
        runtimeItemsByIdByThread = {
          ...runtimeItemsByIdByThread,
          [threadId]: nextItems,
        };
        runtimeBytesByThread = withThreadRuntimeBytes(
          runtimeBytesByThread,
          threadId,
          estimateThreadRuntimeItemBytes(state.runtimeItemIdsByThread[threadId], nextItems),
        );
        runtimeStructuralVersionByThread = {
          ...runtimeStructuralVersionByThread,
          [threadId]: (runtimeStructuralVersionByThread[threadId] ?? 0) + 1,
        };
      }
      if (!changed) return {};
      return {
        runtimeItemsByIdByThread,
        runtimeBytesByThread,
        runtimeStructuralVersionByThread,
      };
    }),

  hydrateThreadRuntimeItems: (threadId, items) =>
    set((state) => {
      // Don't clobber items that already streamed in for an active thread —
      // the live stream is the source of truth, the DB is only the seed.
      if ((state.runtimeItemIdsByThread[threadId]?.length ?? 0) > 0) return {};
      const itemIds = items.map((item) => item.id);
      const itemsById = Object.fromEntries(
        items.map((item) => [item.id, retainHydratedItemStreams(item)]),
      );
      forgetThreadGalleryCache(threadId);
      const chatScrollToPromptRequests = withHistoricalScrollPrompts(
        state.chatScrollToPromptRequests,
        threadId,
        items,
      );
      return {
        runtimeItemIdsByThread: {
          ...state.runtimeItemIdsByThread,
          [threadId]: itemIds,
        },
        runtimeItemsByIdByThread: {
          ...state.runtimeItemsByIdByThread,
          [threadId]: itemsById,
        },
        runtimeBytesByThread: withThreadRuntimeBytes(
          state.runtimeBytesByThread,
          threadId,
          estimateThreadRuntimeItemBytes(itemIds, itemsById),
        ),
        runtimeStructuralVersionByThread: {
          ...state.runtimeStructuralVersionByThread,
          [threadId]: (state.runtimeStructuralVersionByThread[threadId] ?? 0) + 1,
        },
        ...(chatScrollToPromptRequests ? { chatScrollToPromptRequests } : {}),
      };
    }),

  prependThreadRuntimeItems: (threadId, items, sparseControlIds) =>
    set((state) => {
      if (items.length === 0) return {};
      const existingIds = state.runtimeItemIdsByThread[threadId] ?? [];
      const existingItems = state.runtimeItemsByIdByThread[threadId] ?? {};
      const seen = new Set<string>();
      const incoming = items.filter((item) => {
        if (seen.has(item.id)) return false;
        seen.add(item.id);
        return !existingItems[item.id] || sparseControlIds?.has(item.id);
      });
      if (incoming.length === 0) return {};
      const incomingIds = new Set(incoming.map((item) => item.id));
      const controls = existingIds.filter(
        (id) => sparseControlIds?.has(id) && !incomingIds.has(id),
      );
      const tail = existingIds.filter((id) => !sparseControlIds?.has(id));
      clearRuntimeStructuralChangeHint(threadId);
      const nextItemIds = [...controls, ...incoming.map((item) => item.id), ...tail];
      const nextItems = {
        ...Object.fromEntries(incoming.map((item) => [item.id, retainHydratedItemStreams(item)])),
        ...existingItems,
      };
      const chatScrollToPromptRequests = withHistoricalScrollPrompts(
        state.chatScrollToPromptRequests,
        threadId,
        incoming,
      );
      return {
        runtimeItemIdsByThread: {
          ...state.runtimeItemIdsByThread,
          [threadId]: nextItemIds,
        },
        runtimeItemsByIdByThread: {
          ...state.runtimeItemsByIdByThread,
          [threadId]: nextItems,
        },
        runtimeBytesByThread: withThreadRuntimeBytes(
          state.runtimeBytesByThread,
          threadId,
          estimateThreadRuntimeItemBytes(nextItemIds, nextItems),
        ),
        runtimeStructuralVersionByThread: {
          ...state.runtimeStructuralVersionByThread,
          [threadId]: (state.runtimeStructuralVersionByThread[threadId] ?? 0) + 1,
        },
        ...(chatScrollToPromptRequests ? { chatScrollToPromptRequests } : {}),
      };
    }),

  evictThreadRuntimeItems: (threadId) =>
    set((state) => {
      forgetThreadPromptIndex(threadId);
      clearRuntimeStructuralChangeHint(threadId);
      forgetThreadGalleryCache(threadId);
      if (!(threadId in state.runtimeItemIdsByThread)) return {};
      const { [threadId]: _itemIds, ...runtimeItemIdsByThread } = state.runtimeItemIdsByThread;
      const { [threadId]: _items, ...runtimeItemsByIdByThread } = state.runtimeItemsByIdByThread;
      const { [threadId]: _bytes, ...runtimeBytesByThread } = state.runtimeBytesByThread;
      const { [threadId]: _context, ...runtimeContextByThread } = state.runtimeContextByThread;
      const { [threadId]: _backgroundTasks, ...runtimeBackgroundTasksByThread } =
        state.runtimeBackgroundTasksByThread;
      const { [threadId]: _version, ...runtimeStructuralVersionByThread } =
        state.runtimeStructuralVersionByThread;
      const { [threadId]: _turns, ...runtimeCompletedTurnsByThread } =
        state.runtimeCompletedTurnsByThread;
      const { [threadId]: _openTurn, ...runtimeOpenTurnByThread } = state.runtimeOpenTurnByThread;
      return {
        runtimeItemIdsByThread,
        runtimeItemsByIdByThread,
        runtimeBytesByThread,
        runtimeContextByThread,
        runtimeBackgroundTasksByThread,
        runtimeStructuralVersionByThread,
        runtimeCompletedTurnsByThread,
        runtimeOpenTurnByThread,
      };
    }),

  moveThreadRuntimeItemBefore: (threadId, itemId, beforeItemId) =>
    set((state) => {
      const ids = state.runtimeItemIdsByThread[threadId];
      if (!ids?.includes(itemId) || !ids.includes(beforeItemId) || itemId === beforeItemId)
        return {};
      const next = ids.filter((id) => id !== itemId);
      next.splice(next.indexOf(beforeItemId), 0, itemId);
      clearRuntimeStructuralChangeHint(threadId);
      return {
        runtimeItemIdsByThread: {
          ...state.runtimeItemIdsByThread,
          [threadId]: next,
        },
        runtimeStructuralVersionByThread: {
          ...state.runtimeStructuralVersionByThread,
          [threadId]: (state.runtimeStructuralVersionByThread[threadId] ?? 0) + 1,
        },
      };
    }),

  trimThreadRuntimeItems: (threadId, startIndex, count, preserveIds) =>
    set((state) => {
      const itemIds = state.runtimeItemIdsByThread[threadId];
      if (!itemIds || count <= 0 || startIndex < 0 || startIndex >= itemIds.length) return {};
      const endIndex = Math.min(startIndex + count, itemIds.length);
      const removedIds = itemIds.slice(startIndex, endIndex).filter((id) => !preserveIds?.has(id));
      if (removedIds.length === 0) return {};
      // The outline may predate prompts in the removed prefix. Once their
      // transcript coverage is gone, a fresh index must recover those IDs.
      forgetThreadPromptIndex(threadId);
      const itemsById = state.runtimeItemsByIdByThread[threadId] ?? {};
      const nextItemsById = { ...itemsById };
      for (const id of removedIds) delete nextItemsById[id];
      const currentBytes =
        state.runtimeBytesByThread[threadId] ?? estimateThreadRuntimeItemBytes(itemIds, itemsById);
      let removedBytes = 0;
      for (const id of removedIds) removedBytes += estimateRuntimeChatItemEntryBytes(itemsById[id]);
      clearRuntimeStructuralChangeHint(threadId);
      forgetThreadGalleryCache(threadId);
      return {
        runtimeItemIdsByThread: {
          ...state.runtimeItemIdsByThread,
          [threadId]: [
            ...itemIds.slice(0, startIndex),
            ...itemIds.slice(startIndex, endIndex).filter((id) => preserveIds?.has(id)),
            ...itemIds.slice(endIndex),
          ],
        },
        runtimeItemsByIdByThread: {
          ...state.runtimeItemsByIdByThread,
          [threadId]: nextItemsById,
        },
        runtimeBytesByThread: withThreadRuntimeBytes(
          state.runtimeBytesByThread,
          threadId,
          Math.max(0, currentBytes - removedBytes),
        ),
        runtimeStructuralVersionByThread: {
          ...state.runtimeStructuralVersionByThread,
          [threadId]: (state.runtimeStructuralVersionByThread[threadId] ?? 0) + 1,
        },
      };
    }),

  removeThreadRuntimeItem: (threadId, itemId) =>
    set((state) => {
      const itemIds = state.runtimeItemIdsByThread[threadId];
      const itemsById = state.runtimeItemsByIdByThread[threadId];
      if (!itemIds || !itemsById?.[itemId]) return {};
      const { [itemId]: _removed, ...nextItemsById } = itemsById;
      const currentBytes =
        state.runtimeBytesByThread[threadId] ?? estimateThreadRuntimeItemBytes(itemIds, itemsById);
      invalidateThreadPromptIndex(threadId);
      clearRuntimeStructuralChangeHint(threadId);
      forgetThreadGalleryCache(threadId);
      const clearAnchor = state.chatPromptAnchorIds?.[threadId] === itemId;
      const nextChatPromptAnchorIds = clearAnchor
        ? (() => {
            const { [threadId]: _clearedAnchor, ...rest } = state.chatPromptAnchorIds;
            return rest;
          })()
        : undefined;
      return {
        runtimeItemIdsByThread: {
          ...state.runtimeItemIdsByThread,
          [threadId]: itemIds.filter((id) => id !== itemId),
        },
        runtimeItemsByIdByThread: {
          ...state.runtimeItemsByIdByThread,
          [threadId]: nextItemsById,
        },
        runtimeBytesByThread: withThreadRuntimeBytes(
          state.runtimeBytesByThread,
          threadId,
          Math.max(0, currentBytes - estimateRuntimeChatItemEntryBytes(itemsById[itemId])),
        ),
        runtimeStructuralVersionByThread: {
          ...state.runtimeStructuralVersionByThread,
          [threadId]: (state.runtimeStructuralVersionByThread[threadId] ?? 0) + 1,
        },
        ...(nextChatPromptAnchorIds ? { chatPromptAnchorIds: nextChatPromptAnchorIds } : {}),
      };
    }),

  replaceThreadCompletedTurns: (threadId, turns) =>
    set((state) => {
      if (state.runtimeCompletedTurnsByThread[threadId] === turns) return {};
      return {
        runtimeCompletedTurnsByThread: {
          ...state.runtimeCompletedTurnsByThread,
          [threadId]: turns,
        },
      };
    }),

  hydrateThreadCompletedTurns: (threadId, turns) =>
    set((state) => {
      if (turns.length === 0) return {};
      const existing = state.runtimeCompletedTurnsByThread[threadId] ?? [];
      const merged = mergeCompletedTurns(existing, turns);
      if (merged === existing) return {};
      return {
        runtimeCompletedTurnsByThread: {
          ...state.runtimeCompletedTurnsByThread,
          [threadId]: merged,
        },
      };
    }),

  hydrateThreadContextUsage: (threadId, usage) =>
    set((state) => {
      if (state.runtimeContextByThread[threadId]) return {};
      return {
        runtimeContextByThread: {
          ...state.runtimeContextByThread,
          [threadId]: usage,
        },
      };
    }),

  hydrateThreadFileCheckpoints: (threadId, checkpoints, turns) =>
    set((state) => {
      const existingCheckpoints = state.fileCheckpointsByThread[threadId] ?? {};
      const existingTurns = state.fileCheckpointTurnsByThread[threadId] ?? {};
      const nextCheckpoints = { ...existingCheckpoints };
      const nextTurns = { ...existingTurns };
      let changed = false;
      for (const checkpoint of checkpoints) {
        if (existingCheckpoints[checkpoint.checkpointItemId]?.commit === checkpoint.commit) {
          continue;
        }
        nextCheckpoints[checkpoint.checkpointItemId] = checkpoint;
        changed = true;
      }
      for (const turn of turns) {
        if (existingTurns[turn.checkpointItemId]?.commit === turn.commit) continue;
        nextTurns[turn.checkpointItemId] = turn;
        nextCheckpoints[turn.checkpointItemId] = turn;
        changed = true;
      }
      if (!changed) return {};
      return {
        fileCheckpointsByThread: {
          ...state.fileCheckpointsByThread,
          [threadId]: nextCheckpoints,
        },
        fileCheckpointTurnsByThread: {
          ...state.fileCheckpointTurnsByThread,
          [threadId]: nextTurns,
        },
      };
    }),

  upsertThreadFileCheckpoint: (threadId, checkpoint) =>
    set((state) => {
      const existing = state.fileCheckpointsByThread[threadId] ?? {};
      if (existing[checkpoint.checkpointItemId]?.commit === checkpoint.commit) return {};
      return {
        fileCheckpointsByThread: {
          ...state.fileCheckpointsByThread,
          [threadId]: {
            ...existing,
            [checkpoint.checkpointItemId]: checkpoint,
          },
        },
      };
    }),

  upsertThreadFileCheckpointTurn: (threadId, checkpoint) =>
    set((state) => {
      const existingCheckpoints = state.fileCheckpointsByThread[threadId] ?? {};
      const existingTurns = state.fileCheckpointTurnsByThread[threadId] ?? {};
      if (existingTurns[checkpoint.checkpointItemId]?.commit === checkpoint.commit) return {};
      return {
        fileCheckpointsByThread: {
          ...state.fileCheckpointsByThread,
          [threadId]: {
            ...existingCheckpoints,
            [checkpoint.checkpointItemId]: checkpoint,
          },
        },
        fileCheckpointTurnsByThread: {
          ...state.fileCheckpointTurnsByThread,
          [threadId]: {
            ...existingTurns,
            [checkpoint.checkpointItemId]: checkpoint,
          },
        },
      };
    }),
});
