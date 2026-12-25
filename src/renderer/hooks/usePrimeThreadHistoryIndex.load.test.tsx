import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PersistedRuntimeItem } from "@/shared/ipc";
import { useAppStore } from "@/renderer/state/appStore";
import { toRuntimeChatItem } from "@/renderer/state/slices/runtimeEventSlice";
import {
  hydrateThreadRuntimeItems,
  invalidateThreadRuntimeHydration,
  seedOlderThreadRuntimeItemsCursor,
} from "@/renderer/state/chatRuntimePersister";
import {
  forgetRuntimeHistoryBoundary,
  invalidateRuntimeHistoryRead,
  notifyRuntimeHistoryBoundaryChanged,
  runtimeHistoryBoundary,
} from "@/renderer/state/runtimeHistoryBoundary";
import { mergeMissedOlderSnapshotItems } from "@/renderer/state/runtimeHistorySnapshot";
import { boundThreadRuntimeWindows } from "@/renderer/state/runtimeWindowRetention";
import {
  currentThreadHistoryIndexEntry,
  loadThreadHistoryIndex,
} from "@/renderer/state/threadHistoryIndex";
import {
  indexTrimmedRuntimeItems,
  useThreadHistoryIndexStore,
} from "@/renderer/state/threadHistoryIndexStore";
import { usePrimeThreadHistoryIndex } from "./usePrimeThreadHistoryIndex";

interface Page {
  items: PersistedRuntimeItem[];
  nextCursor: number | null;
}

const { bridge } = vi.hoisted(() => ({
  bridge: {
    dbGetThreadRuntimeItemsPage:
      vi.fn<(input: { threadId: string; beforePosition?: number }) => Promise<Page>>(),
    dbGetThreadCompletedTurns: vi.fn<() => Promise<never[]>>(async () => []),
    dbGetThreadContextUsage: vi.fn<() => Promise<null>>(async () => null),
    dbGetLatestThreadGoalItem: vi.fn<() => Promise<null>>(async () => null),
  },
}));

vi.mock("@/renderer/bridge", () => ({ readBridge: () => bridge }));

function item(id: string): PersistedRuntimeItem {
  return { id, type: "assistant_message", state: "completed", streams: {} };
}

function focusThread(threadId: string, extraPanes: string[] = []) {
  useAppStore.setState({
    view: { kind: "thread", panes: [threadId, ...extraPanes] },
    focusedPaneId: threadId,
  });
}

/** What a host snapshot install does: seed the read position, then the tail. */
function installSnapshotTail(threadId: string, cursor: number | null) {
  seedOlderThreadRuntimeItemsCursor(threadId, cursor);
  useAppStore.setState({
    runtimeItemIdsByThread: { [threadId]: ["tail"] },
    runtimeItemsByIdByThread: { [threadId]: { tail: toRuntimeChatItem(item("tail")) } },
  });
}

const olderReads = (threadId: string) =>
  bridge.dbGetThreadRuntimeItemsPage.mock.calls.filter(
    ([input]) => input.threadId === threadId && input.beforePosition !== undefined,
  );

const indexedIds = (threadId: string) =>
  currentThreadHistoryIndexEntry(threadId)?.items.map((entry) => entry.id);

const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

