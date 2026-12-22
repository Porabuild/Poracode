import type { StoreApi } from "zustand";
import type { RuntimeEventSlice } from "./slices/runtimeEventSlice";
import { readRuntimeItemChangeHint } from "./runtimeItemChanges";

type ItemState = Pick<RuntimeEventSlice, "runtimeItemsByIdByThread">;

/** One canonical-store listener routes item notifications to their thread.
 * Data stays in the app store, including data for background threads. */
export function createThreadRuntimeItemSubscriptions(
  store: Pick<StoreApi<ItemState>, "subscribe">,
) {
  const listenersByThread = new Map<string, Map<string, Set<() => void>>>();
  let unsubscribeStore: (() => void) | undefined;

  return (threadId: string, itemId: string, listener: () => void): (() => void) => {
    let rows = listenersByThread.get(threadId);
    if (!rows) {
      rows = new Map();
      listenersByThread.set(threadId, rows);
    }
    let listeners = rows.get(itemId);
    if (!listeners) {
      listeners = new Set();
      rows.set(itemId, listeners);
    }
    listeners.add(listener);
    unsubscribeStore ??= store.subscribe((state, previous) => {
      const before = previous.runtimeItemsByIdByThread;
      const after = state.runtimeItemsByIdByThread;
      if (before === after) return;
      const hint = readRuntimeItemChangeHint(before, after);
      // Snapshot listeners before calling React, which can detach and subscribe synchronously.
      const notify: Array<() => void> = [];
      for (const id of hint?.threadIds ?? listenersByThread.keys()) {
        const thread = listenersByThread.get(id);
        if (!thread) continue;
        if (hint?.deltaItemId !== undefined) {
          const row = thread.get(hint.deltaItemId);
          if (row) notify.push(...row);
        } else {
          for (const row of thread.values()) notify.push(...row);
        }
      }
      for (const notifyListener of notify) notifyListener();
    });

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      listeners.delete(listener);
      if (listeners.size === 0) rows.delete(itemId);
      if (rows.size === 0) listenersByThread.delete(threadId);
      if (listenersByThread.size === 0) {
        unsubscribeStore?.();
        unsubscribeStore = undefined;
      }
    };
  };
}
