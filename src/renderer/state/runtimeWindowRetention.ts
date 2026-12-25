import {
  isThreadTurnActive,
  isWorkflowRunLive,
  type Thread,
  type ToolCallPayload,
} from "@/shared/contracts";
import { isDelegatedAgentTool, isWorkflowTool } from "@/shared/toolCallClassification";
import { clearRuntimeItemStoreSelectorCacheForThread } from "../components/thread/ChatPane/chatPaneSelectors";
import { parseWorkflowInfo } from "../components/thread/ChatPane/parts/items/workflowDisplay";
import { selectRetainedThreadPlanControlIds } from "../components/thread/threadTodoState";
import { useAppStore } from "./appStore";
import type { RuntimeChatItem } from "./slices/runtimeEventSlice";
import type { AppStoreState } from "./slices/shared";
import { compactRuntimeItemsForHydration } from "./runtimeHistoryCompaction";
import { indexTrimmedRuntimeItems } from "./threadHistoryIndexStore";
import { useWorkflowRunStore } from "./workflowRunStore";
import {
  forgetRuntimeHistoryBoundary,
  isRuntimeHistoryAnchor,
  notifyRuntimeHistoryBoundaryChanged,
  observeRuntimeHistoryGoalEra,
  runtimeHistoryBoundary,
} from "./runtimeHistoryBoundary";

// These are UTF-16 size estimates, including JSON payloads and per-item
// overhead; they are neither UTF-8 byte counts nor a hard heap ceiling.
const VISIBLE_WINDOW_TAIL_BYTES = 6 * 1024 * 1024;
const VISIBLE_WINDOW_PAGED_PROTECTED_BYTES = 2 * 1024 * 1024;
const WINDOW_BOUND_MIN_GROWTH_ITEMS = 400;
const WINDOW_BOUND_PASS_INTERVAL_MS = 5_000;
export const MAX_CACHED_COMPLETED_TURN_RECORDS = 500;

/** Payload sizes are stable while content deltas stream; cache by identity. */
const payloadByteEstimates = new WeakMap<object, number>();

function estimatePayloadBytes(payload: unknown): number {
  if (payload === undefined) return 0;
  if (payload === null) return 4;
  if (typeof payload !== "object") return 8;
  const cached = payloadByteEstimates.get(payload);
  if (cached !== undefined) return cached;
  let bytes = 1024;
  try {
    bytes = JSON.stringify(payload)?.length ?? 0;
  } catch {
    bytes = 1024;
  }
  payloadByteEstimates.set(payload, bytes);
  return bytes;
}

interface ThreadWindowLedger {
  measuredCount: number;
  lastPassAtMs: number;
  /** Map insertion order is the order of explicit page requests (FIFO). */
  pagedProtectedSizes: Map<string, number>;
  paging: boolean;
  /** Earliest live item ID that extended retention past the unpinned tail. */
  pinnedLiveItemId: string | null;
}

interface ThreadLivenessContext {
  readonly thread: Thread | undefined;
  readonly threadTerminated: boolean;
  readonly openTurn: boolean | undefined;
  readonly lastCompletedTurnAnchorIndex: number;
}

// Disposable session-local metadata. Runtime items/turns and these ledgers
// are excluded from app-store persistence; no versioned shape changes.
const threadWindowLedgers = new Map<string, ThreadWindowLedger>();

function estimateRuntimeItemBytes(item: RuntimeChatItem | undefined): number {
  if (!item) return 0;
  let bytes = 96 + estimatePayloadBytes(item.payload);
  for (const value of Object.values(item.streams)) bytes += value.length;
  return bytes;
}

function getThreadWindowLedger(threadId: string): ThreadWindowLedger {
  let ledger = threadWindowLedgers.get(threadId);
  if (!ledger) {
    ledger = {
      measuredCount: 0,
      lastPassAtMs: 0,
      pagedProtectedSizes: new Map(),
      paging: false,
      pinnedLiveItemId: null,
    };
    threadWindowLedgers.set(threadId, ledger);
  }
  return ledger;
}

export function hasPinnedLiveRuntimeWindow(threadId: string): boolean {
  return threadWindowLedgers.get(threadId)?.pinnedLiveItemId != null;
}

export function forgetThreadWindowLedger(threadId: string): void {
  threadWindowLedgers.delete(threadId);
  forgetRuntimeHistoryBoundary(threadId);
}

/** A pending explicit read owns its retained boundary until it settles. */
export function setRuntimeWindowPaging(threadId: string, paging: boolean): void {
  const ledger = paging ? getThreadWindowLedger(threadId) : threadWindowLedgers.get(threadId);
  if (ledger) ledger.paging = paging;
}

