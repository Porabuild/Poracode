import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ThreadFollowUpQueueState } from "@/shared/contracts";
import {
  captureThreadFollowUpQueueSnapshot,
  isThreadFollowUpQueueSnapshotCurrent,
  applyPendingFollowUpEdits,
  type ThreadFollowUpQueueEdit,
  useThreadFollowUpQueue,
  useThreadFollowUpQueueStore,
  withOptimisticFollowUpEdit,
} from "./threadFollowUpQueueStore";

const bridge = vi.hoisted(() => ({
  getThreadFollowUpQueue: vi.fn<() => Promise<ThreadFollowUpQueueState | null>>(),
}));
vi.mock("@/renderer/bridge", () => ({ readBridge: () => bridge }));
const queued: ThreadFollowUpQueueState = {
  items: [{ id: "one", prompt: "Next task", stagedAt: 1 }],
  paused: false,
};

describe("follow-up queue snapshots", () => {
  beforeEach(() => {
    useThreadFollowUpQueueStore.setState({ byThread: {} });
    bridge.getThreadFollowUpQueue.mockReset();
  });

  it("hydrates the queue after opening a thread", async () => {
    bridge.getThreadFollowUpQueue.mockResolvedValue(queued);
    const { result } = renderHook(() => useThreadFollowUpQueue("thread"));
    await waitFor(() => expect(result.current).toEqual(queued));
    expect(bridge.getThreadFollowUpQueue).toHaveBeenCalledWith({ threadId: "thread" });
  });

  it("does not resurrect a queue cleared while its snapshot was loading", async () => {
    const snapshot = Promise.withResolvers<ThreadFollowUpQueueState | null>();
    bridge.getThreadFollowUpQueue.mockReturnValue(snapshot.promise);
    const { result } = renderHook(() => useThreadFollowUpQueue("thread"));
    act(() => useThreadFollowUpQueueStore.getState().setQueue("thread", null));
    await act(async () => snapshot.resolve(queued));
    expect(result.current).toBeNull();
  });

  it("ignores an old thread's snapshot after switching away", async () => {
    const snapshot = Promise.withResolvers<ThreadFollowUpQueueState | null>();
    bridge.getThreadFollowUpQueue.mockReturnValueOnce(snapshot.promise).mockResolvedValue(null);
    const { result, rerender } = renderHook(({ id }) => useThreadFollowUpQueue(id), {
      initialProps: { id: "first" },
    });
    rerender({ id: "second" });
    await act(async () => snapshot.resolve(queued));
    expect(result.current).toBeNull();
    expect(useThreadFollowUpQueueStore.getState().byThread.first).toBeUndefined();
  });

  it("ignores an in-flight snapshot across a remote desktop reset", async () => {
    const snapshot = Promise.withResolvers<ThreadFollowUpQueueState | null>();
    bridge.getThreadFollowUpQueue.mockReturnValue(snapshot.promise);
    const { result } = renderHook(() => useThreadFollowUpQueue("thread"));
    act(() => useThreadFollowUpQueueStore.getState().reset());
    await act(async () => snapshot.resolve(queued));
    expect(result.current).toBeNull();
    expect(useThreadFollowUpQueueStore.getState().byThread).toEqual({});
  });

  it("invalidates a history guard only when that thread's queue changes", () => {
    const guard = captureThreadFollowUpQueueSnapshot("thread");
    act(() => useThreadFollowUpQueueStore.getState().setQueue("other", queued));
    expect(isThreadFollowUpQueueSnapshotCurrent("thread", guard)).toBe(true);

    act(() => useThreadFollowUpQueueStore.getState().setQueue("thread", null));
    expect(isThreadFollowUpQueueSnapshotCurrent("thread", guard)).toBe(false);
  });
});

