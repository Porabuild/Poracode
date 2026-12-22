import { applyBackgroundTaskReduce } from "@/shared/remote/contract/backgroundTaskReduce";
import type {
  BackgroundTask,
  ErrorItemPayload,
  RuntimeEvent,
  Thread,
  ThreadContextUsage,
  ToolCallPayload,
} from "@/shared/contracts";
import { coalesceRuntimeEvents } from "@/shared/coalesce";
import { isVisibleRuntimeItem } from "@/shared/runtimeItemVisibility";
import { isDelegatedAgentTool } from "@/shared/toolCallClassification";
import { recordRuntimeStructuralChangeHint } from "../runtimeStructuralChanges";
import { recordRuntimeItemChanges } from "../runtimeItemChanges";
import {
  estimateRuntimeChatItemEntryBytes,
  estimateThreadRuntimeItemBytes,
  withThreadRuntimeBytes,
} from "../inactiveRuntimeRetention";
import type { AppStoreState } from "./shared";
import { applyRuntimeTruncation } from "./runtimeTruncation";
import {
  appendRuntimeStream,
  recordAssistantStreamTailCache,
  replaceRuntimeStream,
} from "./runtimeStreamRetention";
import {
  type CompletedTurnRecord,
  type OpenRuntimeRequest,
  type RuntimeChatItem,
  type RuntimeEventSlice,
} from "./runtimeEventSlice";

type RuntimeEventState = Pick<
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
> &
  Pick<AppStoreState, "threads">;

/**
 * Live deltas ask whether their thread is a settled GUI turn on every batch.
 * A linear `threads` scan per delta grows with the catalog; cache the id
 * index per immutable threads array instead (the array is replaced whenever
 * thread metadata changes, so the cache invalidates itself).
 */
const threadIndicesByArray = new WeakMap<readonly Thread[], Map<string, number>>();

function threadIndexOf(threads: readonly Thread[], threadId: string): number {
  let indices = threadIndicesByArray.get(threads);
  if (!indices) {
    indices = new Map();
    for (let index = 0; index < threads.length; index += 1) {
      indices.set(threads[index]!.id, index);
    }
    threadIndicesByArray.set(threads, indices);
  }
  return indices.get(threadId) ?? -1;
}

export function applyRuntimeEventsToState(
  state: AppStoreState,
  threadId: string,
  events: RuntimeEvent[],
): Partial<RuntimeEventState> {
  return applyRuntimeEventBatchesToState(state, [{ threadId, events }]);
}

/**
 * Apply runtime events for one or more threads in a single reducer pass so the
 * rAF flush can commit concurrent streams with one Zustand `set()` instead of
 * one per thread (each `set` re-runs every subscribed selector).
 */
