import type { Thread, ToolCallPayload } from "@/shared/contracts";
import {
  isCrossagentTool,
  isDelegatedAgentTool,
  isWorkflowTool,
  settledAgentToolStatus,
} from "@/shared/toolCallClassification";
import {
  isRuntimeHistoryBoundaryCurrent,
  type RuntimeHistoryBoundary,
} from "./runtimeHistoryBoundary";
import type { AppStoreState } from "./slices/shared";
import type { RuntimeChatItem } from "./slices/runtimeEventSlice";
import type { ThreadHistoryIndexEntry } from "./threadHistoryIndexStore";

function classifyActiveSubAgent(item: RuntimeChatItem): "workflow" | "native" | null {
  // Nested delegated agents belong to their owning Agent/Crossagent overlay.
  // Only root-level agent rows may affect the parent thread's composer dock or
  // sidebar liveness. Forwarded requests use a separate request channel and
  // intentionally remain visible at the parent level.
  if (item.parentItemId) return null;
  if (item.type !== "tool_call") return null;
  const payload = item.payload as ToolCallPayload | undefined;
  if (!payload || !isDelegatedAgentTool(payload)) return null;
  // Workflow tools complete on the parent SDK stream the moment they're
  // launched (background), but the real work continues for minutes. Keep
  // them in the active list as long as the SDK didn't reject the launch —
  // ActiveSubAgentTile subscribes to the manifest and auto-dismisses once
  // it sees a terminal status. Only for items streamed live THIS session:
  // a workflow replayed from history on thread reopen belongs to a process
  // that is gone (or long finished) and must not resurrect the composer dock.
  if (isWorkflowTool(payload)) {
    if (payload.status === "error" || item.observedLive !== true) return null;
    return "workflow";
  }
  if (item.state === "completed") return null;
  return "native";
}

interface ActiveSubAgentSelection {
  itemIds: readonly string[];
  hasActiveNativeSubAgent: boolean;
}

interface ActiveSubAgentCacheEntry extends ActiveSubAgentSelection {
  sourceItemIds: readonly string[];
  structuralVersion: number;
}

const activeSubAgentCache = new Map<string, ActiveSubAgentCacheEntry>();

const EMPTY_ACTIVE_SUB_AGENT_IDS = Object.freeze([]) as readonly string[];
const EMPTY_ACTIVE_SUB_AGENTS: ActiveSubAgentSelection = Object.freeze({
  itemIds: EMPTY_ACTIVE_SUB_AGENT_IDS,
  hasActiveNativeSubAgent: false,
});

/** Dock section grouping for a settled delegated-agent row. */
export type TerminalSubAgentKind = "subagent" | "crossagent";

export interface TerminalSubAgentParentSelection {
  itemIds: readonly string[];
  /** Parallel to `itemIds`. */
  kinds: readonly TerminalSubAgentKind[];
  /**
   * Parallel to `itemIds`: whether the settled run reported failure. Computed
   * inside the cached window/index scans so index-only rows — absent from the
   * hydrated window — still feed the collapsed overflow failure whisper.
   */
  failed: readonly boolean[];
}

const EMPTY_TERMINAL_SUB_AGENT_IDS = Object.freeze([]) as readonly string[];
const EMPTY_TERMINAL_SUB_AGENT_KINDS = Object.freeze([]) as readonly TerminalSubAgentKind[];
const EMPTY_TERMINAL_SUB_AGENT_FAILED = Object.freeze([]) as readonly boolean[];
const EMPTY_TERMINAL_SUB_AGENT_SELECTION: TerminalSubAgentParentSelection = Object.freeze({
  itemIds: EMPTY_TERMINAL_SUB_AGENT_IDS,
  kinds: EMPTY_TERMINAL_SUB_AGENT_KINDS,
  failed: EMPTY_TERMINAL_SUB_AGENT_FAILED,
});