function capPagedProtection(ledger: ThreadWindowLedger): void {
  let bytes = 0;
  for (const size of ledger.pagedProtectedSizes.values()) bytes += size;
  for (const [id, size] of ledger.pagedProtectedSizes) {
    if (bytes <= VISIBLE_WINDOW_PAGED_PROTECTED_BYTES) break;
    // A single oversized requested row remains readable until navigation.
    if (ledger.pagedProtectedSizes.size === 1) break;
    ledger.pagedProtectedSizes.delete(id);
    bytes -= size;
  }
}

/** Protect the most recently requested pages, independently of their position. */
export function markRuntimeItemsPaged(threadId: string, items: readonly RuntimeChatItem[]): void {
  if (items.length === 0) return;
  const ledger = getThreadWindowLedger(threadId);
  for (const item of items) {
    // Hidden controls do not represent a reader's visible page.
    if (item.type !== "goal" && item.type !== "plan")
      ledger.pagedProtectedSizes.set(item.id, estimateRuntimeItemBytes(item));
  }
  capPagedProtection(ledger);
}

function buildThreadLivenessContext(
  state: AppStoreState,
  threadId: string,
  indices: ReadonlyMap<string, number>,
): ThreadLivenessContext {
  const thread = state.threads.find((row) => row.id === threadId);
  const openTurn = state.runtimeOpenTurnByThread[threadId];
  const threadTerminated =
    thread !== undefined &&
    (thread.status === "inactive" ||
      thread.status === "error" ||
      thread.status === "finished" ||
      (thread.interruptedTurn !== undefined && !isThreadTurnActive(thread.status)));
  const completedTurns = state.runtimeCompletedTurnsByThread[threadId];
  let lastCompletedTurnAnchorIndex = -1;
  if (completedTurns?.length) {
    for (let index = completedTurns.length - 1; index >= 0; index -= 1) {
      const anchorId = completedTurns[index]?.anchorItemId;
      const anchorIndex = anchorId ? indices.get(anchorId) : undefined;
      if (anchorIndex !== undefined && anchorIndex > lastCompletedTurnAnchorIndex) {
        lastCompletedTurnAnchorIndex = anchorIndex;
      }
    }
  }
  return {
    thread,
    threadTerminated,
    openTurn,
    lastCompletedTurnAnchorIndex,
  };
}

function isLiveItem(item: RuntimeChatItem, index: number, context: ThreadLivenessContext): boolean {
  // Hidden dock controls (goals and plans) are retained sparsely via
  // `sparseControlIds` so an uncompleted plan never pins intervening history.
  if (item.type === "goal" || item.type === "plan") return false;
  if (item.type === "tool_call") {
    const payload = item.payload as ToolCallPayload | undefined;
    // Canonical tool completion can precede background work completion. Use
    // the same payload/manifest contract as the delegated-agent row and dock.
    if (payload && isWorkflowTool(payload)) {
      if (item.state !== "completed" || payload.status === "running") {
        return item.observedLive === true && !context.threadTerminated;
      }
      if (item.observedLive !== true) return false;
      if (!parseWorkflowInfo(payload).manifestPath) return false;
      const run = useWorkflowRunStore.getState().byItemId[item.id]?.run;
      return !run || isWorkflowRunLive(run);
    }
    if (payload && isDelegatedAgentTool(payload)) {
      // A sub-agent row outlives canonical completion only while its run is
      // observable AND the thread is still alive. Thread termination settles
      // every delegated row, exactly like other live items.
      return (
        !context.threadTerminated && (item.state !== "completed" || payload.status === "running")
      );
    }
    if (item.state === "completed" && payload?.status !== "running") {
      return false;
    }
  } else if (item.state === "completed") {
    return false;
  }

  if (context.threadTerminated) return false;
  const turnIndependent =
    (item.payload as { readonly turnIndependent?: boolean } | undefined)?.turnIndependent === true;
  if (turnIndependent && item.observedLive === true) return true;
  if (context.openTurn === false) return false;
  if (index <= context.lastCompletedTurnAnchorIndex) return false;
  if (item.observedLive === true) return true;
  return context.thread !== undefined && isThreadTurnActive(context.thread.status);
}

/**
 * Keep a contiguous ordinary suffix plus the latest hidden goal/plan controls.
 * Live/workflow rows, reader pages and ancestry may extend that suffix; a
 * normal goal or persistent plan never protects the completed history between
 * it and the tail. Controls stay before the tail until canonical paging locates
 * their rows.
 */
