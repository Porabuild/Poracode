import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "./appStore";
import type { RuntimeChatItem } from "./slices/runtimeEventSlice";
import { forgetRuntimeHistoryBoundary, runtimeHistoryBoundary } from "./runtimeHistoryBoundary";
import { seedOlderThreadRuntimeItemsCursor } from "./chatRuntimePersister";
import { useThreadHistoryIndexStore } from "./threadHistoryIndexStore";
import {
  currentThreadHistoryIndexEntry,
  ensureThreadHistoryIndexLoaded,
  loadThreadHistoryIndex,
  mergedRuntimeItemsView,
} from "./threadHistoryIndex";

const { bridge } = vi.hoisted(() => ({
  bridge: {
    dbGetThreadRuntimeItemsPage:
      vi.fn<
        (input: {
          threadId: string;
          beforePosition?: number;
          limit: number;
          targetTimelineEntryCount?: number;
        }) => Promise<{ items: RuntimeChatItem[]; nextCursor: number | null }>
      >(),
  },
}));

vi.mock("../bridge", () => ({ readBridge: () => bridge }));

function makeItem(
  input: Partial<RuntimeChatItem> & Pick<RuntimeChatItem, "id" | "type">,
): RuntimeChatItem {
  return {
    id: input.id,
    type: input.type,
    state: input.state ?? "completed",
    streams: input.streams ?? {},
    ...(input.payload !== undefined ? { payload: input.payload } : {}),
    ...(input.parentItemId ? { parentItemId: input.parentItemId } : {}),
    ...(input.observedLive === true ? { observedLive: true } : {}),
  };
}

function seedLoaded(threadId: string, ids: string[]): void {
  const loaded = ids.map((id) => makeItem({ id, type: "assistant_message" }));
  useAppStore.setState({
    threads: [],
    projects: [],
    runtimeItemIdsByThread: { [threadId]: ids },
    runtimeItemsByIdByThread: {
      [threadId]: Object.fromEntries(loaded.map((item) => [item.id, item])),
    },
    runtimeStructuralVersionByThread: { [threadId]: 1 },
  });
}

