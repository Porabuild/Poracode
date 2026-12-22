import { useCallback, useSyncExternalStore } from "react";
import { useAppStore } from "./appStore";
import { createThreadRuntimeItemSubscriptions } from "./threadRuntimeItemSubscriptions";
import { useThreadHistoryIndexStore } from "./threadHistoryIndexStore";
import {
  isRuntimeHistoryBoundaryCurrent,
  type RuntimeHistoryBoundary,
} from "./runtimeHistoryBoundary";
import type { RuntimeChatItem } from "./slices/runtimeEventSlice";

const subscribe = createThreadRuntimeItemSubscriptions(useAppStore);

// entry.items keeps one identity per index load; memoize an id lookup per
// array so every subscribed row (chat rows included) resolves in O(1)
// instead of scanning the whole history on each runtime delta.
const indexItemLookups = new WeakMap<
  readonly RuntimeChatItem[],
  ReadonlyMap<string, RuntimeChatItem>
>();

function readIndexedRuntimeItem(threadId: string, itemId: string) {
  const entry = useThreadHistoryIndexStore.getState().byThreadId[threadId];
  // Same staleness gate as mergedRuntimeItemsView: a superseded boundary
  // falls back to the hydrated window only.
  if (
    !entry ||
    !isRuntimeHistoryBoundaryCurrent(
      threadId,
      entry.boundary as RuntimeHistoryBoundary,
      entry.generation,
    )
  ) {
    return undefined;
  }
  let lookup = indexItemLookups.get(entry.items);
  if (!lookup) {
    lookup = new Map(entry.items.map((item) => [item.id, item]));
    indexItemLookups.set(entry.items, lookup);
  }
  return lookup.get(itemId);
}

function readThreadRuntimeItem(threadId: string, itemId: string | undefined) {
  if (itemId === undefined) return undefined;
  const item = useAppStore.getState().runtimeItemsByIdByThread[threadId]?.[itemId];
  // Dock rows can reference items that only exist in the loaded history
  // index — they have not been hydrated into the bounded runtime window.
  return item ?? readIndexedRuntimeItem(threadId, itemId);
}

const NOOP_UNSUBSCRIBE = () => {};

/** Item selectors for other threads never run on a live delta for this thread. */
export function useThreadRuntimeItem(threadId: string, itemId: string | undefined) {
  return useThreadRuntimeItemSelector(threadId, itemId, (item) => item);
}

export function useThreadRuntimeItemSelector<T>(
  threadId: string,
  itemId: string | undefined,
  select: (item: RuntimeChatItem | undefined) => T,
) {
  const subscribeItem = useCallback(
    (notify: () => void) => {
      if (itemId === undefined) return NOOP_UNSUBSCRIBE;
      const unsubscribeRuntime = subscribe(threadId, itemId, notify);
      const unsubscribeIndex = useThreadHistoryIndexStore.subscribe((state, previous) => {
        if (state.byThreadId[threadId] !== previous.byThreadId[threadId]) notify();
      });
      return () => {
        unsubscribeRuntime();
        unsubscribeIndex();
      };
    },
    [threadId, itemId],
  );
  return useSyncExternalStore(
    subscribeItem,
    () => select(readThreadRuntimeItem(threadId, itemId)),
    () => {
      if (itemId === undefined) return select(undefined);
      return select(
        useAppStore.getInitialState().runtimeItemsByIdByThread[threadId]?.[itemId] ??
          useThreadHistoryIndexStore
            .getInitialState()
            .byThreadId[threadId]?.items.find((candidate) => candidate.id === itemId),
      );
    },
  );
}
