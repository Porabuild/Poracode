import { captureRendererException } from "../diagnostics/sentry";
import { useAppStore } from "./appStore";
import {
  alignThreadRuntimeHistoryControl,
  readThreadRuntimeItemsOlderPage,
} from "./chatRuntimePersister";
import { compactRuntimeItemsForHydration } from "./runtimeHistoryCompaction";
import {
  isRuntimeHistoryBoundaryCurrent,
  runtimeHistoryBoundary,
  type RuntimeHistoryBoundary,
} from "./runtimeHistoryBoundary";
import { runtimeWindowPageCursor } from "./runtimeHistoryPaging";
import { toRuntimeChatItem, type RuntimeChatItem } from "./slices/runtimeEventSlice";
import {
  isHistoryIndexItem,
  overlayRuntimeItems,
  useThreadHistoryIndexStore,
  type ThreadHistoryIndexEntry,
} from "./threadHistoryIndexStore";

export function currentThreadHistoryIndexEntry(
  threadId: string,
): ThreadHistoryIndexEntry | undefined {
  return useThreadHistoryIndexStore.getState().byThreadId[threadId];
}

export function useThreadHistoryIndexEntry(
  threadId: string | undefined,
): ThreadHistoryIndexEntry | undefined {
  return useThreadHistoryIndexStore((state) => (threadId ? state.byThreadId[threadId] : undefined));
}

interface InFlightIndexLoad {
  generation: object;
  promise: Promise<void>;
  controller: AbortController;
}

const inFlightIndexLoads = new Map<string, InFlightIndexLoad>();

export function loadThreadHistoryIndex(threadId: string): Promise<void> {
  const boundary = runtimeHistoryBoundary(threadId);
  const generation = boundary.generation;
  const inFlight = inFlightIndexLoads.get(threadId);
  if (inFlight?.generation === generation) return inFlight.promise;
  const existing = currentThreadHistoryIndexEntry(threadId);
  if (existing && existing.boundary === boundary && existing.generation === generation) {
    if (existing.status === "complete") return Promise.resolve();
    if (existing.status === "loading") {
      const pending = inFlightIndexLoads.get(threadId);
      if (pending?.generation === generation) return pending.promise;
    }
  }
  // Nothing to walk yet. Registering this as in flight would make the request
  // that follows once the position is known join an empty load.
  if (!boundary.unlocatedControl && runtimeWindowPageCursor(threadId) === undefined)
    return Promise.resolve();
  // Failed (or generation-mismatched) entries retry from scratch.
  inFlightIndexLoads.get(threadId)?.controller.abort();
  const controller = new AbortController();
  const promise = walkThreadHistoryIndex(threadId, boundary, generation, controller);
  inFlightIndexLoads.set(threadId, { generation, promise, controller });
  void promise
    .catch(() => undefined)
    .finally(() => {
      const current = inFlightIndexLoads.get(threadId);
      if (current?.promise === promise) inFlightIndexLoads.delete(threadId);
    });
  return promise;
}

export function ensureThreadHistoryIndexLoaded(threadId: string): void {
  void loadThreadHistoryIndex(threadId).catch(() => undefined);
}

async function walkThreadHistoryIndex(
  threadId: string,
  boundary: RuntimeHistoryBoundary,
  generation: object,
  controller: AbortController,
): Promise<void> {
  const { signal } = controller;
  let lastEntry = currentThreadHistoryIndexEntry(threadId);
  const isSuperseded = (): boolean =>
    signal.aborted ||
    !isRuntimeHistoryBoundaryCurrent(threadId, boundary, generation) ||
    (currentThreadHistoryIndexEntry(threadId) !== lastEntry && !ownsCurrentEntry());
  // Rows trimmed from the live window mid-walk replace the entry this walk
  // published, which does not supersede it.
  const ownsCurrentEntry = (): boolean =>
    currentThreadHistoryIndexEntry(threadId)?.walk === controller;

  const publish = (entry: Omit<ThreadHistoryIndexEntry, "walk" | "trimmed">): void => {
    // Retrying a failed walk of the same history keeps its trimmed rows too.
    const current = currentThreadHistoryIndexEntry(threadId);
    const trimmed =
      current?.boundary === boundary && current.generation === generation
        ? current.trimmed
        : undefined;
    lastEntry = {
      ...entry,
      walk: controller,
      ...(trimmed ? { trimmed, items: overlayRuntimeItems(entry.items, trimmed) } : {}),
    };
    useThreadHistoryIndexStore.getState().setThreadHistoryIndexEntry(threadId, lastEntry);
  };

  const chunks: RuntimeChatItem[][] = [];
  let accumulatedCount = 0;
  const buildAccumulated = (): RuntimeChatItem[] => {
    const out: RuntimeChatItem[] = new Array(accumulatedCount);
    let offset = 0;
    for (let i = chunks.length - 1; i >= 0; i--) {
      const chunk = chunks[i]!;
      for (let j = 0; j < chunk.length; j++) out[offset + j] = chunk[j]!;
      offset += chunk.length;
    }
    return out;
  };
  try {
    if (boundary.unlocatedControl) {
      await alignThreadRuntimeHistoryControl(threadId);
      if (isSuperseded()) return;
    }
    let cursor = runtimeWindowPageCursor(threadId);
    if (cursor === undefined) return;
    if (cursor === null) {
      publish({ status: "complete", items: [], boundary, generation });
      return;
    }
    if (isSuperseded()) return;
    const previous =
      lastEntry && lastEntry.boundary === boundary && lastEntry.generation === generation
        ? lastEntry.items
        : undefined;
    publish({
      status: "loading",
      items: previous ? [...previous] : [],
      boundary,
      generation,
    });
    let inLoopPublished = false;
    let nextThreshold = 0;
    const seen = new Set<string>(useAppStore.getState().runtimeItemIdsByThread[threadId] ?? []);
    while (cursor !== null) {
      if (isSuperseded()) return;
      const page = await readThreadRuntimeItemsOlderPage(threadId, cursor, signal, {
        targetTimelineEntryCount: 100,
      });
      if (!page) throw new Error("Runtime history page is unavailable.");
      const { nextCursor } = page;
      if (
        nextCursor !== null &&
        (!Number.isSafeInteger(nextCursor) || nextCursor < 0 || nextCursor >= cursor)
      ) {
        throw new Error("Runtime history page cursor did not advance.");
      }
      if (isSuperseded()) return;
      const converted = compactRuntimeItemsForHydration(page.items.map(toRuntimeChatItem));
      const fresh: RuntimeChatItem[] = [];
      for (const item of converted) {
        if (!isHistoryIndexItem(item)) continue;
        if (seen.has(item.id)) continue;
        fresh.push(item);
      }
      for (const item of fresh) seen.add(item.id);
      if (fresh.length > 0) {
        chunks.push(fresh);
        accumulatedCount += fresh.length;
      }
      if (!inLoopPublished || accumulatedCount >= nextThreshold) {
        publish({ status: "loading", items: buildAccumulated(), boundary, generation });
        inLoopPublished = true;
        nextThreshold = Math.max(accumulatedCount * 2, accumulatedCount + 250);
      }
      cursor = nextCursor;
    }
    if (isSuperseded()) return;
    publish({ status: "complete", items: buildAccumulated(), boundary, generation });
  } catch (error) {
    if (isSuperseded()) return;
    publish({ status: "failed", items: buildAccumulated(), boundary, generation });
    console.warn("[chat] failed to load thread history index for thread %s", threadId, error);
    captureRendererException(error, { featureArea: "runtime-persistence" });
  }
}