describe("threadHistoryIndex", () => {
  let counter = 0;
  let threadId = "";
  let beforeIds: readonly string[] | undefined;

  beforeEach(() => {
    counter += 1;
    threadId = `thread-history-index-${counter}`;
    vi.clearAllMocks();
    useThreadHistoryIndexStore.setState({ byThreadId: {} });
    useAppStore.setState({
      threads: [],
      projects: [],
      runtimeItemIdsByThread: {},
      runtimeItemsByIdByThread: {},
      runtimeStructuralVersionByThread: {},
    });
  });

  afterEach(() => {
    forgetRuntimeHistoryBoundary(threadId);
    useThreadHistoryIndexStore.setState({ byThreadId: {} });
  });

  it("walks to exhaustion across pages, filters, dedupes, and merges without touching the transcript", async () => {
    seedLoaded(threadId, ["loaded-tail"]);
    beforeIds = useAppStore.getState().runtimeItemIdsByThread[threadId];
    runtimeHistoryBoundary(threadId).cursor = 100;

    bridge.dbGetThreadRuntimeItemsPage
      .mockResolvedValueOnce({
        items: [
          makeItem({ id: "older-1", type: "user_message" }),
          makeItem({ id: "loaded-tail", type: "assistant_message" }),
          makeItem({
            id: "child-1",
            type: "assistant_message",
            parentItemId: "tool-1",
          }),
          makeItem({ id: "goal-1", type: "goal" }),
          makeItem({ id: "older-2", type: "assistant_message" }),
        ],
        nextCursor: 50,
      })
      .mockResolvedValueOnce({
        items: [
          makeItem({ id: "oldest-1", type: "user_message" }),
          makeItem({ id: "oldest-2", type: "assistant_message" }),
        ],
        nextCursor: null,
      });

    await loadThreadHistoryIndex(threadId);

    const entry = currentThreadHistoryIndexEntry(threadId);
    expect(entry?.status).toBe("complete");
    expect(entry?.items.map((item) => item.id)).toEqual([
      "oldest-1",
      "oldest-2",
      "older-1",
      "older-2",
    ]);
    expect(bridge.dbGetThreadRuntimeItemsPage).toHaveBeenCalledTimes(2);
    expect(bridge.dbGetThreadRuntimeItemsPage).toHaveBeenNthCalledWith(1, {
      threadId,
      beforePosition: 100,
      limit: 500,
      targetTimelineEntryCount: 100,
    });
    expect(bridge.dbGetThreadRuntimeItemsPage).toHaveBeenNthCalledWith(2, {
      threadId,
      beforePosition: 50,
      limit: 500,
      targetTimelineEntryCount: 100,
    });
    expect(useAppStore.getState().runtimeItemIdsByThread[threadId]).toBe(beforeIds);
    expect(useAppStore.getState().runtimeItemIdsByThread[threadId]).toEqual(["loaded-tail"]);
    expect(runtimeHistoryBoundary(threadId).cursor).toBe(100);

    const state = useAppStore.getState();
    const merged = mergedRuntimeItemsView(
      threadId,
      state.runtimeItemIdsByThread[threadId]!,
      state.runtimeItemsByIdByThread[threadId]!,
      entry,
    );
    expect(merged.itemIds).toEqual(["oldest-1", "oldest-2", "older-1", "older-2", "loaded-tail"]);
    expect(Object.keys(merged.itemsById).sort()).toEqual(
      ["loaded-tail", "older-1", "older-2", "oldest-1", "oldest-2"].sort(),
    );
  });

  it("keeps partial items on a non-advancing nextCursor", async () => {
    seedLoaded(threadId, ["loaded-tail"]);
    runtimeHistoryBoundary(threadId).cursor = 100;

    bridge.dbGetThreadRuntimeItemsPage
      .mockResolvedValueOnce({
        items: [makeItem({ id: "older-1", type: "assistant_message" })],
        nextCursor: 50,
      })
      .mockResolvedValueOnce({
        items: [makeItem({ id: "older-2", type: "assistant_message" })],
        nextCursor: 50,
      });

    await loadThreadHistoryIndex(threadId);

    const entry = currentThreadHistoryIndexEntry(threadId);
    expect(entry?.status).toBe("failed");
    expect(entry?.items.map((item) => item.id)).toEqual(["older-1"]);
    expect(bridge.dbGetThreadRuntimeItemsPage).toHaveBeenCalledTimes(2);
  });

  it("completes with no reads when the cursor is already null", async () => {
    seedLoaded(threadId, ["loaded-tail"]);
    runtimeHistoryBoundary(threadId).cursor = null;

    await loadThreadHistoryIndex(threadId);

    const entry = currentThreadHistoryIndexEntry(threadId);
    expect(entry?.status).toBe("complete");
    expect(entry?.items).toEqual([]);
    expect(bridge.dbGetThreadRuntimeItemsPage).not.toHaveBeenCalled();
  });

  it("publishes an initial loading entry before the first page resolves", async () => {
    seedLoaded(threadId, ["loaded-tail"]);
    runtimeHistoryBoundary(threadId).cursor = 100;
    let resolveFirst: (page: {
      items: RuntimeChatItem[];
      nextCursor: number | null;
    }) => void = () => undefined;
    bridge.dbGetThreadRuntimeItemsPage.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveFirst = resolve;
      }),
    );
    const pending = loadThreadHistoryIndex(threadId);
    const initial = currentThreadHistoryIndexEntry(threadId);
    expect(initial?.status).toBe("loading");
    expect(initial?.items).toEqual([]);
    resolveFirst({
      items: [makeItem({ id: "older-1", type: "assistant_message" })],
      nextCursor: null,
    });
    await pending;
    expect(currentThreadHistoryIndexEntry(threadId)?.status).toBe("complete");
  });

  it("throttles in-loop publishes over 40 small pages", async () => {
    seedLoaded(threadId, ["loaded-tail"]);
    runtimeHistoryBoundary(threadId).cursor = 4000;
    let call = 0;
    bridge.dbGetThreadRuntimeItemsPage.mockImplementation(
      async ({ beforePosition }: { beforePosition?: number }) => {
        call += 1;
        const pageNumber = call;
        const items = Array.from({ length: 10 }, (_, index) =>
          makeItem({
            id: `p${pageNumber}-${index}`,
            type: pageNumber % 2 === 0 ? "user_message" : "assistant_message",
          }),
        );
        const nextCursor = pageNumber < 40 ? (beforePosition ?? 4000) - 100 : null;
        return { items, nextCursor };
      },
    );
    const seen = new Set<readonly RuntimeChatItem[]>();
    const unsubscribe = useThreadHistoryIndexStore.subscribe((state) => {
      const entry = state.byThreadId[threadId];
      if (entry && !seen.has(entry.items)) seen.add(entry.items);
    });
    try {
      await loadThreadHistoryIndex(threadId);
    } finally {
      unsubscribe();
    }
    const entry = currentThreadHistoryIndexEntry(threadId);
    expect(entry?.status).toBe("complete");
    expect(entry?.items).toHaveLength(400);
    expect(entry?.items[0]?.id).toBe("p40-0");
    expect(entry?.items[399]?.id).toBe("p1-9");
    expect(seen.size).toBeLessThanOrEqual(10);
    expect(bridge.dbGetThreadRuntimeItemsPage).toHaveBeenCalledTimes(40);
  });

  it("stops when the generation changes mid-walk and the merged view ignores the stale entry", async () => {
    seedLoaded(threadId, ["loaded-tail"]);
    runtimeHistoryBoundary(threadId).cursor = 100;
    let resolveFirst: (page: {
      items: RuntimeChatItem[];
      nextCursor: number | null;
    }) => void = () => undefined;
    bridge.dbGetThreadRuntimeItemsPage.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveFirst = resolve;
      }),
    );

    const pending = loadThreadHistoryIndex(threadId);
    expect(bridge.dbGetThreadRuntimeItemsPage).toHaveBeenCalledTimes(1);
    runtimeHistoryBoundary(threadId).generation = {};
    resolveFirst({
      items: [makeItem({ id: "older-1", type: "assistant_message" })],
      nextCursor: null,
    });
    await pending;

    const state = useAppStore.getState();
    const ids = state.runtimeItemIdsByThread[threadId]!;
    const byId = state.runtimeItemsByIdByThread[threadId]!;
    const entry = currentThreadHistoryIndexEntry(threadId);
    // Superseded walk publishes nothing more; any stored entry is stale.
    const merged = mergedRuntimeItemsView(threadId, ids, byId, entry);
    expect(merged.itemIds).toBe(ids);
    expect(merged.itemsById).toBe(byId);
    expect(bridge.dbGetThreadRuntimeItemsPage).toHaveBeenCalledTimes(1);
  });

  it("is idempotent while loading and after complete without duplicate reads", async () => {
    seedLoaded(threadId, ["loaded-tail"]);
    runtimeHistoryBoundary(threadId).cursor = 100;
    let resolveFirst: (page: {
      items: RuntimeChatItem[];
      nextCursor: number | null;
    }) => void = () => undefined;
    bridge.dbGetThreadRuntimeItemsPage
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
      )
      .mockResolvedValueOnce({
        items: [makeItem({ id: "oldest-1", type: "assistant_message" })],
        nextCursor: null,
      });

    ensureThreadHistoryIndexLoaded(threadId);
    const duplicate = loadThreadHistoryIndex(threadId);
    expect(bridge.dbGetThreadRuntimeItemsPage).toHaveBeenCalledTimes(1);
    resolveFirst({
      items: [makeItem({ id: "older-1", type: "assistant_message" })],
      nextCursor: 50,
    });
    await duplicate;
    expect(currentThreadHistoryIndexEntry(threadId)?.status).toBe("complete");
    expect(bridge.dbGetThreadRuntimeItemsPage).toHaveBeenCalledTimes(2);

    const callsAfterComplete = bridge.dbGetThreadRuntimeItemsPage.mock.calls.length;
    await loadThreadHistoryIndex(threadId);
    ensureThreadHistoryIndexLoaded(threadId);
    await Promise.resolve();
    expect(bridge.dbGetThreadRuntimeItemsPage.mock.calls.length).toBe(callsAfterComplete);
  });

  it("keeps merged ids stable when only itemsById changes", () => {
    const boundary = runtimeHistoryBoundary(threadId);
    const older = makeItem({ id: "older-1", type: "assistant_message" });
    const tail = makeItem({ id: "loaded-tail", type: "assistant_message" });
    const entry = {
      status: "complete" as const,
      items: [older],
      boundary,
      generation: boundary.generation,
    };
    const ids = [tail.id];
    const firstById = { [tail.id]: tail };
    const first = mergedRuntimeItemsView(threadId, ids, firstById, entry);
    expect(first.itemIds).toEqual(["older-1", "loaded-tail"]);
    const updatedTail = { ...tail, streams: { assistant_text: "updated" } };
    const secondById = { [tail.id]: updatedTail };
    const second = mergedRuntimeItemsView(threadId, ids, secondById, entry);
    expect(second.itemIds).toBe(first.itemIds);
    expect(second.itemsById[tail.id]).toBe(updatedTail);
    expect(second.itemsById["older-1"]).toBe(older);
  });

  it("bounds the merged cache to 8 threads and still returns correct views after eviction", () => {
    const victims: Array<{
      id: string;
      ids: readonly string[];
      byId: Record<string, RuntimeChatItem>;
      entry: ReturnType<typeof currentThreadHistoryIndexEntry>;
    }> = [];
    for (let index = 0; index < 9; index += 1) {
      const victimId = `${threadId}-victim-${index}`;
      const boundary = runtimeHistoryBoundary(victimId);
      const older = makeItem({ id: `${victimId}-older`, type: "assistant_message" });
      const tail = makeItem({ id: `${victimId}-tail`, type: "assistant_message" });
      const entry = {
        status: "complete" as const,
        items: [older],
        boundary,
        generation: boundary.generation,
      };
      const ids = [tail.id];
      const byId = { [tail.id]: tail };
      victims.push({ id: victimId, ids, byId, entry });
      const merged = mergedRuntimeItemsView(victimId, ids, byId, entry);
      expect(merged.itemIds).toEqual([older.id, tail.id]);
    }
    // First victim was evicted from the 8-entry LRU; merging again recomputes.
    const [first, ...rest] = victims;
    expect(first).toBeDefined();
    expect(rest).toHaveLength(8);
    const rebound = mergedRuntimeItemsView(first!.id, first!.ids, first!.byId, first!.entry);
    expect(rebound.itemIds).toEqual([`${first!.id}-older`, `${first!.id}-tail`]);
  });

  it("forgets the index entry when the older-page cursor is re-seeded", () => {
    const boundary = runtimeHistoryBoundary(threadId);
    useThreadHistoryIndexStore.getState().setThreadHistoryIndexEntry(threadId, {
      status: "complete",
      items: [makeItem({ id: "older-1", type: "assistant_message" })],
      boundary,
      generation: boundary.generation,
    });
    expect(currentThreadHistoryIndexEntry(threadId)).toBeDefined();
    seedOlderThreadRuntimeItemsCursor(threadId, 42);
    expect(currentThreadHistoryIndexEntry(threadId)).toBeUndefined();
  });
});
