import { create } from "zustand";
import type { RuntimeChatItem } from "./slices/runtimeEventSlice";

export interface ThreadHistoryIndexEntry {
  status: "loading" | "complete" | "failed";
  items: readonly RuntimeChatItem[];
  boundary: object;
  generation: object;
  /** The walk that published this entry. */
  walk?: object;
  /** Rows dropped from the live window since this history was installed; included in `items`. */
  trimmed?: readonly RuntimeChatItem[];
}

const RELEVANT_TYPES = new Set<string>([
  "user_message",
  "assistant_message",
  "image_view",
  "tool_call",
  "mcp_tool_call",
  "dynamic_tool_call",
  "command_execution",
  "file_change",
  "web_search",
]);

export function isHistoryIndexItem(item: RuntimeChatItem): boolean {
  return !item.parentItemId && RELEVANT_TYPES.has(item.type);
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

/** Newer copies replace rows in place; unknown rows are appended. */
export function overlayRuntimeItems(
  base: readonly RuntimeChatItem[],
  newer: readonly RuntimeChatItem[],
): RuntimeChatItem[] {
  const byId = new Map(base.map((item) => [item.id, item]));
  for (const item of newer) byId.set(item.id, item);
  return [...byId.values()];
}

/**
 * A walk covers only rows older than the live window, so rows the window drops
 * afterwards must move into the index or neither would hold them.
 */
export function indexTrimmedRuntimeItems(
  threadId: string,
  items: readonly RuntimeChatItem[],
): void {
  const { byThreadId, setThreadHistoryIndexEntry } = useThreadHistoryIndexStore.getState();
  const entry = byThreadId[threadId];
  if (!entry) return;
  const added = items.filter(isHistoryIndexItem);
  if (added.length === 0) return;
  setThreadHistoryIndexEntry(threadId, {
    ...entry,
    items: overlayRuntimeItems(entry.items, added),
    trimmed: overlayRuntimeItems(entry.trimmed ?? [], added),
  });
}

export function forgetThreadHistoryIndex(threadId: string): void {
  useThreadHistoryIndexStore.getState().forgetThreadHistoryIndex(threadId);
}