export function applyRuntimeEventBatchesToState(
  state: AppStoreState,
  batches: ReadonlyArray<{ threadId: string; events: RuntimeEvent[] }>,
): Partial<RuntimeEventState> {
  if (batches.length === 0) return {};

  let nextState: RuntimeEventState = {
    runtimeItemIdsByThread: state.runtimeItemIdsByThread,
    runtimeItemsByIdByThread: state.runtimeItemsByIdByThread,
    runtimeBytesByThread: state.runtimeBytesByThread ?? {},
    runtimeRequestsByThread: state.runtimeRequestsByThread,
    runtimeContextByThread: state.runtimeContextByThread,
    runtimeBackgroundTasksByThread: state.runtimeBackgroundTasksByThread ?? {},
    runtimeStructuralVersionByThread: state.runtimeStructuralVersionByThread,
    runtimeCompletedTurnsByThread: state.runtimeCompletedTurnsByThread ?? {},
    runtimeOpenTurnByThread: state.runtimeOpenTurnByThread ?? {},
    threads: state.threads ?? [],
  };
  let changed = false;
  const structuralBumpThreadIds = new Set<string>();
  const itemChangedThreadIds = new Set<string>();
  let deltaItemId: string | undefined;
  const structuralChangedItemIdsByThread = new Map<string, Set<string> | null>();
  const bytesByThread = new Map<string, number>();
  /** Live item+id bytes per thread; older states without it are measured once. */
  const threadBytes = (threadId: string): number => {
    let bytes = bytesByThread.get(threadId);
    if (bytes === undefined) {
      bytes =
        state.runtimeBytesByThread?.[threadId] ??
        estimateThreadRuntimeItemBytes(
          nextState.runtimeItemIdsByThread[threadId],
          nextState.runtimeItemsByIdByThread[threadId],
        );
      bytesByThread.set(threadId, bytes);
    }
    return bytes;
  };

  for (const batch of batches) {
    if (batch.events.length === 0) continue;
    const { threadId, events } = batch;
    const previousItems = nextState.runtimeItemsByIdByThread;
    const coalescedEvents = coalesceRuntimeEvents(events);
    if (batches.length === 1 && coalescedEvents.length === 1) {
      const single = coalescedEvents[0]!;
      if (single.type === "content.delta") deltaItemId = single.itemId;
    }
    let batchChanged = false;
    for (let eventIndex = 0; eventIndex < coalescedEvents.length;) {
      const event = coalescedEvents[eventIndex]!;
      if (isRuntimeItemEvent(event)) {
        let itemRunEnd = eventIndex + 1;
        while (
          itemRunEnd < coalescedEvents.length &&
          isRuntimeItemEvent(coalescedEvents[itemRunEnd]!)
        ) {
          itemRunEnd += 1;
        }
        if (itemRunEnd - eventIndex > 1) {
          const itemBatch = applyRuntimeItemEvents(
            nextState,
            threadId,
            coalescedEvents.slice(eventIndex, itemRunEnd),
            true,
            threadBytes(threadId),
          );
          if (itemBatch) {
            nextState = itemBatch.state;
            bytesByThread.set(threadId, itemBatch.bytes);
            batchChanged = true;
            if (itemBatch.structuralItemIds === null || itemBatch.structuralItemIds.size > 0) {
              structuralBumpThreadIds.add(threadId);
              if (itemBatch.structuralItemIds === null) {
                structuralChangedItemIdsByThread.set(threadId, null);
              } else {
                mergeStructuralChangedItemIds(
                  structuralChangedItemIdsByThread,
                  threadId,
                  itemBatch.structuralItemIds,
                );
              }
            }
          }
          eventIndex = itemRunEnd;
          continue;
        }
      }
      const itemBefore =
        event.type === "content.delta"
          ? nextState.runtimeItemsByIdByThread[threadId]?.[event.itemId]
          : undefined;
      const patch = applyRuntimeEventToRuntimeState(
        nextState,
        threadId,
        event,
        threadBytes(threadId),
      );
      eventIndex += 1;
      if (Object.keys(patch).length === 0) continue;
      nextState = { ...nextState, ...patch };
      if (patch.runtimeBytesByThread) {
        bytesByThread.set(threadId, nextState.runtimeBytesByThread[threadId] ?? 0);
      }
      const reopenPatch = reopenGuiTurnForLiveRuntimeActivity(nextState, threadId, event);
      if (Object.keys(reopenPatch).length > 0) {
        nextState = { ...nextState, ...reopenPatch };
      }
      batchChanged = true;
      if (
        eventAffectsStructuralVersion(
          event,
          itemBefore,
          "itemId" in event
            ? nextState.runtimeItemsByIdByThread[threadId]?.[event.itemId]
            : undefined,
        )
      ) {
        structuralBumpThreadIds.add(threadId);
        if (
          event.type === "item.completed" &&
          !nextState.runtimeItemsByIdByThread[threadId]?.[event.itemId]
        ) {
          structuralChangedItemIdsByThread.set(threadId, null);
        } else {
          noteStructuralChangedEvent(structuralChangedItemIdsByThread, threadId, event);
        }
      }
    }
    if (batchChanged) {
      changed = true;
    }
    if (nextState.runtimeItemsByIdByThread !== previousItems) {
      itemChangedThreadIds.add(threadId);
    }
  }

  if (!changed) return {};
  if (nextState.runtimeItemsByIdByThread !== state.runtimeItemsByIdByThread) {
    recordRuntimeItemChanges(
      state.runtimeItemsByIdByThread,
      nextState.runtimeItemsByIdByThread,
      itemChangedThreadIds,
      deltaItemId,
    );
  }
  if (structuralBumpThreadIds.size > 0) {
    let runtimeStructuralVersionByThread = nextState.runtimeStructuralVersionByThread;
    for (const threadId of structuralBumpThreadIds) {
      const nextVersion = (runtimeStructuralVersionByThread[threadId] ?? 0) + 1;
      runtimeStructuralVersionByThread = {
        ...runtimeStructuralVersionByThread,
        [threadId]: nextVersion,
      };
      recordRuntimeStructuralChangeHint(
        threadId,
        nextVersion,
        structuralChangedItemIdsByThread.get(threadId) ?? null,
      );
    }
    nextState = { ...nextState, runtimeStructuralVersionByThread };
  }
  return {
    ...nextState,
  };
}

