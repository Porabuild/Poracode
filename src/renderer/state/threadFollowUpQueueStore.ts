import { useEffect } from "react";
import { create } from "zustand";
import type { ThreadFollowUpQueueState } from "@/shared/contracts";
import { readBridge } from "@/renderer/bridge";

export interface ThreadFollowUpQueueEntry {
  readonly queue: ThreadFollowUpQueueState | null;
}

/**
 * Captured immediately before a history request. A queue event for this
 * thread replaces the entry, invalidating a response that was already in
 * flight; events for other threads leave the guard valid.
 */
export interface ThreadFollowUpQueueSnapshotGuard {
  readonly generation: number;
  readonly editGeneration: number;
  readonly entry: ThreadFollowUpQueueEntry | undefined;
}

/**
 * A queue change the user just made and the host has not acknowledged yet. It
 * is layered over the authoritative queue instead of written into it, so a host
 * event replaces the base while the edit keeps applying. A rejected command
 * drops the edit at once. An acknowledged one stays until the next host queue
 * event for the thread (the event and the reply can arrive in either order on a
 * remote connection), or until a short fallback expires.
 */
export type ThreadFollowUpQueueEdit =
  | { readonly kind: "remove"; readonly id: string }
  | { readonly kind: "move"; readonly id: string; readonly beforeId: string | null }
  | { readonly kind: "pause" };

interface PendingQueueEdit {
  readonly token: number;
  readonly edit: ThreadFollowUpQueueEdit;
  readonly acknowledged?: boolean;
}

/** Drops an acknowledged edit even if the host never sends a queue event. */
const ACKNOWLEDGED_EDIT_FALLBACK_MS = 3_000;

let nextEditToken = 0;
const editFallbackTimers = new Map<number, ReturnType<typeof setTimeout>>();

function clearFallbackTimer(token: number) {
  const timer = editFallbackTimers.get(token);
  if (timer !== undefined) {
    clearTimeout(timer);
    editFallbackTimers.delete(token);
  }
}

function clearAllFallbackTimers() {
  for (const timer of editFallbackTimers.values()) clearTimeout(timer);
  editFallbackTimers.clear();
}

// Keep an entry even for an empty queue so late snapshots cannot undo a newer event.
export const useThreadFollowUpQueueStore = create<{
  byThread: Record<string, ThreadFollowUpQueueEntry>;
  pendingEdits: Record<string, readonly PendingQueueEdit[]>;
  generation: number;
  editGeneration: number;
  setQueue(threadId: string, queue: ThreadFollowUpQueueState | null): void;
  beginEdit(
    threadId: string,
    edit: ThreadFollowUpQueueEdit,
  ): { acknowledge(): void; cancel(): void };
  reset(): void;
}>((set) => ({
  byThread: {},
  pendingEdits: {},
  generation: 0,
  editGeneration: 0,
  reset: () => {
    clearAllFallbackTimers();
    set((state) => ({
      byThread: {},
      pendingEdits: {},
      generation: state.generation + 1,
      editGeneration: state.editGeneration + 1,
    }));
  },
  setQueue: (threadId, queue) =>
    set((state) => {
      const byThread = { ...state.byThread, [threadId]: { queue } };
      const current = state.pendingEdits[threadId];
      if (!current?.some((entry) => entry.acknowledged)) return { byThread };
      for (const entry of current) {
        if (entry.acknowledged) clearFallbackTimer(entry.token);
      }
      // The host's queue now reflects every acknowledged edit.
      return {
        byThread,
        pendingEdits: withThreadEdits(
          state.pendingEdits,
          threadId,
          current.filter((entry) => !entry.acknowledged),
        ),
      };
    }),
  beginEdit: (threadId, edit) => {
    const token = ++nextEditToken;
    set((state) => ({
      editGeneration: state.editGeneration + 1,
      pendingEdits: {
        ...state.pendingEdits,
        [threadId]: [...(state.pendingEdits[threadId] ?? []), { token, edit }],
      },
    }));
    const update = (change: (entry: PendingQueueEdit) => PendingQueueEdit | undefined) =>
      set((state) => {
        const current = state.pendingEdits[threadId];
        if (!current?.some((entry) => entry.token === token)) return state;
        const next = current.flatMap((entry) => {
          if (entry.token !== token) return [entry];
          const changed = change(entry);
          return changed ? [changed] : [];
        });
        return { pendingEdits: withThreadEdits(state.pendingEdits, threadId, next) };
      });
    const cancel = () => {
      clearFallbackTimer(token);
      update(() => undefined);
    };
    return {
      cancel,
      acknowledge: () => {
        update((entry) => ({ ...entry, acknowledged: true }));
        clearFallbackTimer(token);
        editFallbackTimers.set(token, setTimeout(cancel, ACKNOWLEDGED_EDIT_FALLBACK_MS));
      },
    };
  },
}));