describe("usePrimeThreadHistoryIndex loading", () => {
  let counter = 0;
  let threadId = "";
  let otherId = "";

  beforeEach(() => {
    counter += 1;
    threadId = `prime-load-${counter}`;
    otherId = `prime-load-other-${counter}`;
    bridge.dbGetThreadRuntimeItemsPage.mockReset();
    bridge.dbGetThreadRuntimeItemsPage.mockImplementation(async ({ beforePosition }) => {
      if (beforePosition === undefined) return { items: [item("tail")], nextCursor: 100 };
      return beforePosition > 50
        ? { items: [item("older")], nextCursor: 50 }
        : { items: [item("oldest")], nextCursor: null };
    });
    useThreadHistoryIndexStore.setState({ byThreadId: {} });
    useAppStore.setState({
      threads: [],
      projects: [],
      view: { kind: "draft", projectId: "project-1" },
      runtimeItemIdsByThread: {},
      runtimeItemsByIdByThread: {},
      runtimeStructuralVersionByThread: {},
    });
  });

  afterEach(() => {
    for (const id of [threadId, otherId]) {
      invalidateThreadRuntimeHydration(id);
      forgetRuntimeHistoryBoundary(id);
    }
  });

  it("loads the full index when a host snapshot arrives after focus", async () => {
    renderHook(() => usePrimeThreadHistoryIndex());
    act(() => focusThread(threadId));
    await settle();
    expect(currentThreadHistoryIndexEntry(threadId)).toBeUndefined();

    act(() => installSnapshotTail(threadId, 100));

    await waitFor(() => expect(currentThreadHistoryIndexEntry(threadId)?.status).toBe("complete"));
    expect(indexedIds(threadId)).toEqual(["oldest", "older"]);
    await settle();
    expect(olderReads(threadId)).toHaveLength(2);
  });

  it("loads the full index when database hydration finishes after focus", async () => {
    renderHook(() => usePrimeThreadHistoryIndex());
    act(() => focusThread(threadId));
    await settle();

    await act(async () => {
      await hydrateThreadRuntimeItems(threadId);
    });

    await waitFor(() => expect(currentThreadHistoryIndexEntry(threadId)?.status).toBe("complete"));
    expect(indexedIds(threadId)).toEqual(["oldest", "older"]);
    expect(olderReads(threadId)).toHaveLength(2);
  });

  it("reloads once when a reconnect snapshot discards the finished index", async () => {
    installSnapshotTail(threadId, 100);
    renderHook(() => usePrimeThreadHistoryIndex());
    act(() => focusThread(threadId));
    await waitFor(() => expect(currentThreadHistoryIndexEntry(threadId)?.status).toBe("complete"));

    act(() => installSnapshotTail(threadId, 100));

    await waitFor(() => expect(currentThreadHistoryIndexEntry(threadId)?.status).toBe("complete"));
    expect(indexedIds(threadId)).toEqual(["oldest", "older"]);
    await settle();
    expect(olderReads(threadId)).toHaveLength(4);
  });

  it("restarts a walk that a newer snapshot superseded and drops the old pages", async () => {
    let resolveStale: (page: Page) => void = () => undefined;
    bridge.dbGetThreadRuntimeItemsPage.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveStale = resolve;
      }),
    );
    installSnapshotTail(threadId, 100);
    renderHook(() => usePrimeThreadHistoryIndex());
    act(() => focusThread(threadId));
    expect(currentThreadHistoryIndexEntry(threadId)?.status).toBe("loading");

    act(() => installSnapshotTail(threadId, 100));
    resolveStale({ items: [item("stale")], nextCursor: null });

    await waitFor(() => expect(currentThreadHistoryIndexEntry(threadId)?.status).toBe("complete"));
    expect(indexedIds(threadId)).toEqual(["oldest", "older"]);
  });

  it.each([
    ["a truncation", (id: string) => invalidateRuntimeHistoryRead(id)],
    [
      "a missed older prefix",
      (id: string) =>
        mergeMissedOlderSnapshotItems(id, [item("missed"), item("tail")].map(toRuntimeChatItem)),
    ],
  ])("reloads once after %s discards the index", async (_label, discard) => {
    installSnapshotTail(threadId, 100);
    renderHook(() => usePrimeThreadHistoryIndex());
    act(() => focusThread(threadId));
    await waitFor(() => expect(currentThreadHistoryIndexEntry(threadId)?.status).toBe("complete"));
    const first = currentThreadHistoryIndexEntry(threadId);

    act(() => discard(threadId));

    await waitFor(() => expect(currentThreadHistoryIndexEntry(threadId)?.status).toBe("complete"));
    expect(currentThreadHistoryIndexEntry(threadId)).not.toBe(first);
    await settle();
    expect(olderReads(threadId)).toHaveLength(4);
  });

  /** Two rows over the live window's byte budget together, so only "big-new" stays. */
  function fillPastWindowBudget() {
    const rows = ["big-old", "big-new"].map((id) =>
      toRuntimeChatItem({ ...item(id), streams: { assistant_text: "x".repeat(5 * 1024 * 1024) } }),
    );
    useAppStore.setState({
      runtimeItemIdsByThread: { [threadId]: rows.map((row) => row.id) },
      runtimeItemsByIdByThread: { [threadId]: Object.fromEntries(rows.map((r) => [r.id, r])) },
    });
    boundThreadRuntimeWindows([threadId]);
    expect(useAppStore.getState().runtimeItemIdsByThread[threadId]).toEqual(["big-new"]);
  }

  it("loads once trimming the live window first makes the position known", async () => {
    renderHook(() => usePrimeThreadHistoryIndex());
    act(() => focusThread(threadId));
    act(() => fillPastWindowBudget());
    await waitFor(() => expect(currentThreadHistoryIndexEntry(threadId)?.status).toBe("complete"));
    expect(olderReads(threadId)[0]?.[0].beforePosition).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("keeps rows trimmed from the live window after the index completed", async () => {
    installSnapshotTail(threadId, 100);
    renderHook(() => usePrimeThreadHistoryIndex());
    act(() => focusThread(threadId));
    await waitFor(() => expect(currentThreadHistoryIndexEntry(threadId)?.status).toBe("complete"));

    act(() => fillPastWindowBudget());
    await settle();

    expect(indexedIds(threadId)).toEqual(["oldest", "older", "big-old"]);
    expect(olderReads(threadId)).toHaveLength(2);
  });

  it("keeps rows trimmed from the live window while the index is loading", async () => {
    let resolvePage: (page: Page) => void = () => undefined;
    bridge.dbGetThreadRuntimeItemsPage.mockReturnValueOnce(
      new Promise((resolve) => {
        resolvePage = resolve;
      }),
    );
    installSnapshotTail(threadId, 100);
    renderHook(() => usePrimeThreadHistoryIndex());
    act(() => focusThread(threadId));
    act(() => fillPastWindowBudget());
    resolvePage({ items: [item("older")], nextCursor: 50 });

    await waitFor(() => expect(currentThreadHistoryIndexEntry(threadId)?.status).toBe("complete"));
    expect(indexedIds(threadId)).toEqual(["oldest", "older", "big-old"]);
    expect(olderReads(threadId)).toHaveLength(2);
  });

  it("keeps trimmed rows, in their newest version, across a failed load and its retry", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    bridge.dbGetThreadRuntimeItemsPage.mockRejectedValueOnce(new Error("offline"));
    installSnapshotTail(threadId, 100);
    renderHook(() => usePrimeThreadHistoryIndex());
    act(() => focusThread(threadId));
    await waitFor(() => expect(currentThreadHistoryIndexEntry(threadId)?.status).toBe("failed"));
    act(() =>
      indexTrimmedRuntimeItems(threadId, [
        toRuntimeChatItem({ ...item("older"), streams: { assistant_text: "newest" } }),
        toRuntimeChatItem(item("interior")),
      ]),
    );

    await act(() => loadThreadHistoryIndex(threadId));

    expect(currentThreadHistoryIndexEntry(threadId)?.status).toBe("complete");
    expect(indexedIds(threadId)).toEqual(["oldest", "older", "interior"]);
    expect(currentThreadHistoryIndexEntry(threadId)?.items[1]?.streams.assistant_text).toBe(
      "newest",
    );
  });

  it("never loads a visible but unfocused thread when its data arrives", async () => {
    renderHook(() => usePrimeThreadHistoryIndex());
    act(() => focusThread(threadId, [otherId]));

    act(() => installSnapshotTail(otherId, 100));
    await settle();
    expect(olderReads(otherId)).toHaveLength(0);
    expect(currentThreadHistoryIndexEntry(otherId)).toBeUndefined();

    // Nor does a thread that lost focus before its data arrived.
    act(() => focusThread(otherId, [threadId]));
    act(() => installSnapshotTail(threadId, 100));
    await settle();
    expect(olderReads(threadId)).toHaveLength(0);
  });

  it("does not retry a failed load until it is asked again", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    bridge.dbGetThreadRuntimeItemsPage.mockRejectedValueOnce(new Error("offline"));
    renderHook(() => usePrimeThreadHistoryIndex());
    act(() => focusThread(threadId));
    act(() => installSnapshotTail(threadId, 100));
    await waitFor(() => expect(currentThreadHistoryIndexEntry(threadId)?.status).toBe("failed"));

    // Paging the transcript moves the cursor without replacing the history.
    act(() => {
      runtimeHistoryBoundary(threadId).cursor = 90;
      notifyRuntimeHistoryBoundaryChanged();
    });
    await settle();
    expect(olderReads(threadId)).toHaveLength(1);

    act(() => focusThread(otherId));
    act(() => focusThread(threadId));
    await waitFor(() => expect(currentThreadHistoryIndexEntry(threadId)?.status).toBe("complete"));
  });
});