/**
 * Buffered sub-agent history is delivered as one batch containing hundreds of
 * item lifecycle events. Reuse the thread's item index and clone its id array
 * only if membership changes; copying a large index for every live batch makes
 * active long threads progressively slower.
 */
function applyRuntimeItemEvents(
  state: RuntimeEventState,
  threadId: string,
  events: RuntimeEvent[],
  applyReopen: boolean,
  baseBytes: number,
): {
  state: RuntimeEventState;
  structuralItemIds: ReadonlySet<string> | null;
  bytes: number;
} | null {
  if (!events.every(isRuntimeItemEvent)) return null;

  const existingIds = state.runtimeItemIdsByThread[threadId] ?? [];
  const existingItems = state.runtimeItemsByIdByThread[threadId] ?? {};
  const draft: RuntimeItemDraft = {
    itemIds: existingIds,
    itemIdsChanged: false,
    // The outer per-thread map is replaced below, so item selectors are still
    // notified when their item object changes. Keep the inner index mutable:
    // cloning every entry for each structural batch makes active long threads
    // progressively slower even though a batch only touches its tail items.
    items: existingItems,
    bytesDelta: 0,
  };
  let nextState: RuntimeEventState = {
    ...state,
    runtimeItemsByIdByThread: {
      ...state.runtimeItemsByIdByThread,
      [threadId]: draft.items,
    },
  };
  let changed = false;
  let structuralItemIds: Set<string> | null = new Set<string>();

  for (const event of events) {
    const itemIdsChangedBefore = draft.itemIdsChanged;
    const itemBefore = draft.items[event.itemId];
    const eventChanged = applyRuntimeItemEvent(draft, event);
    if (!eventChanged) continue;
    changed = true;
    if (eventAffectsStructuralVersion(event, itemBefore, draft.items[event.itemId])) {
      if (itemBefore && !draft.items[event.itemId]) {
        structuralItemIds = null;
      } else if (structuralItemIds) {
        structuralItemIds.add(event.itemId);
        if (event.type === "item.started" && event.parentItemId) {
          structuralItemIds.add(event.parentItemId);
        }
      }
    }
    if (!itemIdsChangedBefore && draft.itemIdsChanged) {
      nextState = {
        ...nextState,
        runtimeItemIdsByThread: {
          ...nextState.runtimeItemIdsByThread,
          [threadId]: draft.itemIds,
        },
      };
    }
    if (applyReopen) {
      const reopenPatch = reopenGuiTurnForLiveRuntimeActivity(nextState, threadId, event);
      if (Object.keys(reopenPatch).length > 0) {
        nextState = { ...nextState, ...reopenPatch };
      }
    }
  }

  if (!changed) return null;
  const bytes = baseBytes + draft.bytesDelta;
  return {
    state: {
      ...nextState,
      runtimeBytesByThread: withThreadRuntimeBytes(nextState.runtimeBytesByThread, threadId, bytes),
    },
    structuralItemIds,
    bytes,
  };
}

function noteStructuralChangedEvent(
  changes: Map<string, Set<string> | null>,
  threadId: string,
  event: RuntimeEvent,
): void {
  if (!isRuntimeItemEvent(event)) {
    changes.set(threadId, null);
    return;
  }
  const itemIds = changes.get(threadId);
  if (itemIds === null) return;
  const nextItemIds = itemIds ?? new Set<string>();
  nextItemIds.add(event.itemId);
  if (event.type === "item.started" && event.parentItemId) {
    nextItemIds.add(event.parentItemId);
  }
  changes.set(threadId, nextItemIds);
}

