import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "@/renderer/state/appStore";
import { ensureThreadHistoryIndexLoaded } from "@/renderer/state/threadHistoryIndex";
import { usePrimeThreadHistoryIndex } from "./usePrimeThreadHistoryIndex";

vi.mock("@/renderer/state/threadHistoryIndex", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/renderer/state/threadHistoryIndex")>();
  return {
    ...actual,
    ensureThreadHistoryIndexLoaded: vi.fn<typeof actual.ensureThreadHistoryIndexLoaded>(),
  };
});

function focusThread(threadId: string, extraPanes: string[] = []) {
  useAppStore.setState({
    view: { kind: "thread", panes: [threadId, ...extraPanes] },
    focusedPaneId: threadId,
  });
}

describe("usePrimeThreadHistoryIndex", () => {
  beforeEach(() => {
    vi.mocked(ensureThreadHistoryIndexLoaded).mockClear();
    useAppStore.setState({ view: { kind: "draft", projectId: "project-1" } });
  });

  it("loads the history index when a thread takes focus", () => {
    renderHook(() => usePrimeThreadHistoryIndex());
    expect(ensureThreadHistoryIndexLoaded).not.toHaveBeenCalled();

    act(() => focusThread("thread-1"));
    expect(ensureThreadHistoryIndexLoaded).toHaveBeenCalledTimes(1);
    expect(ensureThreadHistoryIndexLoaded).toHaveBeenCalledWith("thread-1");
  });

  it("primes each newly focused thread but never background panes", () => {
    renderHook(() => usePrimeThreadHistoryIndex());

    // thread-2 and thread-3 sit in visible panes the whole time — only the
    // focused pane may trigger a load.
    act(() => focusThread("thread-1", ["thread-2", "thread-3"]));
    act(() => {
      useAppStore.setState({ focusedPaneId: "thread-2" });
    });

    expect(ensureThreadHistoryIndexLoaded).toHaveBeenCalledTimes(2);
    expect(ensureThreadHistoryIndexLoaded).toHaveBeenNthCalledWith(1, "thread-1");
    expect(ensureThreadHistoryIndexLoaded).toHaveBeenNthCalledWith(2, "thread-2");
    expect(ensureThreadHistoryIndexLoaded).not.toHaveBeenCalledWith("thread-3");
  });

  it("does not fire outside a thread view", () => {
    renderHook(() => usePrimeThreadHistoryIndex());

    act(() => focusThread("thread-1"));
    expect(ensureThreadHistoryIndexLoaded).toHaveBeenCalledTimes(1);

    act(() => {
      useAppStore.setState({ view: { kind: "draft", projectId: "project-1" } });
    });
    // The draft detour produced no call of its own.
    expect(ensureThreadHistoryIndexLoaded).toHaveBeenCalledTimes(1);

    // Refocusing is a fresh prime attempt — the loader dedupes downstream.
    act(() => focusThread("thread-1"));
    expect(ensureThreadHistoryIndexLoaded).toHaveBeenCalledTimes(2);
    expect(ensureThreadHistoryIndexLoaded).toHaveBeenNthCalledWith(2, "thread-1");
  });
});