function selectActiveSubAgents(state: AppStoreState, threadId: string): ActiveSubAgentSelection {
  const sourceItemIds = state.runtimeItemIdsByThread[threadId];
  if (!sourceItemIds?.length) return EMPTY_ACTIVE_SUB_AGENTS;
  const structuralVersion = state.runtimeStructuralVersionByThread?.[threadId] ?? 0;
  const cached = activeSubAgentCache.get(threadId);
  if (
    cached &&
    cached.sourceItemIds === sourceItemIds &&
    cached.structuralVersion === structuralVersion
  ) {
    return cached;
  }

  const items = state.runtimeItemsByIdByThread[threadId];
  const itemIds: string[] = [];
  let hasActiveNativeSubAgent = false;
  for (const id of sourceItemIds) {
    const item = items?.[id];
    if (!item) continue;
    const kind = classifyActiveSubAgent(item);
    if (!kind) continue;
    itemIds.push(id);
    if (kind === "native") hasActiveNativeSubAgent = true;
  }

  const result: ActiveSubAgentCacheEntry = {
    sourceItemIds,
    structuralVersion,
    itemIds: itemIds.length === 0 ? EMPTY_ACTIVE_SUB_AGENT_IDS : itemIds,
    hasActiveNativeSubAgent,
  };
  if (activeSubAgentCache.size > 200) activeSubAgentCache.clear();
  activeSubAgentCache.set(threadId, result);
  return result;
}

const activeNativeSubAgentThreadIdsCache = new WeakMap<
  readonly Thread[],
  {
    structuralVersions: AppStoreState["runtimeStructuralVersionByThread"];
    result: readonly string[];
  }
>();

export function selectActiveNativeSubAgentThreadIds(
  state: AppStoreState,
  threads: readonly Thread[],
): readonly string[] {
  const structuralVersions = state.runtimeStructuralVersionByThread;
  const cached = activeNativeSubAgentThreadIdsCache.get(threads);
  if (cached?.structuralVersions === structuralVersions) return cached.result;

  const result: string[] = [];
  for (const thread of threads) {
    if (selectThreadHasActiveNativeSubAgent(state, thread.id)) result.push(thread.id);
  }
  // Streaming replaces runtimeStructuralVersionByThread on every item event, so
  // the identity-keyed cache above misses continuously while a sub-agent runs.
  // Reuse the prior array when membership is unchanged (deterministic order —
  // threads are iterated identically) so consumers keep a stable reference and
  // the sidebar does not re-render/reallocate on every delta.
  let finalResult: readonly string[] = result.length === 0 ? EMPTY_ACTIVE_SUB_AGENT_IDS : result;
  if (
    cached &&
    cached.result.length === finalResult.length &&
    cached.result.every((id, i) => id === finalResult[i])
  ) {
    finalResult = cached.result;
  }
  activeNativeSubAgentThreadIdsCache.set(threads, {
    structuralVersions,
    result: finalResult,
  });
  return finalResult;
}

/**
 * Item ids of every currently-running sub-agent parent in the thread, in
 * chronological order. Drives the pinned `ActiveSubAgentTile` strip above the
 * composer. Cached by structural version so streaming deltas do not reallocate.
 */
export function selectActiveSubAgentParentItemIds(
  state: AppStoreState,
  threadId: string,
): readonly string[] {
  return selectActiveSubAgents(state, threadId).itemIds;
}

/**
 * Terminal gate shared by the window and history-index scans: a settled
 * root-level delegated-agent `tool_call`. Mirrors classifyActiveSubAgent's
 * gates for the completed state — completed item, delegated non-workflow
 * payload, and the payload no longer reporting "running". Returns the dock
 * section kind so both scans classify rows identically.
 */
function terminalSubAgentKindOf(item: RuntimeChatItem | undefined): TerminalSubAgentKind | null {
  if (!item || item.parentItemId || item.type !== "tool_call") return null;
  if (item.state !== "completed") return null;
  const payload = item.payload as ToolCallPayload | undefined;
  if (!payload || !isDelegatedAgentTool(payload) || isWorkflowTool(payload)) return null;
  if (payload.status === "running") return null;
  return isCrossagentTool(payload) ? "crossagent" : "subagent";
}