export function boundThreadRuntimeWindows(threadIds: readonly string[]): void {
  for (const threadId of new Set(threadIds)) {
    const state = useAppStore.getState();
    const itemIds = state.runtimeItemIdsByThread[threadId];
    if (!itemIds) {
      forgetThreadWindowLedger(threadId);
      continue;
    }
    const ledger = getThreadWindowLedger(threadId);
    const boundary = runtimeHistoryBoundary(threadId);
    if (ledger.paging) {
      boundThreadCompletedTurns(threadId, new Set());
      continue;
    }
    const items = state.runtimeItemsByIdByThread[threadId] ?? {};
    let indices: Map<string, number> | undefined;
    let liveness: ThreadLivenessContext | undefined;
    let livePinReleased = false;
    if (ledger.pinnedLiveItemId !== null) {
      const pinnedItem = items[ledger.pinnedLiveItemId];
      if (!pinnedItem) {
        livePinReleased = true;
      } else {
        indices = new Map(itemIds.map((id, index) => [id, index]));
        const pinnedIndex = indices.get(ledger.pinnedLiveItemId);
        if (pinnedIndex === undefined) {
          livePinReleased = true;
        } else {
          liveness = buildThreadLivenessContext(state, threadId, indices);
          livePinReleased = !isLiveItem(pinnedItem, pinnedIndex, liveness);
        }
      }
    }
    const now = Date.now();
    if (
      !livePinReleased &&
      now - ledger.lastPassAtMs < WINDOW_BOUND_PASS_INTERVAL_MS &&
      itemIds.length - ledger.measuredCount < WINDOW_BOUND_MIN_GROWTH_ITEMS
    )
      continue;
    ledger.lastPassAtMs = now;

    observeRuntimeHistoryGoalEra(boundary, itemIds, items);
    indices ??= new Map(itemIds.map((id, index) => [id, index]));
    liveness ??= buildThreadLivenessContext(state, threadId, indices);
    const retainedPlanIds = selectRetainedThreadPlanControlIds(itemIds, items);
    const sizes = new Map(itemIds.map((id) => [id, estimateRuntimeItemBytes(items[id])]));
    for (const id of ledger.pagedProtectedSizes.keys()) {
      if (!sizes.has(id)) ledger.pagedProtectedSizes.delete(id);
      else ledger.pagedProtectedSizes.set(id, sizes.get(id)!);
    }
    capPagedProtection(ledger);

    const keep = new Set(ledger.pagedProtectedSizes.keys());
    // A rejected read can leave resumable scan progress. Keep its source.
    if (boundary.scan?.boundaryItemId) keep.add(boundary.scan.boundaryItemId);
    const unpinnedKeep = new Set(keep);
    let tailBytes = 0;
    let tailFull = false;
    let seekingCurrentGoal = true;
    let currentGoalId: string | undefined;
    let earliestLiveId: string | null = null;
    for (let index = itemIds.length - 1; index >= 0; index -= 1) {
      const id = itemIds[index]!;
      const item = items[id];
      if (!item) continue;
      // The goal dock reads only the latest goal after the latest handoff,
      // including a cleared marker. Earlier completed goals are history.
      // Older goals leave with their handoff; canonical paging restores both
      // in source order, so history cannot resurrect a previous-era goal.
      if (item.type === "provider_handoff") seekingCurrentGoal = false;
      if (item.type === "goal" && seekingCurrentGoal) {
        currentGoalId = id;
        seekingCurrentGoal = false;
      }
      if (isLiveItem(item, index, liveness)) {
        keep.add(id);
        earliestLiveId = id;
      }
      if (boundary.sparseControlIds.has(id)) continue;
      const bytes = sizes.get(id)!;
      if (
        !tailFull &&
        (index === itemIds.length - 1 || tailBytes + bytes <= VISIBLE_WINDOW_TAIL_BYTES)
      ) {
        keep.add(id);
        unpinnedKeep.add(id);
        tailBytes += bytes;
      } else {
        tailFull = true;
      }
    }
    for (const id of retainedPlanIds) keep.add(id);
    if (currentGoalId) keep.add(currentGoalId);
    // An explicit reader page keeps its whole contiguous window: the rows
    // between the paged item and the tail are the transcript the reader is
    // looking at, and older paging cannot restore a middle hole. Live-pinned
    // suffixes still drop completed interior rows below; only reader
    // protections extend the contiguous suffix.
    let firstProtected = -1;
    for (const id of ledger.pagedProtectedSizes.keys()) {
      const index = indices.get(id);
      if (index !== undefined && (firstProtected < 0 || index < firstProtected)) {
        firstProtected = index;
      }
    }
    if (boundary.scan?.boundaryItemId) {
      const index = indices.get(boundary.scan.boundaryItemId);
      if (index !== undefined && (firstProtected < 0 || index < firstProtected)) {
        firstProtected = index;
      }
    }
    if (firstProtected >= 0) {
      for (let index = firstProtected; index < itemIds.length; index += 1) {
        keep.add(itemIds[index]!);
      }
    }
    // A live row or the bounded tail no longer pins every completed interior
    // row up to the end. Ancestors travel with their retained row (a running
    // sub-agent keeps its parent tool row); ancestors always precede children,
    // so one backward pass closes the chain.
    for (let index = itemIds.length - 1; index >= 0; index -= 1) {
      const item = items[itemIds[index]!];
      if (!item || !keep.has(item.id)) continue;
      const parentId = item.parentItemId;
      if (parentId && items[parentId]) keep.add(parentId);
    }
    let firstKept = itemIds.findIndex((id) => keep.has(id));
    if (firstKept < 0) firstKept = 0;
    const firstUnpinnedKept = itemIds.findIndex((id) => unpinnedKeep.has(id));
    ledger.pinnedLiveItemId =
      firstKept >= 0 && (firstUnpinnedKept < 0 || firstKept < firstUnpinnedKept)
        ? earliestLiveId
        : null;
    // Goals and plans are hidden dock controls, not page anchors. They stay
    // before the first retained ordinary row and are marked sparse so the
    // rebase boundary is an item canonical history can locate.
    const isControl = (id: string) => {
      const type = items[id]?.type;
      return type === "goal" || type === "plan";
    };
    let firstOrdinaryKept = itemIds.findIndex((id) => keep.has(id) && !isControl(id));
    if (firstOrdinaryKept < 0) firstOrdinaryKept = firstKept;
    // Renderer error rows have generated, non-durable IDs; out-of-window
    // goals may be pinned independently. Retain a durable predecessor so the
    // rebase has an ordered boundary before either kind of row.
    if (firstOrdinaryKept > 0 && !isRuntimeHistoryAnchor(items[itemIds[firstOrdinaryKept]!])) {
      firstOrdinaryKept -= 1;
      keep.add(itemIds[firstOrdinaryKept]!);
    }
    const prefix = itemIds.slice(0, firstOrdinaryKept);
    const controls = new Set(prefix.filter((id) => keep.has(id) && isControl(id)));
    const removedIds = new Set(itemIds.filter((id) => !keep.has(id)));
    if (removedIds.size > 0) {
      const removedOrdinaryAnchor = prefix.some(
        (id) => !controls.has(id) && !boundary.sparseControlIds.has(id),
      );
      // Hidden controls stay in place before the retained rows; everything
      // else outside the live set, ancestry and bounded tail is history.
      boundary.sparseControlIds = controls;
      if (removedOrdinaryAnchor) {
        boundary.needsRebase = true;
        boundary.scan = null;
        notifyRuntimeHistoryBoundaryChanged();
      }
      indexTrimmedRuntimeItems(
        threadId,
        compactRuntimeItemsForHydration(
          itemIds.flatMap((id) => (removedIds.has(id) && items[id] ? [items[id]] : [])),
        ),
      );
      // Drop every non-kept run, from the end so earlier indices stay valid.
      // The old contiguous suffix trim left completed interior rows pinned
      // for as long as a sub-agent or workflow kept running.
      const runs: Array<{ start: number; count: number }> = [];
      let runStart = -1;
      for (let index = 0; index < itemIds.length; index += 1) {
        if (keep.has(itemIds[index]!)) {
          if (runStart >= 0) {
            runs.push({ start: runStart, count: index - runStart });
            runStart = -1;
          }
        } else if (runStart < 0) {
          runStart = index;
        }
      }
      if (runStart >= 0) runs.push({ start: runStart, count: itemIds.length - runStart });
      for (let index = runs.length - 1; index >= 0; index -= 1) {
        const run = runs[index]!;
        useAppStore.getState().trimThreadRuntimeItems(threadId, run.start, run.count);
      }
      clearRuntimeItemStoreSelectorCacheForThread(threadId);
    }
    ledger.measuredCount = itemIds.length - removedIds.size;
    boundThreadCompletedTurns(threadId, removedIds);
  }
}

function boundThreadCompletedTurns(threadId: string, removedIds: ReadonlySet<string>): void {
  const turns = useAppStore.getState().runtimeCompletedTurnsByThread[threadId];
  if (!turns?.length) return;
  let kept =
    removedIds.size > 0
      ? turns.filter((turn) => !turn.anchorItemId || !removedIds.has(turn.anchorItemId))
      : turns;
  if (kept.length > MAX_CACHED_COMPLETED_TURN_RECORDS) {
    kept = kept.slice(-MAX_CACHED_COMPLETED_TURN_RECORDS);
  }
  if (kept !== turns) useAppStore.getState().replaceThreadCompletedTurns(threadId, kept);
}