function mergeStructuralChangedItemIds(
  changes: Map<string, Set<string> | null>,
  threadId: string,
  itemIds: ReadonlySet<string>,
): void {
  const existing = changes.get(threadId);
  if (existing === null) return;
  const merged = existing ?? new Set<string>();
  for (const itemId of itemIds) merged.add(itemId);
  changes.set(threadId, merged);
}

interface RuntimeItemDraft {
  itemIds: readonly string[];
  itemIdsChanged: boolean;
  items: Record<string, RuntimeChatItem>;
  /** Incremental item+id estimate change for the owning thread. */
  bytesDelta: number;
}

function mutableRuntimeItemIds(draft: RuntimeItemDraft): string[] {
  if (!draft.itemIdsChanged) {
    draft.itemIds = [...draft.itemIds];
    draft.itemIdsChanged = true;
  }
  return draft.itemIds as string[];
}

function applyRuntimeItemEvent(
  draft: RuntimeItemDraft,
  event: Extract<
    RuntimeEvent,
    {
      type: "item.started" | "item.updated" | "item.completed" | "content.delta";
    }
  >,
): boolean {
  switch (event.type) {
    case "item.started": {
      if (draft.items[event.itemId]) return false;
      const item: RuntimeChatItem = {
        id: event.itemId,
        type: event.itemType,
        state: "started",
        ...(isDelegatedAgentTool(event.payload as ToolCallPayload | undefined)
          ? { startedAt: Date.now() }
          : {}),
        payload: event.payload,
        streams: {},
        observedLive: true,
        ...(event.parentItemId ? { parentItemId: event.parentItemId } : {}),
      };
      mutableRuntimeItemIds(draft).push(event.itemId);
      draft.items[event.itemId] = item;
      draft.bytesDelta += estimateRuntimeChatItemEntryBytes(item);
      return true;
    }
    case "item.updated": {
      const prev = draft.items[event.itemId];
      if (!prev) return false;
      const payload = mergePayload(prev.payload, event.payload);
      const next: RuntimeChatItem = {
        ...prev,
        state: prev.state === "completed" ? "completed" : "updated",
        ...(prev.startedAt === undefined &&
        isDelegatedAgentTool(payload as ToolCallPayload | undefined)
          ? { startedAt: Date.now() }
          : {}),
        payload,
      };
      draft.items[event.itemId] = next;
      draft.bytesDelta +=
        estimateRuntimeChatItemEntryBytes(next) - estimateRuntimeChatItemEntryBytes(prev);
      return true;
    }
    case "item.completed": {
      const prev = draft.items[event.itemId];
      if (!prev) return false;
      const next: RuntimeChatItem = {
        ...prev,
        state: "completed",
        ...(prev.startedAt !== undefined ? { completedAt: Date.now() } : {}),
        payload:
          event.payload !== undefined ? mergePayload(prev.payload, event.payload) : prev.payload,
      };
      if (next.type === "reasoning" && !(next.streams.reasoning_text ?? "").trim()) {
        const itemIds = mutableRuntimeItemIds(draft);
        itemIds.splice(itemIds.indexOf(event.itemId), 1);
        delete draft.items[event.itemId];
        draft.bytesDelta -= estimateRuntimeChatItemEntryBytes(prev);
      } else {
        draft.items[event.itemId] = next;
        draft.bytesDelta +=
          estimateRuntimeChatItemEntryBytes(next) - estimateRuntimeChatItemEntryBytes(prev);
      }
      return true;
    }
    case "content.delta": {
      const prev = draft.items[event.itemId];
      if (!prev) return false;
      const retained = event.replace
        ? replaceRuntimeStream(event.delta, prev.streamRetention?.[event.stream])
        : appendRuntimeStream(
            prev.streams[event.stream] ?? "",
            event.delta,
            prev.streamRetention?.[event.stream],
          );
      const next: RuntimeChatItem = {
        ...prev,
        state: prev.state === "completed" ? "completed" : "updated",
        streams: {
          ...prev.streams,
          [event.stream]: retained.text,
        },
      };
      if (retained.retention || prev.streamRetention?.[event.stream]) {
        next.streamRetention = { ...prev.streamRetention };
        if (retained.retention) next.streamRetention[event.stream] = retained.retention;
        else delete next.streamRetention[event.stream];
        if (Object.keys(next.streamRetention).length === 0) delete next.streamRetention;
      }
      draft.items[event.itemId] = next;
      if (event.stream === "assistant_text") {
        recordAssistantStreamTailCache(
          prev,
          next,
          prev.streams.assistant_text ?? "",
          event.delta,
          retained.text,
          Boolean(event.replace),
        );
      }
      draft.bytesDelta +=
        estimateRuntimeChatItemEntryBytes(next) - estimateRuntimeChatItemEntryBytes(prev);
      return true;
    }
  }
}