/**
 * Failure outcome for a row `terminalSubAgentKindOf` already accepted — the
 * same `settledAgentToolStatus` mapping the dock rows and whisper use.
 */
function terminalSubAgentFailed(item: RuntimeChatItem | undefined): boolean {
  if (!item) return false;
  return settledAgentToolStatus(item.payload as ToolCallPayload) === "failed";
}

/**
 * Settled delegated-agent rows within an already-resolved id/item view —
 * shared by the raw-window store selector and tests. `itemIds` is
 * chronological (newest last), so the scan walks it backwards.
 */
export function collectTerminalSubAgentParentItemIds(
  itemIds: readonly string[],
  itemsById: Record<string, RuntimeChatItem> | undefined,
): readonly string[] {
  const result: string[] = [];
  for (let index = itemIds.length - 1; index >= 0; index -= 1) {
    const id = itemIds[index]!;
    if (terminalSubAgentKindOf(itemsById?.[id]) !== null) result.push(id);
  }
  return result.length === 0 ? EMPTY_TERMINAL_SUB_AGENT_IDS : result;
}

// Bounded insertion-order LRU for the terminal-selection caches. The window
// side keys on (itemIds, structuralVersion) and may cover every mounted
// thread, so it gets the larger bound; the view-side caches mirror the
// history index's own 8-thread LRU — they hold selections derived from full
// merged history and must not pin evicted index entries.
const TERMINAL_WINDOW_CACHE_LIMIT = 64;
const TERMINAL_VIEW_CACHE_LIMIT = 8;

function cacheGet<Value>(cache: Map<string, Value>, threadId: string): Value | undefined {
  const value = cache.get(threadId);
  if (value !== undefined) {
    cache.delete(threadId);
    cache.set(threadId, value);
  }
  return value;
}

