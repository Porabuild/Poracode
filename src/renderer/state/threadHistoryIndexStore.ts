import { create } from "zustand";
import type { RuntimeChatItem } from "./slices/runtimeEventSlice";

export interface ThreadHistoryIndexEntry {
  status: "loading" | "complete" | "failed";
  items: readonly RuntimeChatItem[];
  boundary: object;
  generation: object;
}

interface ThreadHistoryIndexStore {
  byThreadId: Record<string, ThreadHistoryIndexEntry>;
  setThreadHistoryIndexEntry: (threadId: string, entry: ThreadHistoryIndexEntry) => void;
  forgetThreadHistoryIndex: (threadId: string) => void;
}

const MAX_INDEXED_THREADS = 8;

export const useThreadHistoryIndexStore = create<ThreadHistoryIndexStore>((set) => ({
  byThreadId: {},
  setThreadHistoryIndexEntry: (threadId, entry) =>
    set((state) => {
      const next: Record<string, ThreadHistoryIndexEntry> = {
        ...state.byThreadId,
        [threadId]: entry,
      };
      const keys = Object.keys(next);
      if (keys.length > MAX_INDEXED_THREADS) {
        const candidates = keys.filter((key) => key !== threadId);
        // Prefer evicting non-loading entries before loading ones.
        const nonLoading = candidates.filter((key) => next[key]!.status !== "loading");
        const pool = nonLoading.length > 0 ? nonLoading : candidates;
        const evictCount = keys.length - MAX_INDEXED_THREADS;
        for (let index = 0; index < evictCount && index < pool.length; index += 1) {
          delete next[pool[index]!];
        }
      }
      return { byThreadId: next };
    }),
  forgetThreadHistoryIndex: (threadId) =>
    set((state) => {
      if (!(threadId in state.byThreadId)) return {};
      const { [threadId]: _dropped, ...byThreadId } = state.byThreadId;
      return { byThreadId };
    }),
}));

export function forgetThreadHistoryIndex(threadId: string): void {
  useThreadHistoryIndexStore.getState().forgetThreadHistoryIndex(threadId);
}