describe("optimistic follow-up edits", () => {
  const three: ThreadFollowUpQueueState = {
    paused: false,
    items: [
      { id: "a", prompt: "A", stagedAt: 1 },
      { id: "b", prompt: "B", stagedAt: 2 },
      { id: "c", prompt: "C", stagedAt: 3 },
    ],
  };
  const ids = (queue: ThreadFollowUpQueueState | null | undefined) =>
    queue?.items.map((item) => item.id);
  beforeEach(() => {
    useThreadFollowUpQueueStore.setState({ byThread: {}, pendingEdits: {} });
    // Keep hydration pending so only host events and local edits shape the queue.
    bridge.getThreadFollowUpQueue.mockReset().mockReturnValue(new Promise(() => {}));
  });

  it("applies remove, move, and pause on top of the host queue", () => {
    const entry = (edit: ThreadFollowUpQueueEdit) => applyPendingFollowUpEdits(three, [{ edit }]);
    expect(ids(entry({ kind: "remove", id: "b" }))).toEqual(["a", "c"]);
    expect(ids(entry({ kind: "move", id: "c", beforeId: "a" }))).toEqual(["c", "a", "b"]);
    expect(ids(entry({ kind: "move", id: "a", beforeId: null }))).toEqual(["b", "c", "a"]);
    expect(entry({ kind: "pause" })?.paused).toBe(true);
    expect(entry({ kind: "remove", id: "gone" })).toBe(three);
  });

  it("keeps a local edit across stale host events until the host confirms it", async () => {
    const ack = Promise.withResolvers<void>();
    act(() => useThreadFollowUpQueueStore.getState().setQueue("thread", three));
    const { result } = renderHook(() => useThreadFollowUpQueue("thread"));
    let done!: Promise<void>;
    act(() => {
      done = withOptimisticFollowUpEdit("thread", { kind: "remove", id: "a" }, () => ack.promise);
    });
    expect(ids(result.current)).toEqual(["b", "c"]);
    // A host event that predates the edit cannot resurrect the row.
    act(() => useThreadFollowUpQueueStore.getState().setQueue("thread", three));
    expect(ids(result.current)).toEqual(["b", "c"]);
    await act(async () => {
      ack.resolve();
      await done;
    });
    // The reply landed before the host's queue event: the row must stay hidden.
    expect(ids(result.current)).toEqual(["b", "c"]);
    act(() =>
      useThreadFollowUpQueueStore
        .getState()
        .setQueue("thread", { ...three, items: three.items.slice(1) }),
    );
    expect(ids(result.current)).toEqual(["b", "c"]);
    expect(useThreadFollowUpQueueStore.getState().pendingEdits).toEqual({});
  });

  it("drops an acknowledged edit after the fallback when no host event follows", async () => {
    vi.useFakeTimers();
    try {
      act(() => useThreadFollowUpQueueStore.getState().setQueue("thread", three));
      await act(async () => {
        await withOptimisticFollowUpEdit("thread", { kind: "remove", id: "a" }, () =>
          Promise.resolve(),
        );
      });
      expect(useThreadFollowUpQueueStore.getState().pendingEdits["thread"]).toHaveLength(1);
      act(() => {
        vi.advanceTimersByTime(3_000);
      });
      expect(useThreadFollowUpQueueStore.getState().pendingEdits).toEqual({});
    } finally {
      vi.useRealTimers();
    }
  });

  it("restores the host queue and rethrows when the command rejects", async () => {
    act(() => useThreadFollowUpQueueStore.getState().setQueue("thread", three));
    const { result } = renderHook(() => useThreadFollowUpQueue("thread"));
    const failure = new Error("offline");
    let outcome!: Promise<void>;
    act(() => {
      outcome = withOptimisticFollowUpEdit("thread", { kind: "remove", id: "a" }, () =>
        Promise.reject(failure),
      );
    });
    expect(ids(result.current)).toEqual(["b", "c"]);
    await act(async () => {
      await expect(outcome).rejects.toBe(failure);
    });
    expect(ids(result.current)).toEqual(["a", "b", "c"]);
  });

  it("ignores an earlier snapshot that resolves after a local edit was acknowledged", async () => {
    const snapshot = Promise.withResolvers<ThreadFollowUpQueueState | null>();
    bridge.getThreadFollowUpQueue.mockReturnValue(snapshot.promise);
    act(() => useThreadFollowUpQueueStore.getState().setQueue("thread", three));
    const { result } = renderHook(() => useThreadFollowUpQueue("thread"));

    await act(async () => {
      await withOptimisticFollowUpEdit("thread", { kind: "remove", id: "a" }, async () => {});
    });
    expect(ids(result.current)).toEqual(["b", "c"]);

    await act(async () => {
      snapshot.resolve(three);
      await Promise.resolve();
    });
    expect(ids(result.current)).toEqual(["b", "c"]);
  });
});