function withThreadEdits(
  all: Record<string, readonly PendingQueueEdit[]>,
  threadId: string,
  edits: readonly PendingQueueEdit[],
): Record<string, readonly PendingQueueEdit[]> {
  const next = { ...all };
  if (edits.length > 0) next[threadId] = edits;
  else delete next[threadId];
  return next;
}

function applyEdit(
  queue: ThreadFollowUpQueueState,
  edit: ThreadFollowUpQueueEdit,
): ThreadFollowUpQueueState {
  if (edit.kind === "pause") return queue.paused ? queue : { ...queue, paused: true };
  const index = queue.items.findIndex((item) => item.id === edit.id);
  if (index < 0) return queue;
  if (edit.kind === "remove") {
    return { ...queue, items: queue.items.filter((item) => item.id !== edit.id) };
  }
  const items = queue.items.filter((item) => item.id !== edit.id);
  const target =
    edit.beforeId === null ? items.length : items.findIndex((item) => item.id === edit.beforeId);
  if (target < 0) return queue;
  items.splice(target, 0, queue.items[index]!);
  return { ...queue, items };
}

/** The authoritative queue with every unacknowledged local edit applied in order. */
export function applyPendingFollowUpEdits(
  queue: ThreadFollowUpQueueState | null,
  edits: readonly { readonly edit: ThreadFollowUpQueueEdit }[] | undefined,
): ThreadFollowUpQueueState | null {
  if (!queue || !edits?.length) return queue;
  return edits.reduce((current, { edit }) => applyEdit(current, edit), queue);
}

/**
 * Show `edit` immediately while `command` is in flight. Success keeps the edit
 * until the host's next queue event confirms it; a rejection drops the edit,
 * which restores the row, and rethrows so the caller reports the error.
 */
export async function withOptimisticFollowUpEdit<T>(
  threadId: string,
  edit: ThreadFollowUpQueueEdit,
  command: () => Promise<T>,
): Promise<T> {
  const pending = useThreadFollowUpQueueStore.getState().beginEdit(threadId, edit);
  try {
    const result = await command();
    pending.acknowledge();
    return result;
  } catch (error) {
    pending.cancel();
    throw error;
  }
}

export function captureThreadFollowUpQueueSnapshot(
  threadId: string,
): ThreadFollowUpQueueSnapshotGuard {
  const { byThread, generation, editGeneration } = useThreadFollowUpQueueStore.getState();
  return { generation, editGeneration, entry: byThread[threadId] };
}

export function isThreadFollowUpQueueSnapshotCurrent(
  threadId: string,
  guard: ThreadFollowUpQueueSnapshotGuard,
): boolean {
  const state = useThreadFollowUpQueueStore.getState();
  return (
    state.generation === guard.generation &&
    state.editGeneration === guard.editGeneration &&
    state.byThread[threadId] === guard.entry
  );
}

export function useThreadFollowUpQueue(threadId: string, enabled = true) {
  const base = useThreadFollowUpQueueStore((state) => state.byThread[threadId]?.queue ?? null);
  const edits = useThreadFollowUpQueueStore((state) => state.pendingEdits[threadId]);
  const queue = applyPendingFollowUpEdits(base, edits);
  useEffect(() => {
    if (!enabled) return;
    const bridge = readBridge();
    if (!bridge?.getThreadFollowUpQueue) return;
    let active = true;
    const guard = captureThreadFollowUpQueueSnapshot(threadId);
    void bridge.getThreadFollowUpQueue({ threadId }).then(
      (snapshot) => {
        const store = useThreadFollowUpQueueStore.getState();
        if (active && isThreadFollowUpQueueSnapshotCurrent(threadId, guard)) {
          store.setQueue(threadId, snapshot);
        }
      },
      // Older remote hosts may not expose this optional surface; an actual queue
      // submission still reports its failure through the normal composer path.
      () => {},
    );
    return () => {
      active = false;
    };
  }, [enabled, threadId]);
  return enabled ? queue : undefined;
}