function isRuntimeItemEvent(
  event: RuntimeEvent,
): event is Extract<
  RuntimeEvent,
  { type: "item.started" | "item.updated" | "item.completed" | "content.delta" }
> {
  return (
    event.type === "item.started" ||
    event.type === "item.updated" ||
    event.type === "item.completed" ||
    event.type === "content.delta"
  );
}

function reopenGuiTurnForLiveRuntimeActivity(
  state: RuntimeEventState,
  threadId: string,
  event: RuntimeEvent,
): Partial<RuntimeEventState> {
  // Once a turn has completed (`turn.completed` -> open === false), trailing
  // runtime events for that turn can legitimately arrive after its `idle`
  // status on the single FIFO IPC wire. Those must not flip the settled GUI
  // thread back to "working". A genuinely premature idle (no `turn.completed`
  // yet -> open !== false) still reopens, preserving the safety net.
  if (state.runtimeOpenTurnByThread[threadId] === false) return {};
  if (!isLiveAssistantActivity(state, threadId, event)) return {};

  // Fast path: already working (or not a reopen candidate). Streaming deltas
  // hit this on every frame — avoid mapping the full threads array.
  const threadIndex = threadIndexOf(state.threads, threadId);
  if (threadIndex < 0) return {};
  const thread = state.threads[threadIndex]!;
  if (
    thread.presentationMode !== "gui" ||
    (thread.status !== "idle" && thread.status !== "finished")
  ) {
    return {};
  }

  const nowIso = new Date().toISOString();
  const activeTurnStartedAt = thread.lastTurnStartedAt ?? thread.updatedAt ?? nowIso;
  const startedAt = parseTurnMs(thread.lastTurnStartedAt);
  const endedAt = parseTurnMs(thread.lastTurnEndedAt);
  let nextCompletedTurns = state.runtimeCompletedTurnsByThread;
  if (startedAt !== null && endedAt !== null) {
    nextCompletedTurns = removeCompletedTurnWindow(
      nextCompletedTurns,
      threadId,
      startedAt,
      endedAt,
    );
  }

  const threads = state.threads.slice();
  threads[threadIndex] = {
    ...thread,
    status: "working" as const,
    attention: "working" as const,
    activeTurnStartedAt,
    lastTurnEndedAt: undefined,
  };
  return {
    threads,
    ...(nextCompletedTurns !== state.runtimeCompletedTurnsByThread
      ? { runtimeCompletedTurnsByThread: nextCompletedTurns }
      : {}),
  };
}

function isLiveAssistantActivity(
  state: RuntimeEventState,
  threadId: string,
  event: RuntimeEvent,
): boolean {
  // A provider may publish conversation messages independently of agent work.
  // Check the stored payload for deltas as well as the initial message.
  const payload =
    event.type === "item.started"
      ? event.payload
      : "itemId" in event
        ? state.runtimeItemsByIdByThread[threadId]?.[event.itemId]?.payload
        : undefined;
  if (
    payload &&
    typeof payload === "object" &&
    "turnIndependent" in payload &&
    payload.turnIndependent === true
  )
    return false;
  if (event.type === "item.started") {
    return (
      event.itemType !== "user_message" &&
      event.itemType !== "error" &&
      event.itemType !== "plan" &&
      event.itemType !== "goal" &&
      event.itemType !== "provider_handoff" &&
      event.itemType !== "model_switch"
    );
  }
  if (event.type !== "item.updated" && event.type !== "content.delta") return false;
  const item = state.runtimeItemsByIdByThread[threadId]?.[event.itemId];
  return (
    item !== undefined &&
    item.state !== "completed" &&
    item.type !== "user_message" &&
    item.type !== "plan" &&
    item.type !== "goal" &&
    item.type !== "provider_handoff" &&
    item.type !== "model_switch"
  );
}