interface MergedRuntimeView {
  itemIds: readonly string[];
  itemsById: Record<string, RuntimeChatItem>;
}

interface MergedIdsCache {
  itemIds: readonly string[];
  entryItems: readonly RuntimeChatItem[];
  olderFiltered: readonly RuntimeChatItem[];
  mergedIds: readonly string[];
}

interface MergedByIdCache {
  itemsById: Record<string, RuntimeChatItem>;
  entryItems: readonly RuntimeChatItem[];
  olderFiltered: readonly RuntimeChatItem[];
  result: MergedRuntimeView;
}

const mergedIdsCaches = new Map<string, MergedIdsCache>();
const mergedByIdCaches = new Map<string, MergedByIdCache>();
const MAX_MERGED_CACHES = 8;

function lruGet<Value>(map: Map<string, Value>, threadId: string): Value | undefined {
  const value = map.get(threadId);
  if (value !== undefined) {
    map.delete(threadId);
    map.set(threadId, value);
  }
  return value;
}

function lruSet<Value>(map: Map<string, Value>, threadId: string, value: Value): void {
  map.delete(threadId);
  map.set(threadId, value);
  while (map.size > MAX_MERGED_CACHES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function mergedRuntimeItemsView(
  threadId: string,
  itemIds: readonly string[],
  itemsById: Record<string, RuntimeChatItem>,
  entry: ThreadHistoryIndexEntry | undefined,
): MergedRuntimeView {
  if (
    !entry ||
    entry.items.length === 0 ||
    !isRuntimeHistoryBoundaryCurrent(
      threadId,
      entry.boundary as RuntimeHistoryBoundary,
      entry.generation,
    )
  ) {
    return { itemIds, itemsById };
  }
  let idsCache = lruGet(mergedIdsCaches, threadId);
  if (!idsCache || idsCache.itemIds !== itemIds || idsCache.entryItems !== entry.items) {
    const loadedIds = new Set(itemIds);
    const olderFiltered = entry.items.filter((item) => !loadedIds.has(item.id));
    const mergedIds =
      olderFiltered.length === 0 ? itemIds : [...olderFiltered.map((item) => item.id), ...itemIds];
    idsCache = { itemIds, entryItems: entry.items, olderFiltered, mergedIds };
    lruSet(mergedIdsCaches, threadId, idsCache);
  }
  if (idsCache.olderFiltered.length === 0) {
    return { itemIds: idsCache.mergedIds, itemsById };
  }
  const byIdCache = lruGet(mergedByIdCaches, threadId);
  if (
    byIdCache &&
    byIdCache.itemsById === itemsById &&
    byIdCache.entryItems === entry.items &&
    byIdCache.olderFiltered === idsCache.olderFiltered
  ) {
    return byIdCache.result;
  }
  const mergedById: Record<string, RuntimeChatItem> = Object.fromEntries(
    idsCache.olderFiltered.map((item) => [item.id, item]),
  );
  for (const [id, item] of Object.entries(itemsById)) mergedById[id] = item;
  const result: MergedRuntimeView = { itemIds: idsCache.mergedIds, itemsById: mergedById };
  lruSet(mergedByIdCaches, threadId, {
    itemsById,
    entryItems: entry.items,
    olderFiltered: idsCache.olderFiltered,
    result,
  });
  return result;
}
