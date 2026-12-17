import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "./appStore";
import { useThreadRuntimeItem } from "./useThreadRuntimeItem";
import { useThreadHistoryIndexStore } from "./threadHistoryIndexStore";
import { forgetRuntimeHistoryBoundary, runtimeHistoryBoundary } from "./runtimeHistoryBoundary";
import type { RuntimeChatItem } from "./slices/runtimeEventSlice";

vi.mock("./dbStorage", () => ({
  createDbStorage: () => ({ getItem: () => null, setItem() {}, removeItem() {} }),
}));

describe("useThreadRuntimeItem", () => {
  beforeEach(() => {
    useAppStore.setState({ runtimeItemsByIdByThread: {}, runtimeItemIdsByThread: {} });
    useThreadHistoryIndexStore.setState({ byThreadId: {} });
  });

  afterEach(() => {
    forgetRuntimeHistoryBoundary("indexed-thread");
    useThreadHistoryIndexStore.setState({ byThreadId: {} });
  });

  it("keeps live item data correct across navigation, background updates and recovery", () => {
    const start = (threadId: string) =>
      useAppStore.getState().applyRuntimeEvent(threadId, {
        type: "item.started",
        threadId,
        itemId: "item",
        itemType: "assistant_message",
      });
    start("a");
    start("b");
    let renders = 0;
    const { result, rerender } = renderHook(
      ({ threadId }) => {
        renders++;
        return useThreadRuntimeItem(threadId, "item");
      },
      { initialProps: { threadId: "a" } },
    );
    const initial = result.current;
    const initialRenders = renders;
    act(() =>
      useAppStore.getState().applyRuntimeEvent("b", {
        type: "content.delta",
        threadId: "b",
        itemId: "item",
        stream: "assistant_text",
        delta: "background",
      }),
    );
    expect(result.current).toBe(initial);
    expect(renders).toBe(initialRenders);

    rerender({ threadId: "b" });
    expect(result.current?.streams.assistant_text).toBe("background");
    act(() =>
      useAppStore.getState().applyRuntimeEvent("b", {
        type: "item.completed",
        threadId: "b",
        itemId: "item",
      }),
    );
    expect(result.current?.state).toBe("completed");
    act(() => {
      useAppStore.getState().clearThreadRuntimeEvents("b");
    });
    expect(result.current).toBeUndefined();
    act(() => start("b"));
    expect(result.current?.state).toBe("started");
  });

  it("resolves items that only exist in the loaded history index", () => {
    const threadId = "indexed-thread";
    const indexedItem: RuntimeChatItem = {
      id: "old-item",
      type: "assistant_message",
      state: "completed",
      payload: { role: "assistant", content: [{ kind: "text", text: "Old reply" }] },
      streams: {},
    };
    const boundary = runtimeHistoryBoundary(threadId);
    useThreadHistoryIndexStore.getState().setThreadHistoryIndexEntry(threadId, {
      status: "complete",
      items: [indexedItem],
      boundary,
      generation: boundary.generation,
    });

    const { result } = renderHook(() => useThreadRuntimeItem(threadId, "old-item"));
    expect(result.current).toBe(indexedItem);

    // Once the item hydrates into the runtime window, the window copy wins.
    const hydrated: RuntimeChatItem = {
      ...indexedItem,
      streams: { assistant_text: "hydrated" },
    };
    act(() => {
      useAppStore.setState({
        runtimeItemIdsByThread: { [threadId]: ["old-item"] },
        runtimeItemsByIdByThread: { [threadId]: { "old-item": hydrated } },
      });
    });
    expect(result.current).toBe(hydrated);
  });

  it("returns undefined without subscribing when itemId is undefined", () => {
    let renders = 0;
    const { result } = renderHook(() => {
      renders++;
      return useThreadRuntimeItem("a", undefined);
    });
    expect(result.current).toBeUndefined();
    const initialRenders = renders;

    act(() =>
      useAppStore.getState().applyRuntimeEvent("a", {
        type: "item.started",
        threadId: "a",
        itemId: "item",
        itemType: "assistant_message",
      }),
    );

    expect(result.current).toBeUndefined();
    expect(renders).toBe(initialRenders);
  });
});