function parseTurnMs(iso: string | undefined): number | null {
  if (!iso) return null;
  const ms = new Date(iso).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function removeCompletedTurnWindow(
  turnsByThread: RuntimeEventSlice["runtimeCompletedTurnsByThread"],
  threadId: string,
  startedAt: number,
  endedAt: number,
): RuntimeEventSlice["runtimeCompletedTurnsByThread"] {
  const turns = turnsByThread[threadId];
  if (!turns?.length) return turnsByThread;
  const filtered = turns.filter((turn) => turn.startedAt !== startedAt || turn.endedAt !== endedAt);
  if (filtered.length === turns.length) return turnsByThread;
  if (filtered.length > 0) {
    return { ...turnsByThread, [threadId]: filtered };
  }
  const { [threadId]: _removed, ...rest } = turnsByThread;
  return rest;
}

/**
 * Grouping decisions in the timeline depend on item identity, type, and
 * (for tool calls) `payload.name`. None of those change during `content.delta`
 * or request events, so the timeline cache stays valid through pure streaming.
 * Everything else conservatively bumps the version.
 */
function eventAffectsStructuralVersion(
  event: RuntimeEvent,
  before?: RuntimeChatItem,
  after?: RuntimeChatItem,
): boolean {
  switch (event.type) {
    case "content.delta":
      // A late delta can make a previously hidden completed message visible.
      return (
        event.stream === "assistant_text" &&
        before?.type === "assistant_message" &&
        before.state === "completed" &&
        after !== undefined &&
        isVisibleRuntimeItem(before) !== isVisibleRuntimeItem(after)
      );
    case "item.started":
    case "item.updated":
    case "item.completed":
    case "turn.completed":
    case "runtime.truncated":
    case "error":
      return true;
    case "warning":
      // A notice appends an item; a hidden warning changes nothing.
      return event.presentation === "notice";
    default:
      return false;
  }
}

function applyRuntimeEventToRuntimeState(
  state: RuntimeEventState,
  threadId: string,
  event: RuntimeEvent,
  currentBytes: number,
): Partial<RuntimeEventState> {
  if (isRuntimeItemEvent(event)) {
    return applyRuntimeItemEvents(state, threadId, [event], false, currentBytes)?.state ?? {};
  }

  switch (event.type) {
    case "runtime.truncated": {
      const patch = applyRuntimeTruncation(state, threadId, event);
      if (!patch.runtimeItemsByIdByThread) return patch;
      return {
        ...patch,
        runtimeBytesByThread: withThreadRuntimeBytes(
          state.runtimeBytesByThread,
          threadId,
          estimateThreadRuntimeItemBytes(
            patch.runtimeItemIdsByThread?.[threadId],
            patch.runtimeItemsByIdByThread[threadId],
          ),
        ),
      };
    }

    case "session.started":
      // No item state to mutate. Status flows through the existing thread-state channel.
      return {};

    case "warning":
      // Warnings stay out of the thread unless the producer asks for a notice;
      // a notice reuses the error item (and its dock) with a warning severity.
      return event.presentation === "notice"
        ? appendErrorItem(
            state,
            threadId,
            { message: event.message, severity: "warning" },
            currentBytes,
          )
        : {};

    case "session.exited":
      // Background work dies with the agent process; nothing will ever report
      // it drained, so the list must not outlive the session.
      return replaceBackgroundTasks(state, threadId, "session.exited", []);

    case "background_tasks.changed":
      return replaceBackgroundTasks(state, threadId, event.type, event.tasks);

    case "usage.spent":
      // Token consumption is persisted by the main-process usage ledger; the
      // renderer keeps no token state (the dock reads context.updated only).
      return {};

    case "turn.started":
      // Mark the runtime turn open so live activity may (re)open the GUI turn.
      // No item state to mutate; status flows through the thread-state channel.
      if (state.runtimeOpenTurnByThread[threadId] === true) return {};
      return {
        runtimeOpenTurnByThread: {
          ...state.runtimeOpenTurnByThread,
          [threadId]: true,
        },
      };

    case "turn.completed": {
      // Mark the runtime turn closed. Trailing live events that land after this
      // (e.g. on the persistent plan item, after the turn's `idle` status) must
      // NOT reopen the settled GUI turn — that left a stale "working" until the
      // next thread-switch snapshot reconcile.
      const closeTurnPatch =
        state.runtimeOpenTurnByThread[threadId] === false
          ? {}
          : {
              runtimeOpenTurnByThread: {
                ...state.runtimeOpenTurnByThread,
                [threadId]: false,
              },
            };
      if (event.state !== "interrupted" && event.state !== "cancelled") return closeTurnPatch;
      return {
        ...closeTurnPatch,
        ...pruneTrailingInterruptedReasoningItems(state, threadId),
      };
    }

    case "context.updated": {
      const prev = state.runtimeContextByThread[threadId];
      const next = mergeContextUsage(prev, event.usage);
      if (areContextUsagesEqual(prev, next)) return {};
      return {
        runtimeContextByThread: {
          ...state.runtimeContextByThread,
          [threadId]: next,
        },
      };
    }

    case "request.opened": {
      const existing = state.runtimeRequestsByThread[threadId] ?? [];
      const filtered = existing.filter((r) => r.requestId !== event.requestId);
      const open: OpenRuntimeRequest = {
        requestId: event.requestId,
        threadId,
        requestType: event.requestType,
        payload: event.payload,
        receivedAt: new Date().toISOString(),
      };
      return {
        runtimeRequestsByThread: {
          ...state.runtimeRequestsByThread,
          [threadId]: [...filtered, open],
        },
      };
    }

    case "request.resolved": {
      const list = state.runtimeRequestsByThread[threadId];
      if (!list) return {};
      const next = list.filter((r) => r.requestId !== event.requestId);
      if (next.length === list.length) return {};
      return {
        runtimeRequestsByThread: {
          ...state.runtimeRequestsByThread,
          [threadId]: next,
        },
      };
    }

    case "error":
      return appendErrorItem(
        state,
        threadId,
        {
          message: event.message,
          ...(event.reason ? { reason: event.reason } : {}),
        },
        currentBytes,
      );

    default:
      return {};
  }
}

/** Append a completed `error` item (an error, or a notice with warning severity). */
function appendErrorItem(
  state: RuntimeEventState,
  threadId: string,
  payload: ErrorItemPayload,
  currentBytes: number,
): Partial<RuntimeEventState> {
  const existingIds = state.runtimeItemIdsByThread[threadId] ?? [];
  const existingItems = state.runtimeItemsByIdByThread[threadId] ?? {};
  const item: RuntimeChatItem = {
    id: `err-${crypto.randomUUID()}`,
    type: "error",
    state: "completed",
    payload,
    streams: {},
  };
  return {
    runtimeItemIdsByThread: {
      ...state.runtimeItemIdsByThread,
      [threadId]: [...existingIds, item.id],
    },
    runtimeItemsByIdByThread: {
      ...state.runtimeItemsByIdByThread,
      [threadId]: { ...existingItems, [item.id]: item },
    },
    runtimeBytesByThread: withThreadRuntimeBytes(
      state.runtimeBytesByThread,
      threadId,
      currentBytes + estimateRuntimeChatItemEntryBytes(item),
    ),
  };
}

/** REPLACE the thread's live background task list; an empty list drops the key. */
function replaceBackgroundTasks(
  state: RuntimeEventState,
  threadId: string,
  eventType: string,
  tasks: readonly BackgroundTask[],
): Partial<RuntimeEventState> {
  const prev = state.runtimeBackgroundTasksByThread[threadId];
  const next = applyBackgroundTaskReduce({
    eventType,
    incoming: tasks,
    previous: prev ?? null,
  });
  if (next === null) {
    if (!prev) return {};
    const { [threadId]: _dropped, ...rest } = state.runtimeBackgroundTasksByThread;
    return { runtimeBackgroundTasksByThread: rest };
  }
  if (next === prev) return {};
  return {
    runtimeBackgroundTasksByThread: {
      ...state.runtimeBackgroundTasksByThread,
      [threadId]: next.map((task) => ({ ...task })),
    },
  };
}

function mergeContextUsage(
  prev: ThreadContextUsage | undefined,
  usage: ThreadContextUsage,
): ThreadContextUsage {
  return {
    ...(prev ?? {}),
    ...usage,
    ...(usage.breakdown ? { breakdown: usage.breakdown } : {}),
  };
}

function areContextUsagesEqual(
  left: ThreadContextUsage | undefined,
  right: ThreadContextUsage,
): boolean {
  if (!left) return false;
  if (left.usedTokens !== right.usedTokens || left.maxTokens !== right.maxTokens) return false;
  const leftBreakdown = left.breakdown ?? [];
  const rightBreakdown = right.breakdown ?? [];
  if (leftBreakdown.length !== rightBreakdown.length) return false;
  return leftBreakdown.every((entry, index) => {
    const other = rightBreakdown[index];
    return other?.id === entry.id && other.label === entry.label && other.tokens === entry.tokens;
  });
}

function pruneTrailingInterruptedReasoningItems(
  state: RuntimeEventState,
  threadId: string,
): Partial<RuntimeEventState> {
  const ids = state.runtimeItemIdsByThread[threadId];
  const items = state.runtimeItemsByIdByThread[threadId];
  if (!ids?.length || !items) return {};

  const dropIds = new Set<string>();
  for (let idx = ids.length - 1; idx >= 0; idx -= 1) {
    const id = ids[idx]!;
    const item = items[id];
    if (!item) break;
    if (item.type === "plan" || item.type === "error" || item.parentItemId) continue;
    if (item.type !== "reasoning") break;
    dropIds.add(id);
  }
  if (dropIds.size === 0) return {};

  const remainingItems: Record<string, RuntimeChatItem> = {};
  for (const [id, item] of Object.entries(items)) {
    if (!dropIds.has(id)) remainingItems[id] = item;
  }
  const remainingIds = ids.filter((id) => !dropIds.has(id));
  return {
    runtimeItemIdsByThread: {
      ...state.runtimeItemIdsByThread,
      [threadId]: remainingIds,
    },
    runtimeItemsByIdByThread: {
      ...state.runtimeItemsByIdByThread,
      [threadId]: remainingItems,
    },
    runtimeBytesByThread: withThreadRuntimeBytes(
      state.runtimeBytesByThread,
      threadId,
      estimateThreadRuntimeItemBytes(remainingIds, remainingItems),
    ),
  };
}

export function mergeCompletedTurns(
  existing: ReadonlyArray<CompletedTurnRecord>,
  incoming: ReadonlyArray<CompletedTurnRecord>,
): ReadonlyArray<CompletedTurnRecord> {
  if (incoming.length === 0) return existing;
  const byWindow = new Map<string, CompletedTurnRecord>();
  let changed = false;
  for (const turn of existing) {
    const key = completedTurnWindowKey(turn);
    const current = byWindow.get(key);
    if (!current) {
      byWindow.set(key, turn);
      continue;
    }
    changed = true;
    const preferred = preferCompletedTurn(current, turn);
    if (preferred !== current) byWindow.set(key, preferred);
  }
  for (const turn of incoming) {
    const key = completedTurnWindowKey(turn);
    const current = byWindow.get(key);
    if (!current) {
      byWindow.set(key, turn);
      changed = true;
      continue;
    }
    const preferred = preferCompletedTurn(current, turn);
    if (preferred !== current) {
      byWindow.set(key, preferred);
      changed = true;
    }
  }
  if (!changed) return existing;
  return [...byWindow.values()].sort((a, b) => a.startedAt - b.startedAt || a.endedAt - b.endedAt);
}

function completedTurnWindowKey(turn: CompletedTurnRecord): string {
  return `${turn.startedAt}:${turn.endedAt}`;
}

function preferCompletedTurn(
  current: CompletedTurnRecord,
  incoming: CompletedTurnRecord,
): CompletedTurnRecord {
  if (!current.anchorItemId && incoming.anchorItemId) return incoming;
  return current;
}

/** Shallow-merge two payloads so item.updated layers on top of started. */
function mergePayload(prev: unknown, next: unknown): unknown {
  if (!prev || typeof prev !== "object") return next;
  if (!next || typeof next !== "object") return next;
  return {
    ...(prev as Record<string, unknown>),
    ...(next as Record<string, unknown>),
  };
}