function cacheSet<Value>(
  cache: Map<string, Value>,
  threadId: string,
  value: Value,
  limit: number,
): void {
  cache.delete(threadId);
  cache.set(threadId, value);
  while (cache.size > limit) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function reuseTerminalSelection(
  previous: TerminalSubAgentParentSelection | undefined,
  itemIds: readonly string[],
  kinds: readonly TerminalSubAgentKind[],
  failed: readonly boolean[],
): TerminalSubAgentParentSelection {
  if (itemIds.length === 0) return EMPTY_TERMINAL_SUB_AGENT_SELECTION;
  if (
    previous &&
    previous.itemIds.length === itemIds.length &&
    previous.itemIds.every((id, index) => id === itemIds[index]) &&
    previous.kinds.every((kind, index) => kind === kinds[index]) &&
    previous.failed.every((flag, index) => flag === failed[index])
  ) {
    return previous;
  }
  return { itemIds, kinds, failed };
}

interface TerminalWindowCacheEntry {
  sourceItemIds: readonly string[];
  structuralVersion: number;
  selection: TerminalSubAgentParentSelection;
}

const terminalWindowCache = new Map<string, TerminalWindowCacheEntry>();

/**
 * Window-side terminal selection, cached by the same
 * (sourceItemIds, structuralVersion) keys as the active-agent selector —
 * content deltas do not bump the version, so streaming ticks stay cache
 * hits. `itemsById` content is trusted through that version, matching the
 * pre-split contract.
 */
function selectTerminalWindowSelection(
  threadId: string,
  sourceItemIds: readonly string[] | undefined,
  itemsById: Record<string, RuntimeChatItem> | undefined,
  structuralVersion: number,
): TerminalSubAgentParentSelection {
  if (!sourceItemIds?.length) return EMPTY_TERMINAL_SUB_AGENT_SELECTION;
  const cached = cacheGet(terminalWindowCache, threadId);
  if (
    cached &&
    cached.sourceItemIds === sourceItemIds &&
    cached.structuralVersion === structuralVersion
  ) {
    return cached.selection;
  }

  const itemIds: string[] = [];
  const kinds: TerminalSubAgentKind[] = [];
  const failed: boolean[] = [];
  for (let index = sourceItemIds.length - 1; index >= 0; index -= 1) {
    const id = sourceItemIds[index]!;
    const item = itemsById?.[id];
    const kind = terminalSubAgentKindOf(item);
    if (kind === null) continue;
    itemIds.push(id);
    kinds.push(kind);
    failed.push(terminalSubAgentFailed(item));
  }
  const selection = reuseTerminalSelection(cached?.selection, itemIds, kinds, failed);
  cacheSet(
    terminalWindowCache,
    threadId,
    { sourceItemIds, structuralVersion, selection },
    TERMINAL_WINDOW_CACHE_LIMIT,
  );
  return selection;
}

interface TerminalIndexCacheEntry {
  entryItems: readonly RuntimeChatItem[];
  selection: TerminalSubAgentParentSelection;
}

const terminalIndexCache = new Map<string, TerminalIndexCacheEntry>();

let terminalIndexScanCount = 0;

/** Test probe: index-side scans are the expensive full-history pass. */
export function __terminalSubAgentIndexScanCountForTest(): number {
  return terminalIndexScanCount;
}

/**
 * Index-side terminal selection over `entry.items` (chronological, oldest
 * first). Keyed by the items-array identity — the history walker only
 * replaces it when pagination progresses, so streaming deltas never rescan
 * full history here.
 */
function selectTerminalIndexSelection(
  threadId: string,
  entryItems: readonly RuntimeChatItem[],
): TerminalSubAgentParentSelection {
  const cached = cacheGet(terminalIndexCache, threadId);
  if (cached && cached.entryItems === entryItems) return cached.selection;
  terminalIndexScanCount += 1;

  const itemIds: string[] = [];
  const kinds: TerminalSubAgentKind[] = [];
  const failed: boolean[] = [];
  for (let index = entryItems.length - 1; index >= 0; index -= 1) {
    const item = entryItems[index]!;
    const kind = terminalSubAgentKindOf(item);
    if (kind === null) continue;
    itemIds.push(item.id);
    kinds.push(kind);
    failed.push(terminalSubAgentFailed(item));
  }
  const selection = reuseTerminalSelection(cached?.selection, itemIds, kinds, failed);
  cacheSet(terminalIndexCache, threadId, { entryItems, selection }, TERMINAL_VIEW_CACHE_LIMIT);
  return selection;
}

interface TerminalMergedCacheEntry {
  windowSelection: TerminalSubAgentParentSelection;
  windowItemIds: readonly string[] | undefined;
  indexSelection: TerminalSubAgentParentSelection;
  selection: TerminalSubAgentParentSelection;
}

const terminalMergedCache = new Map<string, TerminalMergedCacheEntry>();

/**
 * Window rows are all newer than index rows that are not also in the window
 * (the index only covers positions older than the hydrated cursor, and
 * window paging consumes the overlap), so newest-first order is window
 * terminals followed by deduped index terminals — the same order the old
 * merged-view scan produced.
 */
function mergeTerminalSelections(
  previous: TerminalSubAgentParentSelection | undefined,
  windowSelection: TerminalSubAgentParentSelection,
  windowItemIds: readonly string[] | undefined,
  indexSelection: TerminalSubAgentParentSelection,
): TerminalSubAgentParentSelection {
  if (indexSelection.itemIds.length === 0) return windowSelection;
  // Window wins for ANY overlapping id, not just terminal ones: a live
  // window copy in any state (active, running, non-terminal) shadows the
  // index's stale terminal copy, so one run can never list in both Active
  // and Older. `windowItemIds` shares the window cache's identity contract —
  // stable across content deltas, replaced on structural changes — so the
  // merged cache stays delta-cheap.
  const windowIds = windowItemIds?.length ? new Set(windowItemIds) : null;
  const keptIds: string[] = [];
  const keptKinds: TerminalSubAgentKind[] = [];
  const keptFailed: boolean[] = [];
  indexSelection.itemIds.forEach((id, index) => {
    if (windowIds?.has(id)) return;
    keptIds.push(id);
    keptKinds.push(indexSelection.kinds[index]!);
    keptFailed.push(indexSelection.failed[index]!);
  });
  if (keptIds.length === 0) return windowSelection;
  if (windowSelection.itemIds.length === 0 && keptIds.length === indexSelection.itemIds.length) {
    return indexSelection;
  }
  return reuseTerminalSelection(
    previous,
    [...windowSelection.itemIds, ...keptIds],
    [...windowSelection.kinds, ...keptKinds],
    [...windowSelection.failed, ...keptFailed],
  );
}

/**
 * Root-level delegated-agent rows that already settled — the right-panel
 * Agents dock surfaces the latest 4 inline when idle and keeps remaining rows
 * under its collapsed disclosure so finished conversations stay reopenable.
 * Raw-window scan retained for selectThreadHasDockContent; dock surfaces use the
 * view variant so history-indexed sessions are included. Cached by the same
 * source/structural keys; the prior array is reused when membership is
 * unchanged so subscribers keep a stable reference.
 */
export function selectTerminalSubAgentParentItemIds(
  state: AppStoreState,
  threadId: string,
): readonly string[] {
  return selectTerminalWindowSelection(
    threadId,
    state.runtimeItemIdsByThread[threadId],
    state.runtimeItemsByIdByThread[threadId],
    state.runtimeStructuralVersionByThread?.[threadId] ?? 0,
  ).itemIds;
}

/**
 * Terminal delegated-agent selection over the runtime view: the hydrated
 * window plus the loaded history index. Window and index candidates are
 * classified separately — the window side keys on (itemIds,
 * structuralVersion) and the index side on `entry.items` identity — so a
 * content-only streaming delta hits both caches and never rescans history.
 * A stale/superseded index boundary contributes nothing, matching
 * mergedRuntimeItemsView's fallback.
 */
export function selectTerminalSubAgentParentItemsInView(
  threadId: string,
  windowItemIds: readonly string[] | undefined,
  windowItemsById: Record<string, RuntimeChatItem> | undefined,
  structuralVersion: number,
  historyEntry: ThreadHistoryIndexEntry | undefined,
): TerminalSubAgentParentSelection {
  const windowSelection = selectTerminalWindowSelection(
    threadId,
    windowItemIds,
    windowItemsById,
    structuralVersion,
  );
  const indexItems =
    historyEntry &&
    historyEntry.items.length > 0 &&
    isRuntimeHistoryBoundaryCurrent(
      threadId,
      historyEntry.boundary as RuntimeHistoryBoundary,
      historyEntry.generation,
    )
      ? historyEntry.items
      : undefined;
  const indexSelection = indexItems
    ? selectTerminalIndexSelection(threadId, indexItems)
    : EMPTY_TERMINAL_SUB_AGENT_SELECTION;
  const cached = cacheGet(terminalMergedCache, threadId);
  if (
    cached &&
    cached.windowSelection === windowSelection &&
    cached.windowItemIds === windowItemIds &&
    cached.indexSelection === indexSelection
  ) {
    return cached.selection;
  }
  const selection = mergeTerminalSelections(
    cached?.selection,
    windowSelection,
    windowItemIds,
    indexSelection,
  );
  cacheSet(
    terminalMergedCache,
    threadId,
    { windowSelection, windowItemIds, indexSelection, selection },
    TERMINAL_VIEW_CACHE_LIMIT,
  );
  return selection;
}

/** True while the thread has at least one native provider sub-agent still running. */
export function selectThreadHasActiveNativeSubAgent(
  state: AppStoreState,
  threadId: string,
): boolean {
  return selectActiveSubAgents(state, threadId).hasActiveNativeSubAgent;
}
