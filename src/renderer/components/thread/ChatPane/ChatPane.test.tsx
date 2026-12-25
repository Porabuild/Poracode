import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { toast } from "@heroui/react";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import type { CanonicalContentBlock, Project, Thread } from "@/shared/contracts";
import { HOME_PROJECT_ID } from "@/shared/homeScope";
import { assistantDisplayText } from "@/shared/assistantMessageText";
import { AppProvider } from "@/renderer/components/ui/provider";
import { DeferredItemMarkdownInner } from "@/renderer/deferredFeatures";
import { useAppStore } from "@/renderer/state/appStore";
import { initializeAdaptiveLayout, resetAdaptiveLayoutForTest } from "@/renderer/adaptiveLayout";
import { useComposerBubbleSlotStore } from "@/renderer/state/composerBubbleSlotStore";
import { useThreadForkStore } from "@/renderer/state/threadForkStore";
import { installRuntimeHistoryRecovery } from "@/renderer/state/runtimeInterestHydration";
import * as runtimeInterestHydration from "@/renderer/state/runtimeInterestHydration";
import { clearPendingRuntimeEvents } from "@/renderer/state/remote";
import { useRevertedPromptStore } from "../revertedPrompt";
import { ChatPane } from "./ChatPane";
import { byTextContent } from "@/renderer/testUtils/text";

const {
  hydrateThreadRuntimeItems,
  loadOlderThreadRuntimeItems,
  releaseThreadRuntimeItems,
  retainThreadRuntimeItems,
} = vi.hoisted(() => ({
  hydrateThreadRuntimeItems: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  loadOlderThreadRuntimeItems: vi.fn<() => Promise<boolean>>().mockResolvedValue(false),
  releaseThreadRuntimeItems: vi.fn<() => void>(),
  retainThreadRuntimeItems: vi.fn<() => void>(),
}));
const { hydrateFileCheckpoints, finalizeFileCheckpoint } = vi.hoisted(() => ({
  hydrateFileCheckpoints: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  finalizeFileCheckpoint: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
}));
const { retainRendererEventInterest } = vi.hoisted(() => {
  const release = vi.fn<() => void>();
  return {
    retainRendererEventInterest: vi.fn<() => { ready: Promise<void>; release: () => void }>(() => ({
      ready: Promise.resolve(),
      release,
    })),
  };
});
const { legendScrollToEnd, legendScrollToIndex, mockLegendSizes } = vi.hoisted(() => ({
  legendScrollToEnd: vi.fn<(options?: { animated?: boolean }) => void>(),
  legendScrollToIndex: vi.fn<(options: { index: number; viewPosition?: number }) => void>(),
  mockLegendSizes: new Map<string, number>(),
}));

vi.mock("@/renderer/state/chatRuntimePersister", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/renderer/state/chatRuntimePersister")>();
  return {
    ...actual,
    hydrateThreadRuntimeItems,
    hasHydratedThreadRuntimeItems: () => false,
    loadOlderThreadRuntimeItems,
    releaseThreadRuntimeItems,
    retainThreadRuntimeItems,
  };
});

vi.mock("@/renderer/state/fileCheckpointActions", () => ({
  hydrateFileCheckpoints,
  finalizeFileCheckpoint,
}));

vi.mock("@/renderer/state/rendererEventInterests", () => ({
  retainRendererEventInterest,
  snapshotRendererEventInterests: () => ({ terminalThreadIds: [], runtimeThreadIds: [] }),
  subscribeRendererEventInterests: () => () => {},
  noteRendererEventInterestWireCoverage: () => {},
}));

vi.mock("@legendapp/list/react", async () => {
  const React = await import("react");
  return {
    LegendList: React.forwardRef(function MockLegendList(
      props: {
        data: readonly { id: string }[];
        renderItem: (input: { item: { id: string }; index: number }) => React.ReactNode;
        keyExtractor: (item: { id: string }, index: number) => string;
        ListHeaderComponent?: React.ReactNode;
        ListEmptyComponent?: React.ReactNode;
        ListFooterComponent?: React.ReactNode;
        className?: string;
        contentContainerClassName?: string;
        contentContainerStyle?: React.CSSProperties;
        contentInsetEndAdjustment?: number;
        onLoad?: () => void;
        onStartReached?: () => void;
        onKeyDownCapture?: React.KeyboardEventHandler<HTMLDivElement>;
        onPointerDownCapture?: React.PointerEventHandler<HTMLDivElement>;
        onWheelCapture?: React.WheelEventHandler<HTMLDivElement>;
        style?: React.CSSProperties;
      },
      forwardedRef: React.ForwardedRef<unknown>,
    ) {
      const scrollRef = React.useRef<HTMLDivElement>(null);
      // Test-only row heights shared at module scope (like the sibling
      // MessageList mock): render reads them directly instead of through a
      // ref, which the compiler forbids during render.
      const totalSizeListenerRef = React.useRef<(() => void) | null>(null);
      const onLoadRef = React.useRef(props.onLoad);
      React.useImperativeHandle(forwardedRef, () => ({
        getScrollableNode: () => scrollRef.current,
        getState: () => ({
          sizes: mockLegendSizes,
          positionAtIndex: (index: number) =>
            props.data
              .slice(0, index)
              .reduce(
                (top, item, itemIndex) =>
                  top + (mockLegendSizes.get(props.keyExtractor(item, itemIndex)) ?? 100),
                0,
              ),
          indexByKey: (key: string) => {
            const index = props.data.findIndex((item) => item.id === key);
            return index < 0 ? undefined : index;
          },
          sizeAtIndex: (index: number) => {
            const item = props.data[index];
            return item
              ? (mockLegendSizes.get(props.keyExtractor(item, index)) ?? 100)
              : Number.NaN;
          },
          listen: (_name: string, listener: () => void) => {
            totalSizeListenerRef.current = listener;
            return () => {
              totalSizeListenerRef.current = null;
            };
          },
        }),
        scrollToEnd: (options?: { animated?: boolean }) => {
          legendScrollToEnd(options);
          const element = scrollRef.current;
          if (element) element.scrollTop = element.scrollHeight;
          return Promise.resolve();
        },
        scrollToIndex: (options: { index: number; viewPosition?: number }) => {
          legendScrollToIndex(options);
          return Promise.resolve();
        },
        setItemSize: (itemKey: string, size: { height: number }) => {
          mockLegendSizes.set(itemKey, size.height);
          const content = scrollRef.current?.querySelector(".legend-list-content-container");
          let top = 0;
          for (let index = 0; index < props.data.length; index += 1) {
            const item = props.data[index]!;
            const key = props.keyExtractor(item, index);
            const container = Array.from(content?.children ?? []).find(
              (element) => element instanceof HTMLElement && element.dataset.mockLegendKey === key,
            );
            if (container instanceof HTMLElement) container.style.top = `${top}px`;
            top += mockLegendSizes.get(key) ?? 100;
          }
          totalSizeListenerRef.current?.();
        },
      }));
      React.useLayoutEffect(() => {
        onLoadRef.current?.();
      }, []);
      return (
        <div
          ref={scrollRef}
          className={props.className}
          onKeyDownCapture={props.onKeyDownCapture}
          onPointerDownCapture={props.onPointerDownCapture}
          onWheelCapture={props.onWheelCapture}
          onScroll={(event) => {
            if (event.currentTarget.scrollTop === 0) props.onStartReached?.();
          }}
          style={props.style}
        >
          <div
            className={`legend-list-content-container ${props.contentContainerClassName ?? ""}`}
            style={props.contentContainerStyle}
            data-end-inset={props.contentInsetEndAdjustment}
          >
            {props.ListHeaderComponent}
            {props.data.length === 0 ? props.ListEmptyComponent : null}
            {props.data.map((item, index) => (
              <div
                key={props.keyExtractor(item, index)}
                data-mock-legend-key={props.keyExtractor(item, index)}
                style={{
                  position: "absolute",
                  top: `${props.data
                    .slice(0, index)
                    .reduce(
                      (top, preceding, precedingIndex) =>
                        top +
                        (mockLegendSizes.get(props.keyExtractor(preceding, precedingIndex)) ?? 100),
                      0,
                    )}px`,
                }}
              >
                {props.renderItem({ item, index })}
              </div>
            ))}
            {props.ListFooterComponent}
          </div>
        </div>
      );
    }),
  };
});

const showDangerToast = toast.danger;
const toastDangerSpy = vi.spyOn(toast, "danger").mockImplementation(() => undefined as never);

const originalResizeObserver = globalThis.ResizeObserver;

const project: Project = {
  id: "project-1",
  name: "Repo",
  location: {
    kind: "windows",
    path: "C:\\repo",
  },
  createdAt: "2026-03-28T00:00:00.000Z",
};

class MockResizeObserver {
  static instances = new Set<MockResizeObserver>();

  readonly #callback: ResizeObserverCallback;
  readonly #elements = new Set<Element>();

  constructor(callback: ResizeObserverCallback) {
    this.#callback = callback;
    MockResizeObserver.instances.add(this);
  }

  observe = (element: Element) => {
    this.#elements.add(element);
  };

  unobserve = (element: Element) => {
    this.#elements.delete(element);
  };

  disconnect = () => {
    this.#elements.clear();
    MockResizeObserver.instances.delete(this);
  };

  static reset() {
    MockResizeObserver.instances.clear();
  }

  static notify(element: Element) {
    for (const instance of MockResizeObserver.instances) {
      if (!instance.#elements.has(element)) continue;
      instance.#callback([{ target: element } as ResizeObserverEntry], instance as ResizeObserver);
    }
  }
}

beforeAll(async () => {
  globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
  await DeferredItemMarkdownInner.preload();
});

afterAll(() => {
  globalThis.ResizeObserver = originalResizeObserver;
});

describe("ChatPane", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    toast.clear();
    mockLegendSizes.clear();
    toastDangerSpy.mockClear();
    vi.useRealTimers();
    MockResizeObserver.reset();
    localStorage.clear();
    useRevertedPromptStore.setState({ byThread: {} });
    Object.defineProperty(window, "poracode", {
      configurable: true,
      writable: true,
      value: {
        dbSetState: vi
          .fn<(key: string, value: string) => Promise<void>>()
          .mockResolvedValue(undefined),
        dbTruncateThreadRuntimeAfter:
          vi.fn<typeof publishRuntimeTruncation>(publishRuntimeTruncation),
        dbSyncAll: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
        setWindowChrome: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
      },
    });
    useAppStore.setState((state) => ({
      ...state,
      projects: [],
      threads: [],
      view: { kind: "home" },
      runtimeItemIdsByThread: {},
      runtimeItemsByIdByThread: {},
      runtimeRequestsByThread: {},
      runtimeCompletedTurnsByThread: {},
      runtimeHydrationStatus: {},
      fileCheckpointsByThread: {},
      fileCheckpointTurnsByThread: {},
      provisioningWorktreeThreadIds: {},
      connectingThreadIds: {},
      pendingComposerFocusThreadId: null,
    }));
  });

  afterEach(clearPendingRuntimeEvents);

  it("shows the submitted prompt while its worktree is being created", async () => {
    const thread = {
      ...makeThread(),
      status: "launching",
      worktreeBranch: "poracode/feature",
    } as Thread;
    useAppStore.setState({
      threads: [thread],
      provisioningWorktreeThreadIds: { [thread.id]: true },
    });
    seedUserMessage(thread.id, "Build the feature");

    const { rerender } = renderChatPane(thread);

    expect(await screen.findByText("Build the feature")).toBeInTheDocument();
    expect(screen.getByText("Creating worktree…")).toBeInTheDocument();

    useAppStore.setState({ provisioningWorktreeThreadIds: {} });
    rerender(
      <AppProvider>
        <ChatPane {...chatPaneProps({ ...thread, status: "working" })} />
      </AppProvider>,
    );

    expect(screen.queryByText("Creating worktree…")).not.toBeInTheDocument();
  });

  it("keeps hydration silent without a transcript error or false empty hint", async () => {
    const thread = { ...makeThread(), status: "idle" as const };
    useAppStore.setState({ threads: [thread] });

    renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));
    expect(screen.getByText("No messages yet")).toBeInTheDocument();

    // First read in flight: suppress the empty hint without flashing a loader immediately.
    useAppStore.setState({ runtimeHydrationStatus: { [thread.id]: "pending" } });
    await waitFor(() => expect(screen.queryByText("No messages yet")).not.toBeInTheDocument());
    expect(screen.queryByTestId("chat-delayed-hydration-loader")).not.toBeInTheDocument();
    expect(screen.queryByText("Loading messages…")).not.toBeInTheDocument();

    // Failed reads are reported by the composer, never inside the transcript.
    useAppStore.setState({ runtimeHydrationStatus: { [thread.id]: "failed" } });
    await waitFor(() => expect(screen.queryByText("Loading messages…")).not.toBeInTheDocument());
    expect(screen.queryByText("Messages could not be loaded.")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();

    // Success clears the status back to the honest empty state.
    useAppStore.setState({ runtimeHydrationStatus: {} });
    await waitFor(() => expect(screen.getByText("No messages yet")).toBeInTheDocument());
    expect(screen.queryByText("Messages could not be loaded.")).not.toBeInTheDocument();
  });

  it.each([false, true])("names agent startup accurately (saved session: %s)", (resuming) => {
    const thread: Thread = {
      ...makeThread(),
      status: "launching",
      ...(resuming
        ? {
            sessionRef: {
              providerSessionId: "saved-session",
              discoveredAt: new Date().toISOString(),
            },
          }
        : {}),
    };
    useAppStore.setState({ threads: [thread] });
    renderChatPane(thread);
    expect(
      screen.getByText(resuming ? "Resuming session…" : "Starting agent…"),
    ).toBeInTheDocument();
    expect(screen.queryByText(/^Working for/)).not.toBeInTheDocument();
  });

  it("shows session resumption without starting a working timer during GUI reconnect", () => {
    const thread = { ...makeThread(), status: "idle" as const };
    useAppStore.setState({
      threads: [thread],
      connectingThreadIds: { [thread.id]: "connection-1" },
    });

    renderChatPane(thread);

    expect(screen.getByText("Resuming session…")).toBeInTheDocument();
    expect(screen.queryByText(/^Working for/)).not.toBeInTheDocument();
    expect(screen.queryByText("No messages yet")).not.toBeInTheDocument();
  });

  it("keeps history warnings out of supplementary transcript content", async () => {
    const thread = { ...makeThread(), status: "idle" as const };
    useAppStore.setState({
      threads: [thread],
      runtimeHydrationStatus: { [thread.id]: "failed" },
    });

    renderChatPane(thread, { hasSupplementaryContent: true });

    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    expect(screen.queryByText("Messages could not be loaded.")).not.toBeInTheDocument();
  });

  it("keeps a reopened failed transcript hidden until recovery validates it", async () => {
    const thread = {
      ...makeThread(),
      status: "idle" as const,
      lastTurnStartedAt: "2026-05-01T12:00:00.000Z",
      lastTurnEndedAt: "2026-05-01T15:36:00.000Z",
    };
    useAppStore.setState({
      threads: [thread],
      runtimeHydrationStatus: { [thread.id]: "failed" },
    });
    seedAssistantMessage(thread.id, "Previously loaded reply");
    const recover = vi.fn<(threadId: string) => void>();
    const uninstall = installRuntimeHistoryRecovery(recover);
    try {
      renderChatPane(thread);
      expect(screen.queryByText("Previously loaded reply")).not.toBeInTheDocument();
      expect(screen.queryByText(/^Worked for/)).not.toBeInTheDocument();
      expect(screen.queryByText("Messages could not be loaded.")).not.toBeInTheDocument();
      await waitFor(() => expect(recover).toHaveBeenCalledExactlyOnceWith(thread.id));
      expect(screen.queryByText("Previously loaded reply")).not.toBeInTheDocument();
      act(() => {
        useAppStore.getState().setRuntimeHydrationStatus(thread.id, null);
      });
      expect(await screen.findByText("Previously loaded reply")).toBeInTheDocument();
      expect(screen.getByText(/^Worked for/)).toBeInTheDocument();
    } finally {
      uninstall();
    }
  });

  it.each(["idle", "inactive", "working"] as const)(
    "keeps a %s thread's failed history warning outside the transcript",
    async (status) => {
      const thread = {
        ...makeThread(),
        status,
        lastTurnStartedAt: "2026-05-01T12:00:00.000Z",
        lastTurnEndedAt: "2026-05-01T15:36:00.000Z",
        ...(status === "working"
          ? { activeTurnStartedAt: new Date(Date.now() - 5_000).toISOString() }
          : {}),
      };
      useAppStore.setState({
        threads: [thread],
        runtimeHydrationStatus: { [thread.id]: "failed" },
      });
      // A failed load retries through the reducer that owns the thread's queue.
      const recover = vi.fn<(threadId: string) => void>();
      const uninstall = installRuntimeHistoryRecovery(recover);
      onTestFinished(uninstall);

      renderChatPane(thread);

      expect(screen.queryByText("Messages could not be loaded.")).not.toBeInTheDocument();
      expect(screen.queryByText(/^Worked for/)).not.toBeInTheDocument();
      expect(screen.queryAllByText(/^Working for/)).toHaveLength(status === "working" ? 1 : 0);
      await waitFor(() => expect(recover).toHaveBeenCalledExactlyOnceWith(thread.id));

      act(() => {
        seedAssistantMessage(thread.id, "Recovered saved reply");
        useAppStore.getState().setRuntimeHydrationStatus(thread.id, null);
      });
      expect(await screen.findByText("Recovered saved reply")).toBeInTheDocument();
      expect(screen.queryByText("Messages could not be loaded.")).not.toBeInTheDocument();
    },
  );

  it("shows the working timer instead of connecting while a live turn's history is still loading", async () => {
    const thread = {
      ...makeThread(),
      status: "working" as const,
      activeTurnStartedAt: new Date(Date.now() - 5_000).toISOString(),
    };
    useAppStore.setState({
      threads: [thread],
      runtimeHydrationStatus: { [thread.id]: "pending" },
    });

    renderChatPane(thread);

    expect(await screen.findByText(/^Working for/)).toBeInTheDocument();
    expect(screen.queryByText("Loading messages…")).not.toBeInTheDocument();
  });

  it.each([
    ["idle", 75_000],
    ["idle", 700],
    ["inactive", 75_000],
    ["inactive", 700],
  ] as const)(
    "keeps an %s thread's completed history loading silent (%i ms turn)",
    async (status, durationMs) => {
      const startedAt = "2026-05-01T12:00:00.000Z";
      const thread = {
        ...makeThread(),
        status,
        lastTurnStartedAt: startedAt,
        lastTurnEndedAt: new Date(Date.parse(startedAt) + durationMs).toISOString(),
      };
      useAppStore.setState({
        threads: [thread],
        runtimeHydrationStatus: { [thread.id]: "pending" },
      });

      renderChatPane(thread);

      expect(screen.queryByText("Loading messages…")).not.toBeInTheDocument();
      expect(screen.queryByText(/^Worked for/)).not.toBeInTheDocument();
    },
  );

  it.each([
    ["local", 180],
    ["paired", 350],
  ] as const)(
    "shows the delayed loading indicator for a slow %s read after %ims",
    (host, delay) => {
      vi.useFakeTimers();
      const thread = {
        ...makeThread(),
        status: "idle" as const,
        ...(host === "paired" ? { remoteServerId: "host", remoteId: "remote" } : {}),
      };
      useAppStore.setState({
        threads: [thread],
        runtimeHydrationStatus: { [thread.id]: "pending" },
      });
      useAppStore.getState().setRuntimeHydrationStatus(thread.id, null);
      useAppStore.getState().setRuntimeHydrationStatus(thread.id, "pending");
      try {
        renderChatPane(thread);
        expect(screen.queryByTestId("chat-delayed-hydration-loader")).not.toBeInTheDocument();

        act(() => {
          vi.advanceTimersByTime(delay - 5);
        });
        expect(screen.queryByTestId("chat-delayed-hydration-loader")).not.toBeInTheDocument();

        act(() => {
          vi.advanceTimersByTime(10);
        });
        expect(screen.getByTestId("chat-delayed-hydration-loader")).toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("does not mount an unverified resident transcript before its authoritative replacement", async () => {
    const thread = { ...makeThread(), status: "idle" as const };
    useAppStore.setState({ threads: [thread], runtimeHydrationStatus: { [thread.id]: "pending" } });
    seedAssistantMessage(thread.id, "Stale cached answer");
    const reader = vi
      .spyOn(runtimeInterestHydration, "adoptRuntimeThreadReader")
      .mockReturnValue({ ready: new Promise(() => {}), release: () => {} });
    try {
      renderChatPane(thread);
      expect(screen.queryByText("Stale cached answer")).not.toBeInTheDocument();
      act(() => {
        useAppStore.getState().clearThreadRuntimeEvents(thread.id);
        seedAssistantMessage(thread.id, "Authoritative final answer");
        useAppStore.getState().setRuntimeHydrationStatus(thread.id, null);
      });
      expect(await screen.findByText("Authoritative final answer")).toBeInTheDocument();
      expect(screen.queryByText("Stale cached answer")).not.toBeInTheDocument();
    } finally {
      reader.mockRestore();
    }
  });

  it.each([false, true])(
    "reveals measured history after stable animation frames for remote=%s",
    (remote) => {
      const thread: Thread = {
        ...makeThread(),
        ...(remote ? { remoteServerId: "remote-host", remoteId: "remote-thread" } : {}),
      };
      useAppStore.setState({ threads: [thread] });
      seedAssistantMessage(thread.id, "Measured history");
      const height = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
      const reader = vi
        .spyOn(runtimeInterestHydration, "adoptRuntimeThreadReader")
        .mockReturnValue({
          ready: Promise.resolve(),
          release: () => {},
        });
      const animationFrames = new Map<number, FrameRequestCallback>();
      let nextAnimationFrameHandle = 0;
      const frameRequest = vi
        .spyOn(window, "requestAnimationFrame")
        .mockImplementation((callback: FrameRequestCallback) => {
          nextAnimationFrameHandle += 1;
          animationFrames.set(nextAnimationFrameHandle, callback);
          return nextAnimationFrameHandle;
        });
      const frameCancel = vi
        .spyOn(window, "cancelAnimationFrame")
        .mockImplementation((handle: number) => {
          animationFrames.delete(handle);
        });
      const flushPaint = () => {
        const callbacks = [...animationFrames.values()];
        animationFrames.clear();
        act(() => callbacks.forEach((callback) => callback(0)));
      };
      const onInitialScrollSettled = vi.fn<() => void>();
      try {
        const { container, unmount } = renderChatPane(thread, { onInitialScrollSettled });
        const content = getContentElement(getScrollElement(container));
        expect(onInitialScrollSettled).not.toHaveBeenCalled();
        expect(content).toHaveClass("opacity-0");

        flushPaint();
        expect(onInitialScrollSettled).not.toHaveBeenCalled();
        expect(content).toHaveClass("opacity-0");

        flushPaint();
        expect(onInitialScrollSettled).toHaveBeenCalledOnce();
        expect(content).not.toHaveClass("opacity-0");
        unmount();
      } finally {
        height.mockRestore();
        reader.mockRestore();
        frameRequest.mockRestore();
        frameCancel.mockRestore();
      }
    },
  );

  it("waits for the initial history layout before paging at the start", async () => {
    const thread = makeThread();
    seedAssistantMessage(thread.id, "Latest answer");
    loadOlderThreadRuntimeItems.mockResolvedValueOnce(true);
    const onInitialScrollSettled = vi.fn<() => void>();

    const { container } = renderChatPane(thread, { onInitialScrollSettled });
    const scrollElement = getScrollElement(container);
    installScrollMetrics(scrollElement, {
      scrollHeight: 1_200,
      clientHeight: 600,
      scrollTop: 0,
    });
    fireEvent.scroll(scrollElement, { target: { scrollTop: 0 } });
    expect(onInitialScrollSettled).not.toHaveBeenCalled();
    expect(loadOlderThreadRuntimeItems).not.toHaveBeenCalled();

    await waitFor(() => expect(onInitialScrollSettled).toHaveBeenCalled());
    expect(loadOlderThreadRuntimeItems).not.toHaveBeenCalled();
    fireEvent.scroll(scrollElement, { target: { scrollTop: 0 } });

    await waitFor(() => expect(loadOlderThreadRuntimeItems).toHaveBeenCalledTimes(1));
    expect(loadOlderThreadRuntimeItems).toHaveBeenLastCalledWith(thread.id);
  });

  it("fills a short initial page after its rows have been measured", async () => {
    const thread = makeThread();
    seedAssistantMessage(thread.id, "Short answer");
    loadOlderThreadRuntimeItems.mockResolvedValueOnce(false);
    const onInitialScrollSettled = vi.fn<() => void>();

    const { container } = renderChatPane(thread, { onInitialScrollSettled });
    const scrollElement = getScrollElement(container);
    installScrollMetrics(scrollElement, {
      scrollHeight: 600,
      clientHeight: 600,
      scrollTop: 0,
    });
    expect(loadOlderThreadRuntimeItems).not.toHaveBeenCalled();

    await waitFor(() => expect(onInitialScrollSettled).toHaveBeenCalled());
    await waitFor(() => expect(loadOlderThreadRuntimeItems).toHaveBeenCalledOnce());
    expect(loadOlderThreadRuntimeItems).toHaveBeenLastCalledWith(thread.id);
  });

  it("settles the first history rows even if the loading placeholder settled earlier", async () => {
    const thread = makeThread();
    const onInitialScrollSettled = vi.fn<() => void>();
    const { container } = renderChatPane(thread, { onInitialScrollSettled });
    const scrollElement = getScrollElement(container);
    installScrollMetrics(scrollElement, {
      scrollHeight: 1_200,
      clientHeight: 600,
      scrollTop: 0,
    });
    await waitFor(() => expect(onInitialScrollSettled).toHaveBeenCalledOnce());

    act(() => seedAssistantMessage(thread.id, "Late initial history"));
    fireEvent.scroll(scrollElement, { target: { scrollTop: 0 } });
    expect(loadOlderThreadRuntimeItems).not.toHaveBeenCalled();
    expect(getContentElement(scrollElement)).toHaveClass("opacity-0");

    await waitFor(() => expect(onInitialScrollSettled).toHaveBeenCalledTimes(2));
    expect(getContentElement(scrollElement)).not.toHaveClass("opacity-0");
    expect(loadOlderThreadRuntimeItems).not.toHaveBeenCalled();

    fireEvent.scroll(scrollElement, { target: { scrollTop: 0 } });
    await waitFor(() => expect(loadOlderThreadRuntimeItems).toHaveBeenCalledOnce());
  });

  it("resolves a bare filename chip through the project index before opening it", async () => {
    const thread = makeThread();
    seedAssistantMessage(thread.id, "Open BrowserPanelManager.ts:288.");
    useAppStore.setState({ projects: [project] });
    const searchProjectFiles = vi
      .fn<typeof window.poracode.searchProjectFiles>()
      .mockResolvedValue({
        entries: [
          {
            path: "src/main/browser/BrowserPanelManager.ts",
            name: "BrowserPanelManager.ts",
            type: "file",
          },
        ],
        totalIndexed: 1,
      });
    Object.assign(window.poracode, { searchProjectFiles });
    const onOpenProjectRelativePath = vi.fn<(path: string, lineNumber?: number) => void>();

    renderChatPane(thread, { onOpenProjectRelativePath });

    fireEvent.click(await screen.findByRole("button", { name: /BrowserPanelManager\.ts.*288/ }));

    await waitFor(() =>
      expect(onOpenProjectRelativePath).toHaveBeenCalledWith(
        "src/main/browser/BrowserPanelManager.ts",
        288,
      ),
    );
    expect(searchProjectFiles).toHaveBeenCalledWith({
      projectLocation: project.location,
      query: "BrowserPanelManager.ts",
      limit: 5,
    });
  });

  it("keeps the chat pinned when the last assistant message grows without changing the scroll anchor", async () => {
    const thread = makeThread();
    seedAssistantMessage(thread.id, "Inspect output");

    const { container } = renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    const scrollElement = getScrollElement(container);
    const metrics = installScrollMetrics(scrollElement, {
      scrollHeight: 200,
      clientHeight: 100,
      scrollTop: 0,
    });

    act(() => {
      metrics.setScrollTop(200);
      fireEvent.scroll(scrollElement);
    });

    act(() => {
      appendAssistantText(thread.id, " — Open logs");
    });

    await screen.findByText(/Open logs/, {}, { timeout: 3_000 });

    act(() => {
      metrics.setScrollHeight(300);
      MockResizeObserver.notify(scrollElement);
    });

    await waitFor(() => expect(metrics.getScrollTop()).toBe(300));
  });

  it("does not duplicate native sticky growth with virtualizer reconciliation", async () => {
    const thread = makeThread();
    seedAssistantMessage(thread.id, "Inspect output");
    useAppStore.setState({ projects: [project] });

    const { container } = renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    const scrollElement = getScrollElement(container);
    const contentElement = getContentElement(scrollElement);
    const metrics = installScrollMetrics(scrollElement, {
      scrollHeight: 200,
      clientHeight: 100,
      scrollTop: 0,
    });

    act(() => {
      metrics.setScrollTop(200);
      fireEvent.scroll(scrollElement);
    });
    legendScrollToEnd.mockClear();

    act(() => {
      metrics.setScrollHeight(300);
      // LegendList's end anchor applies the virtual row delta first.
      metrics.setScrollTop(300);
      MockResizeObserver.notify(contentElement);
    });

    expect(legendScrollToEnd).not.toHaveBeenCalled();
    expect(metrics.getScrollTop()).toBe(300);
  });

  it("reconciles the virtualizer when sticky tail content changes", async () => {
    const thread = makeThread();
    seedAssistantMessage(thread.id, "Inspect output");
    useAppStore.setState({ projects: [project] });

    const { container } = renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    const scrollElement = getScrollElement(container);
    const metrics = installScrollMetrics(scrollElement, {
      scrollHeight: 200,
      clientHeight: 100,
      scrollTop: 0,
    });

    act(() => {
      metrics.setScrollTop(200);
      fireEvent.scroll(scrollElement);
    });
    legendScrollToEnd.mockClear();

    act(() => {
      metrics.setScrollHeight(300);
      appendAssistantText(thread.id, " continued");
    });

    await waitFor(() => expect(legendScrollToEnd).toHaveBeenCalledWith({ animated: false }));
    expect(metrics.getScrollTop()).toBe(300);
  });

  it("disables native browser scroll anchoring on the managed chat scroller", async () => {
    const thread = makeThread();
    seedAssistantMessage(thread.id, "Inspect output");

    const { container } = renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    expect(getScrollElement(container).className).toContain("[overflow-anchor:none]");
  });

  it("sizes the chat scroller below in-flow banners so the tail stays above the composer", async () => {
    const thread: Thread = {
      ...makeThread(),
      forkedFrom: {
        version: 1,
        threadId: "thread-source",
        title: "Source thread",
        throughItemId: "assistant-source",
        inheritedTurnCount: 1,
        contextStrategy: "transcript",
      },
    };
    useAppStore.setState({ threads: [thread] });
    seedAssistantMessage(thread.id, "Inspect output");

    const { container } = renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    // A full-height scroller placed after a banner overflows its container by
    // the banner height, hiding the "Working for" footer under the composer.
    const scroller = getScrollElement(container);
    const banner = screen.getByTestId("thread-fork-source");
    expect(banner.parentElement).toBe(scroller.parentElement);
    expect(scroller.parentElement?.className).toContain("flex-col");
    expect(scroller.className).toContain("flex-1");
    expect(scroller.className).not.toContain("h-full");
  });

  it("does not disturb the native end anchor when bottom-pinned content collapses", async () => {
    const thread = makeThread();
    seedPlanItem(thread.id, [{ step: "Inspect output", status: "in_progress" }]);

    const { container } = renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    const scrollElement = getScrollElement(container);
    const contentElement = getContentElement(scrollElement);
    const metrics = installScrollMetrics(scrollElement, {
      scrollHeight: 320,
      clientHeight: 100,
      scrollTop: 0,
    });

    act(() => {
      metrics.setScrollTop(320);
      fireEvent.scroll(scrollElement);
    });

    act(() => {
      metrics.setScrollHeight(220);
      // LegendList's end anchor applies the virtual row delta first.
      metrics.setScrollTop(220);
      MockResizeObserver.notify(contentElement);
    });

    expect(metrics.getScrollTop()).toBe(220);
  });

  it("stays sticky when scrollHeight grows after a programmatic scroll lands", async () => {
    const thread = makeThread();
    seedPlanItem(thread.id, [{ step: "Inspect output", status: "in_progress" }]);

    const { container } = renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    const scrollElement = getScrollElement(container);
    const contentElement = getContentElement(scrollElement);
    const metrics = installScrollMetrics(scrollElement, {
      scrollHeight: 200,
      clientHeight: 100,
      scrollTop: 0,
    });

    act(() => {
      metrics.setScrollTop(100);
      fireEvent.scroll(scrollElement);
    });

    // Race: virtualizer measurement grows scrollHeight after the auto-pin
    // landed, but the delayed scroll event for that programmatic scroll only
    // fires now. Bare `!isAtBottom` must not disengage sticky here, or the
    // corrective re-pin will skip and the "scroll to bottom" button will
    // appear despite the user wanting to stay pinned.
    act(() => {
      metrics.setScrollHeight(300);
      fireEvent.scroll(scrollElement);
    });

    act(() => {
      // LegendList's end anchor applies the delayed virtual row delta.
      metrics.setScrollTop(300);
      MockResizeObserver.notify(contentElement);
    });

    expect(metrics.getScrollTop()).toBe(300);
  });

  it("streams assistant text without rerendering the outer chat row for each delta", async () => {
    const thread = makeThread();
    seedAssistantMessage(thread.id, "stream begins");
    localStorage.setItem("lc-chat-debug-renders", "1");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      renderChatPane(thread);
      await screen.findByText(/stream begins/);
      const rowRender = expect.objectContaining({ itemId: ASSISTANT_ITEM_ID });
      expect(log).toHaveBeenCalledWith("[lc-chat-debug] ChatItemRow render", rowRender);
      log.mockClear();
      for (let i = 0; i < 25; i++) act(() => appendAssistantText(thread.id, ` chunk${i}`));
      await screen.findByText(/chunk23 chunk24/);
      expect(log).not.toHaveBeenCalledWith("[lc-chat-debug] ChatItemRow render", rowRender);
    } finally {
      log.mockRestore();
      localStorage.removeItem("lc-chat-debug-renders");
    }
  });

  it.each([
    ["wheel", "stream"],
    ["touch", "stream"],
    ["wheel", "authoritative payload"],
  ])(
    "freezes bounded text after %s scrollback and handles %s completion while canonical text advances",
    async (gesture, completionSource) => {
      const thread = makeThread();
      const source = `${"earlier ".repeat(4_000)}reader visible marker`;
      seedAssistantMessage(thread.id, source);
      const { container } = renderChatPane(thread);
      await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));
      const body = await screen.findByText(/reader visible marker/);
      const visibleText = body.textContent;
      const scrollElement = getScrollElement(container);
      const contentElement = getContentElement(scrollElement);
      const metrics = installScrollMetrics(scrollElement, {
        scrollHeight: 1_000,
        clientHeight: 200,
        scrollTop: 800,
      });
      act(() => {
        metrics.setScrollTop(1_000);
        fireEvent.scroll(scrollElement);
        if (gesture === "touch") fireEvent.pointerDown(body, { pointerType: "touch" });
        else fireEvent.wheel(scrollElement, { deltaY: -120 });
        metrics.setScrollTop(400);
        fireEvent.scroll(scrollElement);
      });
      const delta = `${"new content ".repeat(2_000)}current canonical marker`;
      act(() => appendAssistantText(thread.id, delta));
      expect(
        useAppStore.getState().runtimeItemsByIdByThread[thread.id]![ASSISTANT_ITEM_ID]!.streams
          .assistant_text,
      ).toBe(source + delta);
      expect(body.textContent).toBe(visibleText);
      expect(screen.queryByText(/current canonical marker/)).not.toBeInTheDocument();
      const payloadText = `${"authoritative ".repeat(3_000)}authoritative replacement marker`;
      act(() => {
        useAppStore.getState().applyRuntimeEvent(thread.id, {
          type: "item.completed",
          threadId: thread.id,
          itemId: ASSISTANT_ITEM_ID,
          ...(completionSource === "authoritative payload"
            ? {
                payload: {
                  content: [{ kind: "text", text: payloadText }],
                  displayAuthoritative: true,
                },
              }
            : {}),
        });
        MockResizeObserver.notify(contentElement);
      });
      const currentBody = container.querySelector(".whitespace-pre-wrap");
      const expectedPausedText =
        completionSource === "authoritative payload" ? payloadText.slice(-8_192) : visibleText;
      const finalText = completionSource === "authoritative payload" ? payloadText : source + delta;
      expect(currentBody?.textContent).toBe(expectedPausedText);
      expect(
        assistantDisplayText(
          useAppStore.getState().runtimeItemsByIdByThread[thread.id]![ASSISTANT_ITEM_ID]!,
        ),
      ).toBe(finalText);
      expect(metrics.getScrollTop()).toBe(400);
      fireEvent.click(screen.getByRole("button", { name: "Scroll to bottom" }));
      expect(container.querySelector(".whitespace-pre-wrap")?.textContent).toBe(
        finalText.slice(-8_192),
      );
      expect(screen.queryByText(/reader visible marker/)).not.toBeInTheDocument();
      expect(metrics.getScrollTop()).toBe(1_000);
    },
  );

  it("does not pull the user back to the bottom after they scroll up", async () => {
    const thread = makeThread();
    seedAssistantMessage(thread.id, "Inspect output");

    const { container } = renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    const scrollElement = getScrollElement(container);
    const contentElement = getContentElement(scrollElement);
    const metrics = installScrollMetrics(scrollElement, {
      scrollHeight: 200,
      clientHeight: 100,
      scrollTop: 0,
    });

    act(() => {
      metrics.setScrollTop(200);
      fireEvent.scroll(scrollElement);
    });

    act(() => {
      fireEvent.wheel(scrollElement, { deltaY: -120 });
      metrics.setScrollTop(80);
      fireEvent.scroll(scrollElement);
    });

    act(() => {
      appendAssistantText(thread.id, " — Open logs");
    });

    await screen.findByText(/Open logs/);

    act(() => {
      metrics.setScrollHeight(300);
      MockResizeObserver.notify(contentElement);
    });

    await waitFor(() => expect(metrics.getScrollTop()).toBe(80));
  });

  it("does not re-stick when the scrollbar thumb is dragged away from the bottom", async () => {
    // Regression: native scrollbar thumbs often never fire pointerdown on the
    // scroller (Windows overlay scrollbars) — only scroll. Sticky used to
    // require a prior intent flag to release, so ResizeObserver re-pins yanked
    // the thumb back to the bottom mid-drag.
    const thread = makeThread();
    seedAssistantMessage(thread.id, "Inspect output");

    const { container } = renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    const scrollElement = getScrollElement(container);
    const contentElement = getContentElement(scrollElement);
    const metrics = installScrollMetrics(scrollElement, {
      scrollHeight: 200,
      clientHeight: 100,
      scrollTop: 0,
    });

    act(() => {
      metrics.setScrollTop(200);
      fireEvent.scroll(scrollElement);
    });

    act(() => {
      // No pointerdown — mirrors a native thumb drag that only emits scroll.
      metrics.setScrollTop(80);
      fireEvent.scroll(scrollElement);
    });

    act(() => {
      metrics.setScrollHeight(300);
      MockResizeObserver.notify(contentElement);
    });

    await waitFor(() => expect(metrics.getScrollTop()).toBe(80));
  });

  it("does not re-stick when the scrollbar thumb is dragged while content height grows", async () => {
    // Working-thread regression: a thumb drag often coincides with streaming
    // growth. Height growth must not be treated as a layout clamp that keeps
    // sticky on — otherwise the next ResizeObserver re-pin yanks the thumb.
    const thread = makeThread();
    seedAssistantMessage(thread.id, "Inspect output");

    const { container } = renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    const scrollElement = getScrollElement(container);
    const contentElement = getContentElement(scrollElement);
    const metrics = installScrollMetrics(scrollElement, {
      scrollHeight: 200,
      clientHeight: 100,
      scrollTop: 0,
    });

    act(() => {
      metrics.setScrollTop(200);
      fireEvent.scroll(scrollElement);
    });

    act(() => {
      // Thumb drag + live stream in the same scroll tick: height grew, scrollTop
      // moved up, no pointerdown.
      metrics.setScrollHeight(280);
      metrics.setScrollTop(80);
      fireEvent.scroll(scrollElement);
    });

    act(() => {
      metrics.setScrollHeight(360);
      MockResizeObserver.notify(contentElement);
    });

    await waitFor(() => expect(metrics.getScrollTop()).toBe(80));
  });

  it("does not snap back to the bottom after a tiny upward scroll within the bottom epsilon", async () => {
    // Regression: a wheel-up of only 1–3 px disables sticky in the wheel
    // handler, but the resulting scroll event arrives with `isAtBottom` still
    // true (within `BOTTOM_EPSILON_PX = 4`). The `else if (isAtBottom)` branch
    // used to unconditionally re-enable sticky here, so the next streaming
    // delta would slam scrollTop back to scrollHeight.
    const thread = makeThread();
    seedAssistantMessage(thread.id, "Inspect output");

    const { container } = renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    const scrollElement = getScrollElement(container);
    const contentElement = getContentElement(scrollElement);
    const metrics = installScrollMetrics(scrollElement, {
      scrollHeight: 200,
      clientHeight: 100,
      scrollTop: 0,
    });

    act(() => {
      metrics.setScrollTop(100);
      fireEvent.scroll(scrollElement);
    });

    act(() => {
      fireEvent.wheel(scrollElement, { deltaY: -2 });
      metrics.setScrollTop(98);
      fireEvent.scroll(scrollElement);
    });

    act(() => {
      appendAssistantText(thread.id, " — Open logs");
    });

    await screen.findByText(/Open logs/);

    act(() => {
      metrics.setScrollHeight(300);
      MockResizeObserver.notify(contentElement);
    });

    await waitFor(() => expect(metrics.getScrollTop()).toBe(98));
  });

  it("re-pins to the bottom when the user scrolls back down to it", async () => {
    const thread = makeThread();
    seedAssistantMessage(thread.id, "Inspect output");

    const { container } = renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    const scrollElement = getScrollElement(container);
    const contentElement = getContentElement(scrollElement);
    const metrics = installScrollMetrics(scrollElement, {
      scrollHeight: 200,
      clientHeight: 100,
      scrollTop: 0,
    });

    act(() => {
      metrics.setScrollTop(100);
      fireEvent.scroll(scrollElement);
    });

    act(() => {
      fireEvent.wheel(scrollElement, { deltaY: -120 });
      metrics.setScrollTop(20);
      fireEvent.scroll(scrollElement);
    });

    // User scrolls back down to the bottom — direction is downward and lands
    // at-bottom, so sticky must re-engage.
    act(() => {
      metrics.setScrollTop(100);
      fireEvent.scroll(scrollElement);
    });

    act(() => {
      appendAssistantText(thread.id, " — Open logs");
    });

    await screen.findByText(/Open logs/);

    act(() => {
      metrics.setScrollHeight(300);
      // LegendList follows the append after sticky mode was re-engaged.
      metrics.setScrollTop(300);
      MockResizeObserver.notify(contentElement);
    });

    await waitFor(() => expect(metrics.getScrollTop()).toBe(300));
  });

  it.each([true, false])(
    "resumes following on a downward wheel after layout growth: %s",
    async (wheelDown) => {
      const thread = makeThread();
      seedAssistantMessage(thread.id, "Inspect output");

      let now = 1_000;
      const performanceNow = vi.spyOn(performance, "now").mockImplementation(() => now);
      try {
        const { container } = renderChatPane(thread);
        await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

        const scrollElement = getScrollElement(container);
        const contentElement = getContentElement(scrollElement);
        const metrics = installScrollMetrics(scrollElement, {
          scrollHeight: 200,
          clientHeight: 100,
          scrollTop: 0,
        });

        // Let the initial settle finish before scrolling: its reveal watchdog
        // would otherwise force a bottom pin later and mask the wheel wiring.
        await act(async () => {
          await new Promise<void>((resolve) =>
            requestAnimationFrame(() =>
              requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
            ),
          );
        });

        act(() => {
          metrics.setScrollTop(100);
          fireEvent.scroll(scrollElement);
        });

        // Wheel up and scroll away: sticky releases and the reader pauses.
        act(() => {
          fireEvent.wheel(scrollElement, { deltaY: -120 });
          metrics.setScrollTop(20);
          fireEvent.scroll(scrollElement);
        });

        // Let the scroll-away intent window lapse.
        now += 1_000;
        // Content grows without a scroll event, so the next scroll event sees
        // growth and cannot take the layout-stable return path.
        metrics.setScrollHeight(300);

        act(() => {
          if (wheelDown) fireEvent.wheel(scrollElement, { deltaY: 120 });
          metrics.setScrollTop(300);
          fireEvent.scroll(scrollElement);
        });
        // Restore the real clock so the streamed append can render.
        performanceNow.mockRestore();

        act(() => {
          appendAssistantText(thread.id, " — Open logs");
        });
        await screen.findByText(/Open logs/);

        act(() => {
          metrics.setScrollHeight(400);
          MockResizeObserver.notify(contentElement);
        });

        await waitFor(() => expect(metrics.getScrollTop()).toBe(wheelDown ? 400 : 300));
        await act(async () => {
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        });
        expect(metrics.getScrollTop()).toBe(wheelDown ? 400 : 300);
      } finally {
        performanceNow.mockRestore();
      }
    },
  );

  it("does not release sticky mode for layout-driven upward scroll during tail collapse", async () => {
    const thread = makeThread();
    seedAssistantMessage(thread.id, "Inspect output");

    const { container } = renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    const scrollElement = getScrollElement(container);
    const contentElement = getContentElement(scrollElement);
    const metrics = installScrollMetrics(scrollElement, {
      scrollHeight: 320,
      clientHeight: 100,
      scrollTop: 0,
    });

    act(() => {
      metrics.setScrollTop(320);
      fireEvent.scroll(scrollElement);
    });

    // Collapsing/removing tail content can make the browser lower scrollTop
    // before the ResizeObserver correction runs. That is not user intent and
    // must not turn off bottom stickiness.
    act(() => {
      metrics.setScrollHeight(220);
      metrics.setScrollTop(80);
      fireEvent.scroll(scrollElement);
    });

    act(() => {
      metrics.setScrollHeight(300);
      MockResizeObserver.notify(contentElement);
    });

    await waitFor(() => expect(metrics.getScrollTop()).toBe(300));
  });

  it("keeps sticky after a tool-collapse click whose height compensation moves scrollTop up", async () => {
    // Regression: pointerdown on the disclosure used to arm user-scroll intent.
    // Sticky row-height compensation then decreased scrollTop, and the scroll
    // handler treated that as a user scroll-away — leaving the chat stranded
    // above the bottom after collapsing a tool while pinned.
    const thread = makeThread();
    seedAssistantMessage(thread.id, "Inspect output");

    const { container } = renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    const scrollElement = getScrollElement(container);
    const contentElement = getContentElement(scrollElement);
    const metrics = installScrollMetrics(scrollElement, {
      scrollHeight: 320,
      clientHeight: 100,
      scrollTop: 0,
    });

    act(() => {
      metrics.setScrollTop(320);
      fireEvent.scroll(scrollElement);
    });

    const toolButton = document.createElement("button");
    toolButton.type = "button";
    contentElement.append(toolButton);

    act(() => {
      fireEvent.pointerDown(toolButton);
      metrics.setScrollHeight(220);
      metrics.setScrollTop(80);
      fireEvent.scroll(scrollElement);
    });

    act(() => {
      MockResizeObserver.notify(contentElement);
    });

    await waitFor(() => expect(metrics.getScrollTop()).toBe(220));
    toolButton.remove();
  });

  it("keeps sticky after a tool-expand click whose content growth leaves scrollTop above the bottom", async () => {
    // Same pointer-intent bug as collapse: expanding a tool grows scrollHeight
    // while the click armed user-scroll intent. Without the control-click
    // guard, sticky is released and the chat stays mid-transcript.
    const thread = makeThread();
    seedAssistantMessage(thread.id, "Inspect output");

    const { container } = renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    const scrollElement = getScrollElement(container);
    const contentElement = getContentElement(scrollElement);
    const metrics = installScrollMetrics(scrollElement, {
      scrollHeight: 220,
      clientHeight: 100,
      scrollTop: 0,
    });

    act(() => {
      metrics.setScrollTop(220);
      fireEvent.scroll(scrollElement);
    });

    const toolButton = document.createElement("button");
    toolButton.type = "button";
    contentElement.append(toolButton);

    act(() => {
      fireEvent.pointerDown(toolButton);
      // LegendList's visible-content anchoring can move scrollTop upward while
      // the disclosure commit starts, before the larger row height becomes
      // observable. This is layout-driven, not a user scroll-away.
      metrics.setScrollTop(180);
      fireEvent.scroll(scrollElement);
    });

    act(() => {
      metrics.setScrollHeight(420);
      MockResizeObserver.notify(contentElement);
    });

    await waitFor(() => expect(metrics.getScrollTop()).toBe(420));
    toolButton.remove();
  });

  it("re-pins after todo dock layout changes when the thread was already at the bottom", async () => {
    const thread = makeThread();
    seedAssistantMessage(thread.id, "Inspect output");

    const { container, rerender } = renderChatPane(thread, { layoutChangeToken: "collapsed" });
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    const scrollElement = getScrollElement(container);
    const metrics = installScrollMetrics(scrollElement, {
      scrollHeight: 200,
      clientHeight: 100,
      scrollTop: 0,
    });

    act(() => {
      metrics.setScrollTop(200);
      fireEvent.scroll(scrollElement);
    });

    act(() => {
      metrics.setScrollTop(80);
      rerender(
        <AppProvider>
          <ChatPane {...chatPaneProps(thread)} layoutChangeToken="expanded" />
        </AppProvider>,
      );
    });

    expect(metrics.getScrollTop()).toBe(200);
  });

  it("keeps the user's place after todo dock layout changes when they already scrolled up", async () => {
    const thread = makeThread();
    seedAssistantMessage(thread.id, "Inspect output");

    const { container, rerender } = renderChatPane(thread, { layoutChangeToken: "collapsed" });
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    const scrollElement = getScrollElement(container);
    const metrics = installScrollMetrics(scrollElement, {
      scrollHeight: 200,
      clientHeight: 100,
      scrollTop: 0,
    });

    act(() => {
      metrics.setScrollTop(200);
      fireEvent.scroll(scrollElement);
    });

    act(() => {
      fireEvent.wheel(scrollElement, { deltaY: -120 });
      metrics.setScrollTop(80);
      fireEvent.scroll(scrollElement);
    });

    act(() => {
      rerender(
        <AppProvider>
          <ChatPane {...chatPaneProps(thread)} layoutChangeToken="expanded" />
        </AppProvider>,
      );
    });

    expect(metrics.getScrollTop()).toBe(80);
  });

  it("re-pins when the scroll viewport shrinks while already at the bottom", async () => {
    const thread = makeThread();
    seedAssistantMessage(thread.id, "Inspect output");

    const { container } = renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    const scrollElement = getScrollElement(container);
    const metrics = installScrollMetrics(scrollElement, {
      scrollHeight: 300,
      clientHeight: 100,
      scrollTop: 0,
    });

    act(() => {
      metrics.setScrollTop(200);
      fireEvent.scroll(scrollElement);
    });

    act(() => {
      metrics.setClientHeight(60);
      MockResizeObserver.notify(scrollElement);
    });

    await waitFor(() => expect(metrics.getScrollTop()).toBe(300));
  });

  it("keeps the user's place when the scroll viewport shrinks after they scrolled up", async () => {
    const thread = makeThread();
    seedAssistantMessage(thread.id, "Inspect output");

    const { container } = renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    const scrollElement = getScrollElement(container);
    const metrics = installScrollMetrics(scrollElement, {
      scrollHeight: 300,
      clientHeight: 100,
      scrollTop: 0,
    });

    act(() => {
      metrics.setScrollTop(200);
      fireEvent.scroll(scrollElement);
    });

    act(() => {
      fireEvent.wheel(scrollElement, { deltaY: -120 });
      metrics.setScrollTop(120);
      fireEvent.scroll(scrollElement);
    });

    act(() => {
      metrics.setClientHeight(60);
      MockResizeObserver.notify(scrollElement);
    });

    expect(metrics.getScrollTop()).toBe(120);
  });

  it("keeps running command accordions closed until clicked", async () => {
    const thread = makeThread();
    seedCommandItem(thread.id, "cmd-1", "npm run test", "command output");

    renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    const trigger = screen.getByText("Check · npm run test").closest("button");
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText(/command output/)).not.toBeInTheDocument();

    fireEvent.click(trigger!);

    expect(trigger).toHaveAttribute("aria-expanded", "true");
    await screen.findByText(/command output/);
  });

  it("shows the requested command in expanded command accordions", async () => {
    const thread = makeThread();
    const command = String.raw`cd C:\Users\sdsle\work\poracode && "C:\Program Files\WindowsApps\Microsoft.PowerShell_7.6.1.0_x64__8wekyb3d8bbwe\pwsh.exe" -Command 'git status --short'`;
    seedCommandItem(thread.id, "cmd-1", command, "status output");

    renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    fireEvent.click(screen.getByText("Git · git status --short").closest("button")!);

    expect(document.body).toHaveTextContent("$ git status --short");
    expect(document.body).not.toHaveTextContent("WindowsApps");
  });

  it("shows provider-reported subagent model and tokens without falling back to the parent model", async () => {
    const thread = { ...makeThread(), config: { model: "gpt-parent-main" } };
    seedSubAgentTool(thread.id, {
      itemId: "task-1",
      model: "opus",
      tokens: 336_000,
      lastToolName: "Bash",
      stepCount: 21,
    });

    renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    expect(await screen.findByText("Opus")).toBeInTheDocument();
    expect(screen.getByText("336K tok")).toBeInTheDocument();
    expect(screen.getByText("Bash")).toBeInTheDocument();
    expect(screen.getByText("21 steps")).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent("gpt-parent-main");
  });

  it("animates running agent titles without duplicating their description in progress", async () => {
    const thread = makeThread();
    useAppStore.getState().applyRuntimeEvent(thread.id, {
      type: "item.started",
      threadId: thread.id,
      itemId: "subagent-running",
      itemType: "tool_call",
      payload: {
        name: "spawnAgent",
        status: "running",
        isSubAgent: true,
        args: { description: "protocol specialist" },
        progress: {
          model: "gpt-5.6-sol",
          effort: "ultra",
          description: "protocol specialist",
          stepCount: 5,
        },
      },
    });

    const view = renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    expect(
      view.container.querySelectorAll('[data-poracode-shimmer-text="Agent · protocol specialist"]'),
    ).toHaveLength(1);
    expect(view.container.textContent).not.toContain("specialist·5 steps");
    expect(view.container.querySelector(".poracode-pixel-loader")).toBeNull();
    expect(view.container.querySelector(".lucide-chevron-right")).toHaveClass(
      "[@media(hover:hover)]:opacity-0",
      "[@media(hover:hover)]:group-hover:opacity-100",
    );
  });

  it("shows a completed Codex child response through the shared subagent result disclosure", async () => {
    const thread = makeThread();
    useAppStore.getState().applyRuntimeEvent(thread.id, {
      type: "item.started",
      threadId: thread.id,
      itemId: "subagent-result",
      itemType: "tool_call",
      payload: {
        name: "spawnAgent",
        status: "running",
        isSubAgent: true,
        args: { description: "protocol specialist" },
        progress: { model: "gpt-5.6-sol", effort: "ultra" },
      },
    });
    useAppStore.getState().applyRuntimeEvent(thread.id, {
      type: "item.completed",
      threadId: thread.id,
      itemId: "subagent-result",
      payload: { status: "success", result: "## Protocol result\n\n- routed" },
    });

    renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    const resultToggle = await screen.findByRole("button", { name: "Subagent Result" });
    expect(document.body).toHaveTextContent("Agent · protocol specialist·GPT 5.6 Sol");
    expect(resultToggle).toHaveClass("group");
    expect(resultToggle.querySelector(".lucide-chevron-down")).toHaveClass(
      "[@media(hover:hover)]:opacity-0",
      "[@media(hover:hover)]:group-hover:opacity-100",
      "[@media(hover:hover)]:group-focus-visible:opacity-100",
    );
    fireEvent.click(resultToggle);
    expect(await screen.findByRole("heading", { name: "Protocol result" })).toBeInTheDocument();
  });

  it("labels a Crossagents child separately from native subagents", async () => {
    const thread = makeThread();
    useAppStore.getState().applyRuntimeEvent(thread.id, {
      type: "item.started",
      threadId: thread.id,
      itemId: "crossagent-result",
      itemType: "tool_call",
      payload: {
        name: "protocol specialist",
        status: "running",
        isCrossagent: true,
      },
    });
    useAppStore.getState().applyRuntimeEvent(thread.id, {
      type: "item.completed",
      threadId: thread.id,
      itemId: "crossagent-result",
      payload: {
        name: "protocol specialist",
        status: "success",
        isCrossagent: true,
        result: "Cross-provider result",
      },
    });

    renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    expect(await screen.findByRole("button", { name: "Crossagent Result" })).toBeInTheDocument();
    expect(document.body).toHaveTextContent("Crossagent · protocol specialist");
    expect(screen.queryByRole("button", { name: "Subagent Result" })).not.toBeInTheDocument();
  });

  it("shows an intentionally cancelled Crossagent without an error indicator", async () => {
    const thread = makeThread();
    useAppStore.getState().applyRuntimeEvent(thread.id, {
      type: "item.started",
      threadId: thread.id,
      itemId: "crossagent-cancelled",
      itemType: "tool_call",
      payload: {
        name: "cancel probe",
        status: "running",
        isCrossagent: true,
        crossagentStatus: "running",
      },
    });
    useAppStore.getState().applyRuntimeEvent(thread.id, {
      type: "item.completed",
      threadId: thread.id,
      itemId: "crossagent-cancelled",
      payload: {
        name: "cancel probe",
        status: "error",
        isCrossagent: true,
        crossagentStatus: "cancelled",
      },
    });

    renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    const row = await screen.findByRole("button", {
      name: "Open Crossagent: Crossagent: cancel probe",
    });
    expect(row).toHaveTextContent("cancelled");
    expect(row).toHaveAccessibleDescription("cancelled");
    expect(screen.queryByLabelText("error")).not.toBeInTheDocument();
  });

  it.each([
    { subAgentStatus: "cancelled" as const, status: "error" as const, label: "cancelled" },
    { subAgentStatus: "paused" as const, status: "success" as const, label: "Paused" },
  ])("shows a $subAgentStatus native subagent without an error indicator", async (terminal) => {
    const thread = makeThread();
    useAppStore.getState().applyRuntimeEvent(thread.id, {
      type: "item.started",
      threadId: thread.id,
      itemId: `subagent-${terminal.subAgentStatus}`,
      itemType: "tool_call",
      payload: {
        name: "Agent",
        status: "running",
        isSubAgent: true,
        subAgentStatus: "running",
      },
    });
    useAppStore.getState().applyRuntimeEvent(thread.id, {
      type: "item.completed",
      threadId: thread.id,
      itemId: `subagent-${terminal.subAgentStatus}`,
      payload: {
        name: "Agent",
        status: terminal.status,
        isSubAgent: true,
        subAgentStatus: terminal.subAgentStatus,
      },
    });

    renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    const row = await screen.findByRole("button", { name: /Open subagent:/ });
    expect(row).toHaveTextContent(terminal.label);
    expect(screen.queryByLabelText("error")).not.toBeInTheDocument();
  });

  it("separates the collapsed Agent label from its step count", async () => {
    const thread = makeThread();
    useAppStore.getState().applyRuntimeEvent(thread.id, {
      type: "item.started",
      threadId: thread.id,
      itemId: "subagent-steps",
      itemType: "tool_call",
      payload: {
        name: "mario-game-builder — Codex · 5.6 Terra",
        status: "running",
        isSubAgent: true,
        progress: { stepCount: 5 },
      },
    });

    renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    expect((await screen.findByText("5 steps")).parentElement).toHaveTextContent("·5 steps");
  });

  it("collapses long user messages behind a show more button", async () => {
    const thread = makeThread();
    seedUserMessage(
      thread.id,
      [
        "Validate optimisations and plan fixes",
        "Issue one with enough context to fill the first visible line.",
        "Issue two with enough context to fill the second visible line.",
        "Issue three with enough context to fill the third visible line.",
        "Issue four should be hidden until the message is expanded.",
      ].join("\n"),
    );

    const { container } = renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    const content = getUserMessageContent(container);
    installElementHeightMetrics(content, { scrollHeight: 120, clientHeight: 88 });
    act(() => {
      MockResizeObserver.notify(content);
    });

    const button = await screen.findByRole("button", { name: "Show more" });
    expect(button).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(button);

    expect(screen.getByRole("button", { name: "Show less" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
  });

  it("resets a long user message scroll position before collapsing it", async () => {
    const thread = makeThread();
    seedUserMessage(
      thread.id,
      [
        "Validate optimisations and plan fixes",
        "Issue one with enough context to fill the first visible line.",
        "Issue two with enough context to fill the second visible line.",
        "Issue three with enough context to fill the third visible line.",
        "Issue four should be hidden until the message is expanded.",
      ].join("\n"),
    );

    const { container } = renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    const content = getUserMessageContent(container);
    const metrics = installScrollMetrics(content, {
      scrollHeight: 240,
      clientHeight: 88,
      scrollTop: 0,
    });
    act(() => {
      MockResizeObserver.notify(content);
    });

    fireEvent.click(await screen.findByRole("button", { name: "Show more" }));
    metrics.setScrollTop(152);
    fireEvent.click(screen.getByRole("button", { name: "Show less" }));

    expect(metrics.getScrollTop()).toBe(0);
    expect(screen.getByRole("button", { name: "Show more" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  });

  it("does not collapse a long raw prompt when it only renders as two rows", async () => {
    const thread = makeThread();
    seedUserMessage(
      thread.id,
      "yesh we do not need recreate them, because we just changing 1 value, that can affect also another value, but we should keep object same, just change some values in it",
    );

    const { container } = renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    const content = getUserMessageContent(container);
    installElementHeightMetrics(content, { scrollHeight: 44, clientHeight: 44 });
    act(() => {
      MockResizeObserver.notify(content);
    });

    expect(screen.queryByRole("button", { name: "Show more" })).not.toBeInTheDocument();
  });

  it("renders file mentions in user messages as inline chips", async () => {
    const thread = makeThread();
    seedUserMessageContent(thread.id, [
      { kind: "text", text: "/goal sadasdas " },
      {
        kind: "file",
        path: "src/supervisor/agents/acp/session.ts",
        name: "session.ts",
        source: "mention",
      },
    ]);

    renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    expect(screen.getByText("goal")).toBeInTheDocument();
    expect(screen.getByText("sadasdas")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /session\.ts/u })).toBeInTheDocument();
    expect(
      screen.queryByText(/src\/supervisor\/agents\/acp\/session\.ts/u),
    ).not.toBeInTheDocument();
  });

  it("renders legacy image file attachments as image previews", async () => {
    const thread = makeThread();
    seedUserMessageContent(thread.id, [
      {
        kind: "file",
        path: "C:\\tmp\\screenshot.png",
        name: "screenshot.png",
        source: "attachment",
      },
    ]);

    const { container } = renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    expect(screen.getByAltText("screenshot.png")).toBeInTheDocument();
    expect(
      container.querySelector('[data-poracode-attachment-image-preview="true"]'),
    ).toBeInTheDocument();
    expect(container.querySelector(".poracode-attachment-chip__icon")).not.toBeInTheDocument();
  });

  it("renders selected skills in user messages as skill badges", async () => {
    const thread = makeThread();
    seedUserMessageContent(thread.id, [
      { kind: "skill", name: "simplify", invocation: "$simplify" },
    ]);

    const { container } = renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    const badge = container.querySelector('[data-skill-name="simplify"]');
    expect(badge).toHaveTextContent("simplify");
    expect(badge?.querySelector("svg")).toBeInTheDocument();
    expect(badge).not.toHaveClass("poracode-slash-chip--user-message");
    expect(screen.queryByText("$simplify")).not.toBeInTheDocument();
  });

  it("renders slash-invoked skills as skill badges instead of command chips", async () => {
    const thread = makeThread();
    seedUserMessageContent(thread.id, [
      { kind: "skill", name: "code-review", invocation: "/code-review" },
      { kind: "text", text: " check the diff" },
    ]);

    const { container } = renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    const badge = container.querySelector('[data-skill-name="code-review"]');
    expect(badge).toHaveTextContent("code-review");
    expect(badge).toHaveAttribute("aria-label", "Skill: code-review");
    expect(badge?.querySelector("svg")).toBeInTheDocument();
    expect(badge?.querySelector(".poracode-slash-chip__slash")?.textContent).not.toBe("/");
    expect(screen.getByText(/check the diff/)).toBeInTheDocument();
  });

  it("renders plugin-backed skills as plugin badges", async () => {
    const thread = makeThread();
    seedUserMessageContent(thread.id, [
      {
        kind: "skill",
        name: "computer-use",
        invocation: "$computer-use",
        pluginId: "computer-use",
        pluginName: "Computer Use",
      },
      { kind: "text", text: " inspect the desktop" },
    ]);

    const { container } = renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    const badge = container.querySelector('[data-plugin-id="computer-use"]');
    expect(badge).toHaveTextContent("Computer Use");
    expect(badge).toHaveAttribute("aria-label", "Computer Use");
  });

  it("renders a skill picked from a plugin as a skill badge, not the plugin", async () => {
    const thread = makeThread();
    seedUserMessageContent(thread.id, [
      { kind: "skill", name: "finalize", invocation: "/finalize", pluginId: "app-controls" },
    ]);

    const { container } = renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    const badge = container.querySelector('[data-skill-name="finalize"]');
    expect(badge).toHaveTextContent("finalize");
    expect(badge).toHaveAttribute("aria-label", "Skill: finalize");
    expect(badge).not.toHaveAttribute("data-plugin-id");
    expect(badge?.querySelector("svg.lucide-sparkles")).toBeInTheDocument();
  });

  it("keeps a leading slash command when a later skill chip is present", async () => {
    const thread = makeThread();
    seedUserMessageContent(thread.id, [
      { kind: "text", text: "/goal plan this " },
      { kind: "skill", name: "code-review", invocation: "/code-review" },
    ]);

    const { container } = renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    expect(screen.getByText("goal").parentElement).toHaveClass("poracode-slash-chip");
    expect(
      screen.getByText("goal").previousElementSibling?.querySelector(".lucide-target"),
    ).toHaveAttribute("aria-hidden", "true");
    const skill = container.querySelector('[data-skill-name="code-review"]');
    expect(skill).toHaveTextContent("code-review");
    expect(skill?.querySelector("svg")).toBeInTheDocument();
  });

  it("renders MCP mentions in user messages as badges", async () => {
    const thread = makeThread();
    seedUserMessageContent(thread.id, [{ kind: "mcp", name: "Browser" }]);

    const { container } = renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    const badge = container.querySelector('[data-mcp-name="Browser"]');
    expect(badge).toHaveTextContent("Browser");
    expect(badge?.querySelector("svg")).toBeInTheDocument();
    // The raw `@Browser` directive text is replaced by the badge.
    expect(screen.queryByText("@Browser")).not.toBeInTheDocument();
  });

  it("renders thread mentions in user messages as clean badges", async () => {
    const thread = makeThread();
    seedUserMessageContent(thread.id, [
      { kind: "thread", threadId: "source-thread", title: "Source discussion" },
    ]);

    const { container } = renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    const badge = container.querySelector('[data-thread-mention-title="Source discussion"]');
    expect(badge).toHaveTextContent("Source discussion");
    expect(badge).toHaveAttribute("data-thread-mention-id", "source-thread");
    expect(badge).toHaveAttribute("type", "button");
    expect(badge).toHaveAttribute("aria-label", "Open Source discussion");
    expect(badge).toHaveClass("poracode-thread-mention-chip");
    expect(badge?.querySelector("svg")).toBeInTheDocument();
    expect(screen.queryByText("@Source discussion")).not.toBeInTheDocument();
  });

  it("opens an existing thread mention when its chip is clicked", async () => {
    const thread = makeThread();
    const sourceThread = { ...makeThread(), id: "source-thread", title: "Source discussion" };
    const onOpenThread = vi.fn<(threadId: string) => void>();
    useAppStore.setState({ projects: [project], threads: [thread, sourceThread] });
    seedUserMessageContent(thread.id, [
      { kind: "thread", threadId: sourceThread.id, title: sourceThread.title },
    ]);

    renderChatPane(thread, { onOpenThread });

    fireEvent.click(await screen.findByRole("button", { name: "Open Source discussion" }));

    expect(onOpenThread).toHaveBeenCalledWith(sourceThread.id);
  });

  it("routes a Home-scope thread mention chip through onOpenThread", async () => {
    const thread = { ...makeThread(), projectId: HOME_PROJECT_ID };
    const sourceThread = { ...makeThread(), id: "source-thread", title: "Source discussion" };
    const onOpenThread = vi.fn<(threadId: string) => void>();
    useAppStore.setState({ projects: [project], threads: [thread, sourceThread] });
    seedUserMessageContent(thread.id, [
      { kind: "thread", threadId: sourceThread.id, title: sourceThread.title },
    ]);

    const { rerender } = renderChatPane(thread, { onOpenThread });

    fireEvent.click(await screen.findByRole("button", { name: "Open Source discussion" }));
    expect(onOpenThread).toHaveBeenCalledWith(sourceThread.id);

    // The handler is routed through a ref: a fresh caller arrow must be the
    // one invoked next, without the paneActions memo re-running.
    const nextOnOpenThread = vi.fn<(threadId: string) => void>();
    rerender(
      <AppProvider>
        <ChatPane {...chatPaneProps(thread)} onOpenThread={nextOnOpenThread} />
      </AppProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Open Source discussion" }));
    expect(onOpenThread).toHaveBeenCalledTimes(1);
    expect(nextOnOpenThread).toHaveBeenCalledWith(sourceThread.id);
  });

  it("shows a toast when a thread mention no longer exists", async () => {
    const thread = makeThread();
    useAppStore.setState({ projects: [project], threads: [thread] });
    seedUserMessageContent(thread.id, [
      { kind: "thread", threadId: "missing-thread", title: "Missing discussion" },
    ]);

    renderChatPane(thread);

    fireEvent.click(await screen.findByRole("button", { name: "Open Missing discussion" }));

    expect(toastDangerSpy).toHaveBeenCalledWith("Thread not found");
  });

  it("copies user message text from the inline action", async () => {
    const thread = makeThread();
    seedUserMessage(thread.id, "Copy this prompt");
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    fireEvent.click(screen.getByRole("button", { name: "Copy message" }));

    expect(writeText).toHaveBeenCalledWith("Copy this prompt");
    await screen.findByRole("button", { name: "Copied" });
  });

  it("reports user message copy failures", async () => {
    const thread = makeThread();
    seedUserMessage(thread.id, "Copy this prompt");
    const writeText = vi
      .fn<(text: string) => Promise<void>>()
      .mockRejectedValue(new Error("copy failed"));
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    fireEvent.click(screen.getByRole("button", { name: "Copy message" }));

    await waitFor(() => {
      expect(toastDangerSpy).toHaveBeenCalledWith("copy failed");
    });
  });

  it("hides the assistant copy action until the active turn settles", async () => {
    const thread = makeThread();
    seedAssistantMessage(thread.id, "Still working");
    completeAssistantMessage(thread.id);

    const { container } = renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    expect(screen.getByText("Still working")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Copy message" })).not.toBeInTheDocument();
    expect(container.querySelector(".poracode-message-action-strip")).not.toBeNull();
  });

  it("shows the assistant copy action after the turn settles", async () => {
    const thread = { ...makeThread(), status: "idle" as const };
    seedAssistantMessage(thread.id, "Final answer");
    completeAssistantMessage(thread.id);

    renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    expect(screen.getByRole("button", { name: "Copy message" })).toBeInTheDocument();
  });

  it("renders links in slash command user messages as links", async () => {
    const thread = makeThread();
    const url = "https://tanstack.com/blog/tanstack-virtual-chat";
    seedUserMessage(thread.id, `/goal implement new chat\n${url}`);

    renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    expect(screen.getByText("goal").parentElement).toHaveClass("poracode-slash-chip");
    expect(screen.getByRole("link", { name: "Tanstack virtual chat" })).toHaveAttribute(
      "href",
      url,
    );
  });

  it("renders ACP skill commands with their short display name", async () => {
    const thread = makeThread();
    seedUserMessage(thread.id, "/skill:simplify review these changes");

    renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    const badge = screen.getByText("simplify").parentElement;
    expect(badge).toHaveClass("poracode-slash-chip");
    expect(badge).toHaveAttribute("data-skill-name", "simplify");
    expect(badge).toHaveAttribute("aria-label", "Skill: simplify");
    expect(badge?.querySelector("svg")).toBeInTheDocument();
    expect(screen.queryByText("skill:simplify")).not.toBeInTheDocument();
  });

  it("renders mixed-case ACP skill commands with the skill icon", async () => {
    const thread = makeThread();
    seedUserMessage(thread.id, "/Skill:simplify review these changes");

    renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    const badge = screen.getByText("simplify").parentElement;
    expect(badge).toHaveAttribute("data-skill-name", "simplify");
    expect(badge?.querySelector("svg")).toBeInTheDocument();
    expect(screen.queryByText("Skill:simplify")).not.toBeInTheDocument();
  });

  it("reports failed user message link opens", async () => {
    const thread = makeThread();
    const url = "https://tanstack.com/blog/tanstack-virtual-chat";
    seedUserMessage(thread.id, url);
    const openExternal = vi
      .fn<(href: string) => Promise<void>>()
      .mockRejectedValue(new Error("open failed"));
    Object.defineProperty(window, "poracode", {
      configurable: true,
      value: {
        openExternal,
        setWindowChrome: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
      },
    });

    renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    fireEvent.click(screen.getByRole("link", { name: "Tanstack virtual chat" }));

    await waitFor(() => {
      expect(toastDangerSpy).toHaveBeenCalledWith("open failed");
    });
    expect(openExternal).toHaveBeenCalledWith(url);
  });

  it("updates user message collapse state when resize changes visual overflow", async () => {
    const thread = makeThread();
    seedUserMessage(thread.id, "Resize can wrap this prompt into more visual rows.");

    const { container } = renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    const content = getUserMessageContent(container);
    const metrics = installElementHeightMetrics(content, { scrollHeight: 44, clientHeight: 44 });
    act(() => {
      MockResizeObserver.notify(content);
    });

    expect(screen.queryByRole("button", { name: "Show more" })).not.toBeInTheDocument();

    act(() => {
      metrics.setScrollHeight(120);
      MockResizeObserver.notify(content);
    });

    expect(await screen.findByRole("button", { name: "Show more" })).toBeInTheDocument();
  });

  it("keeps ACP command accordions closed while live output streams in", async () => {
    const thread = makeThread();
    startCommandItem(thread.id, "cmd-1", "npm run test");

    renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    const trigger = screen.getByText("Check · npm run test").closest("button");
    expect(trigger).toHaveAttribute("aria-expanded", "false");

    act(() => {
      useAppStore.getState().applyRuntimeEvent(thread.id, {
        type: "content.delta",
        threadId: thread.id,
        itemId: "cmd-1",
        stream: "command_output",
        delta: "streamed output",
      });
    });

    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText(/streamed output/)).not.toBeInTheDocument();
  });

  it("expands the live tool-call group at the timeline tail and collapses it on click", async () => {
    const thread = makeThread();
    seedCommandItem(thread.id, "cmd-1", "echo one", "one");
    seedCommandItem(thread.id, "cmd-2", "echo two", "two");

    renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    const trigger = screen.getByText(byTextContent("2 commands")).closest("button");
    expect(trigger).toHaveAttribute("aria-expanded", "true");

    fireEvent.click(trigger!);

    expect(trigger).toHaveAttribute("aria-expanded", "false");
  });

  it("keeps following virtual rows aligned through repeated tool-group toggles", async () => {
    const thread = makeThread();
    seedCommandItem(thread.id, "cmd-1", "echo one", "one");
    seedCommandItem(thread.id, "cmd-2", "echo two", "two");
    seedAssistantMessage(thread.id, "Following answer", "assistant-after-group");
    seedUserMessage(thread.id, "Following prompt", "user-after-group");

    const { container } = renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    const trigger = screen.getByText(byTextContent("2 commands")).closest("button");
    const groupRow = trigger?.closest<HTMLElement>("[data-chat-virtual-row='true']");
    const assistantRow = container.querySelector<HTMLElement>(
      "[data-chat-virtual-row='true'][data-item-id='assistant-after-group']",
    );
    const userRow = container.querySelector<HTMLElement>(
      "[data-chat-virtual-row='true'][data-item-id='user-after-group']",
    );
    if (!trigger || !groupRow || !assistantRow || !userRow) {
      throw new Error("missing virtualized tool-group fixture");
    }
    Object.defineProperties(groupRow, {
      offsetHeight: {
        configurable: true,
        get: () => (trigger.getAttribute("aria-expanded") === "true" ? 220 : 100),
      },
      offsetWidth: { configurable: true, value: 500 },
    });

    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(virtualRowTop(assistantRow)).toBe(100);
    expect(virtualRowTop(userRow)).toBe(200);

    for (let toggle = 0; toggle < 6; toggle += 1) {
      fireEvent.click(trigger);
      act(() => MockResizeObserver.notify(groupRow));

      const expanded = toggle % 2 === 0;
      const groupHeight = expanded ? 220 : 100;
      expect(trigger).toHaveAttribute("aria-expanded", String(expanded));
      expect(virtualRowTop(assistantRow)).toBe(groupHeight);
      expect(virtualRowTop(userRow)).toBe(groupHeight + 100);
    }
  });

  it("collapses the tool-call group automatically once a non-group item arrives after it", async () => {
    const thread = makeThread();
    seedCommandItem(thread.id, "cmd-1", "echo one", "one");
    seedCommandItem(thread.id, "cmd-2", "echo two", "two");

    renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    const trigger = screen.getByText(byTextContent("2 commands")).closest("button");
    expect(trigger).toHaveAttribute("aria-expanded", "true");

    act(() => {
      useAppStore.getState().applyRuntimeEvent(thread.id, {
        type: "item.started",
        threadId: thread.id,
        itemId: "asst-1",
        itemType: "assistant_message",
      });
      useAppStore.getState().applyRuntimeEvent(thread.id, {
        type: "content.delta",
        threadId: thread.id,
        itemId: "asst-1",
        stream: "assistant_text",
        delta: "follow up",
      });
    });

    expect(trigger).toHaveAttribute("aria-expanded", "false");
  });

  it("uses the persisted live turn start when reopening a working thread", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-01T12:01:10.000Z"));

    renderChatPane({
      ...makeThread(),
      activeTurnStartedAt: "2026-05-01T12:00:00.000Z",
    });

    expect(screen.getByText("Working for 1m 10s")).toBeInTheDocument();
  });

  it("pauses the live turn timer while a runtime request is open", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-01T12:01:10.000Z"));

    useAppStore.getState().applyRuntimeEvent("thread-gui", {
      type: "request.opened",
      threadId: "thread-gui",
      requestId: "approval-1",
      requestType: "command_execution_approval",
      payload: { summary: "Permission required" },
    });

    renderChatPane({
      ...makeThread(),
      activeTurnStartedAt: "2026-05-01T12:00:00.000Z",
    });

    const label = screen.getByText("Working for 1m 10s");
    expect(label).toHaveClass("text-muted");

    act(() => {
      vi.advanceTimersByTime(10_000);
    });

    expect(screen.getByText("Working for 1m 10s")).toBeInTheDocument();
  });

  it("shows the last worked duration for a reopened completed thread", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-01T12:02:00.000Z"));

    renderChatPane({
      ...makeThread(),
      status: "idle",
      activeTurnStartedAt: undefined,
      lastTurnStartedAt: "2026-05-01T12:00:00.000Z",
      lastTurnEndedAt: "2026-05-01T12:01:15.000Z",
    });

    expect(screen.getByText("Worked for 1m 15s")).toBeInTheDocument();
  });

  it("keeps the working timer live while a native Agent call is still running", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-01T12:02:00.000Z"));
    const thread = {
      ...makeThread(),
      status: "idle" as const,
      activeTurnStartedAt: undefined,
      lastTurnStartedAt: "2026-05-01T12:00:00.000Z",
      lastTurnEndedAt: "2026-05-01T12:01:15.000Z",
    };
    useAppStore.getState().applyRuntimeEvent(thread.id, {
      type: "item.started",
      threadId: thread.id,
      itemId: "agent-1",
      itemType: "tool_call",
      payload: {
        name: "Agent",
        status: "running",
        args: { subagent_type: "Explore" },
      },
    });

    renderChatPane(thread);

    expect(screen.getByText("Working for 2m 00s")).toBeInTheDocument();
    expect(screen.queryByText("Worked for 1m 15s")).not.toBeInTheDocument();
  });

  it("suppresses the anchored completed turn while background work keeps the timer live", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-01T12:02:00.000Z"));
    const thread = {
      ...makeThread(),
      status: "idle" as const,
      activeTurnStartedAt: undefined,
      lastTurnStartedAt: "2026-05-01T12:00:00.000Z",
      lastTurnEndedAt: "2026-05-01T12:01:15.000Z",
    };
    seedAssistantMessage(thread.id, "Inspect output");
    useAppStore.getState().hydrateThreadCompletedTurns(thread.id, [
      {
        startedAt: new Date("2026-05-01T12:00:00.000Z").getTime(),
        endedAt: new Date("2026-05-01T12:01:15.000Z").getTime(),
        anchorItemId: ASSISTANT_ITEM_ID,
      },
    ]);
    useAppStore.getState().applyRuntimeEvent(thread.id, {
      type: "item.started",
      threadId: thread.id,
      itemId: "agent-1",
      itemType: "tool_call",
      payload: {
        name: "Agent",
        status: "running",
        args: { subagent_type: "Explore" },
      },
    });

    renderChatPane(thread);

    expect(screen.getByText("Working for 2m 00s")).toBeInTheDocument();
    expect(screen.queryByText("Worked for 1m 15s")).not.toBeInTheDocument();
  });

  it("renders anchored completed turn duration inside a chat surface", () => {
    const thread = makeThread();
    seedAssistantMessage(thread.id, "Inspect output");
    useAppStore.getState().hydrateThreadCompletedTurns(thread.id, [
      {
        startedAt: new Date("2026-05-01T12:00:00.000Z").getTime(),
        endedAt: new Date("2026-05-01T12:01:15.000Z").getTime(),
        anchorItemId: ASSISTANT_ITEM_ID,
      },
    ]);

    renderChatPane(thread);

    const label = screen.getByText("Worked for 1m 15s");
    expect(label.closest(".surface")).not.toBeNull();
  });

  it.each(["latest", "historical", "sub-second"])(
    "keeps the %s turn's fork beside copy instead of its elapsed footer",
    (position) => {
      const thread = { ...makeThread(), status: "idle" as const };
      useAppStore.setState({ threads: [thread] });
      seedAssistantMessage(thread.id, "Final answer");
      completeAssistantMessage(thread.id);
      useAppStore.getState().hydrateThreadCompletedTurns(thread.id, [
        {
          startedAt: 1000,
          endedAt: position === "sub-second" ? 1500 : 76000,
          anchorItemId: ASSISTANT_ITEM_ID,
        },
      ]);
      if (position === "historical") seedUserMessage(thread.id, "Follow-up", "user-2");
      useAppStore.setState({ threads: [thread] });

      renderChatPane(thread);

      const copy = within(screen.getByText("Final answer").closest(".surface")!).getByRole(
        "button",
        { name: "Copy message" },
      );
      const fork = screen.getByRole("button", { name: "Fork from here" });
      expect(copy.closest(".poracode-message-action-strip")).toContainElement(fork);
      expect(
        screen.queryByText("Worked for 1m 15s")?.closest(".surface")?.contains(fork) ?? false,
      ).toBe(false);
      fireEvent.click(fork);
      expect(useThreadForkStore.getState()).toMatchObject({
        sourceThreadId: thread.id,
        throughItemId: ASSISTANT_ITEM_ID,
      });
      useThreadForkStore.getState().close();
    },
  );

  it("forks from the persisted anchor when a hidden goal ends an assistant turn", () => {
    const thread = { ...makeThread(), status: "idle" as const };
    useAppStore.setState({ threads: [thread] });
    seedAssistantMessage(thread.id, "Final answer");
    completeAssistantMessage(thread.id);
    useAppStore.getState().applyRuntimeEvent(thread.id, {
      type: "item.started",
      threadId: thread.id,
      itemId: "goal-1",
      itemType: "goal",
      payload: { entries: [{ id: "1", title: "Ship it", status: "completed" }] },
    });
    useAppStore
      .getState()
      .hydrateThreadCompletedTurns(thread.id, [
        { startedAt: 1000, endedAt: 76000, anchorItemId: "goal-1" },
      ]);
    useAppStore.setState({ threads: [thread] });

    const { container } = renderChatPane(thread);

    const fork = screen.getByRole("button", { name: "Fork from here" });
    expect(container.querySelector(".poracode-message-action-strip")).toContainElement(fork);
    fireEvent.click(fork);
    expect(useThreadForkStore.getState().throughItemId).toBe("goal-1");
    useThreadForkStore.getState().close();
  });

  it("keeps the footer fork when the turn ends with a tool instead of an answer", () => {
    const thread = { ...makeThread(), status: "idle" as const };
    useAppStore.setState({ threads: [thread] });
    useAppStore.getState().applyRuntimeEvent(thread.id, {
      type: "item.started",
      threadId: thread.id,
      itemId: "tool-1",
      itemType: "tool_call",
      payload: { name: "Read", status: "completed", args: { file_path: "hello.txt" } },
    });
    useAppStore
      .getState()
      .hydrateThreadCompletedTurns(thread.id, [
        { startedAt: 1000, endedAt: 76000, anchorItemId: "tool-1" },
      ]);
    useAppStore.setState({ threads: [thread] });

    renderChatPane(thread);

    expect(screen.getByRole("button", { name: "Fork from here" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Copy message" })).not.toBeInTheDocument();
  });

  it("keeps the footer fork row while reconnecting so the footer height does not change", () => {
    const thread = { ...makeThread(), status: "idle" as const };
    useAppStore.setState({ threads: [thread] });
    useAppStore.getState().applyRuntimeEvent(thread.id, {
      type: "item.started",
      threadId: thread.id,
      itemId: "tool-1",
      itemType: "tool_call",
      payload: { name: "Read", status: "completed", args: { file_path: "hello.txt" } },
    });
    useAppStore
      .getState()
      .hydrateThreadCompletedTurns(thread.id, [
        { startedAt: 1000, endedAt: 76000, anchorItemId: "tool-1" },
      ]);
    useAppStore.setState({
      threads: [thread],
      connectingThreadIds: { [thread.id]: "connection-1" },
    });

    renderChatPane(thread);

    expect(screen.getByText("Resuming session…")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Fork from here" })).toBeInTheDocument();

    act(() => {
      useAppStore.getState().finishThreadConnecting(thread.id, "connection-1");
    });

    expect(screen.queryByText("Resuming session…")).not.toBeInTheDocument();
    expect(screen.getByText("Worked for 1m 15s")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Fork from here" })).toBeInTheDocument();
  });

  it("renders a completed turn whose stored anchor is an unrendered goal item", () => {
    const thread = {
      ...makeThread(),
      status: "idle" as const,
      activeTurnStartedAt: undefined,
      lastTurnStartedAt: "2026-05-01T12:00:00.000Z",
      lastTurnEndedAt: "2026-05-01T12:01:15.000Z",
    };
    seedAssistantMessage(thread.id, "Inspect output");
    completeAssistantMessage(thread.id);
    useAppStore.getState().applyRuntimeEvent(thread.id, {
      type: "item.started",
      threadId: thread.id,
      itemId: "goal-1",
      itemType: "goal",
      payload: { entries: [{ id: "1", title: "Ship it", status: "completed" }] },
    });
    useAppStore.getState().hydrateThreadCompletedTurns(thread.id, [
      {
        startedAt: new Date("2026-05-01T12:00:00.000Z").getTime(),
        endedAt: new Date("2026-05-01T12:01:15.000Z").getTime(),
        anchorItemId: "goal-1",
      },
    ]);

    renderChatPane(thread);

    expect(screen.getAllByText("Worked for 1m 15s")).toHaveLength(1);
  });

  it("renders one worked-for line when the same turn is stored under two anchors", () => {
    const thread = {
      ...makeThread(),
      status: "idle" as const,
      activeTurnStartedAt: undefined,
      lastTurnStartedAt: "2026-05-01T12:00:00.000Z",
      lastTurnEndedAt: "2026-05-01T12:00:22.000Z",
    };
    seedAssistantMessage(thread.id, "Final answer");
    completeAssistantMessage(thread.id);
    useAppStore.getState().applyRuntimeEvent(thread.id, {
      type: "item.started",
      threadId: thread.id,
      itemId: "goal-1",
      itemType: "goal",
      payload: { entries: [{ id: "1", title: "Ship it", status: "completed" }] },
    });
    const startedAt = new Date("2026-05-01T12:00:00.000Z").getTime();
    const endedAt = new Date("2026-05-01T12:00:22.000Z").getTime();
    useAppStore.getState().hydrateThreadCompletedTurns(thread.id, [
      { startedAt, endedAt, anchorItemId: ASSISTANT_ITEM_ID },
      { startedAt, endedAt, anchorItemId: "goal-1" },
    ]);

    renderChatPane(thread);

    expect(screen.getAllByText("Worked for 22s")).toHaveLength(1);
  });

  it("does not stack a later no-row turn on the previous turn's worked-for line", () => {
    const thread = {
      ...makeThread(),
      status: "idle" as const,
      activeTurnStartedAt: undefined,
      lastTurnStartedAt: "2026-05-01T12:10:00.000Z",
      lastTurnEndedAt: "2026-05-01T12:10:22.000Z",
    };
    seedAssistantMessage(thread.id, "Final answer");
    completeAssistantMessage(thread.id);
    useAppStore.getState().applyRuntimeEvent(thread.id, {
      type: "item.started",
      threadId: thread.id,
      itemId: "goal-1",
      itemType: "goal",
      payload: { entries: [{ id: "1", title: "Ship it", status: "completed" }] },
    });
    useAppStore.getState().hydrateThreadCompletedTurns(thread.id, [
      {
        startedAt: new Date("2026-05-01T12:00:00.000Z").getTime(),
        endedAt: new Date("2026-05-01T12:00:22.000Z").getTime(),
        anchorItemId: ASSISTANT_ITEM_ID,
      },
      {
        startedAt: new Date("2026-05-01T12:10:00.000Z").getTime(),
        endedAt: new Date("2026-05-01T12:10:22.000Z").getTime(),
        anchorItemId: "goal-1",
      },
    ]);

    renderChatPane(thread);

    expect(screen.getAllByText("Worked for 22s")).toHaveLength(1);
  });

  it("keeps a completed turn anchored before an optimistic follow-up prompt", async () => {
    const thread = {
      ...makeThread(),
      status: "idle" as const,
      activeTurnStartedAt: undefined,
      lastTurnStartedAt: "2026-05-01T12:00:00.000Z",
      lastTurnEndedAt: "2026-05-01T12:01:15.000Z",
    };
    seedAssistantMessage(thread.id, "Inspect output");
    useAppStore.getState().hydrateThreadCompletedTurns(thread.id, [
      {
        startedAt: new Date("2026-05-01T12:00:00.000Z").getTime(),
        endedAt: new Date("2026-05-01T12:01:15.000Z").getTime(),
        anchorItemId: ASSISTANT_ITEM_ID,
      },
    ]);

    const { container } = renderChatPane(thread);
    await waitFor(() => expect(screen.getByText("Worked for 1m 15s")).toBeInTheDocument());

    act(() => {
      seedUserMessage(thread.id, "Follow-up prompt", "user-2");
    });
    await screen.findByText("Follow-up prompt");

    expect(screen.getAllByText("Worked for 1m 15s")).toHaveLength(1);
    const text = container.textContent ?? "";
    expect(text.indexOf("Inspect output")).toBeLessThan(text.indexOf("Worked for 1m 15s"));
    expect(text.indexOf("Worked for 1m 15s")).toBeLessThan(text.indexOf("Follow-up prompt"));
  });

  it("ignores sub-second duplicate completed turns when rendering a rehydrated footer", () => {
    const thread = {
      ...makeThread(),
      status: "idle" as const,
      activeTurnStartedAt: undefined,
      lastTurnStartedAt: "2026-05-01T12:10:00.000Z",
      lastTurnEndedAt: "2026-05-01T12:10:00.700Z",
    };
    seedAssistantMessage(thread.id, "Final answer");
    useAppStore.getState().hydrateThreadCompletedTurns(thread.id, [
      {
        startedAt: new Date("2026-05-01T12:00:00.000Z").getTime(),
        endedAt: new Date("2026-05-01T12:07:50.000Z").getTime(),
        anchorItemId: ASSISTANT_ITEM_ID,
      },
      {
        startedAt: new Date("2026-05-01T12:10:00.000Z").getTime(),
        endedAt: new Date("2026-05-01T12:10:00.700Z").getTime(),
        anchorItemId: ASSISTANT_ITEM_ID,
      },
    ]);

    renderChatPane(thread);

    expect(screen.getAllByText("Worked for 7m 50s")).toHaveLength(1);
    expect(screen.queryByText("Worked for 0s")).not.toBeInTheDocument();
  });

  it("keeps the inherited turn's worked-for line above the move boundary row", () => {
    const thread: Thread = {
      ...makeThread(),
      status: "idle" as const,
      activeTurnStartedAt: undefined,
      lastTurnStartedAt: "2026-05-01T12:00:00.000Z",
      lastTurnEndedAt: "2026-05-01T12:01:15.000Z",
      forkedFrom: {
        version: 1,
        threadId: "thread-source",
        title: "Source thread",
        throughItemId: ASSISTANT_ITEM_ID,
        inheritedTurnCount: 1,
        contextStrategy: "transcript",
        transfer: {
          version: 1,
          transferId: "transfer-1",
          sourceHostLabel: "Laptop",
          targetHostLabel: "Remote server",
          transferredAt: "2026-05-01T12:05:00.000Z",
        },
      },
    };
    useAppStore.setState({ threads: [thread] });
    seedAssistantMessage(thread.id, "Final answer");
    completeAssistantMessage(thread.id);
    useAppStore.getState().hydrateThreadCompletedTurns(thread.id, [
      {
        startedAt: new Date("2026-05-01T12:00:00.000Z").getTime(),
        endedAt: new Date("2026-05-01T12:01:15.000Z").getTime(),
        anchorItemId: ASSISTANT_ITEM_ID,
      },
    ]);

    const { container } = renderChatPane(thread);

    const text = container.textContent ?? "";
    expect(text.indexOf("Worked for 1m 15s")).toBeGreaterThanOrEqual(0);
    expect(text.indexOf("Worked for 1m 15s")).toBeLessThan(text.indexOf("Moved from"));
    expect(screen.getAllByText("Worked for 1m 15s")).toHaveLength(1);
  });

  it("keeps the inherited turn's worked-for line above the fork boundary row", () => {
    const thread: Thread = {
      ...makeThread(),
      status: "idle" as const,
      activeTurnStartedAt: undefined,
      lastTurnStartedAt: "2026-05-01T12:00:00.000Z",
      lastTurnEndedAt: "2026-05-01T12:01:15.000Z",
      forkedFrom: {
        version: 1,
        threadId: "thread-source",
        title: "Source thread",
        throughItemId: ASSISTANT_ITEM_ID,
        inheritedTurnCount: 1,
        contextStrategy: "transcript",
      },
    };
    useAppStore.setState({ threads: [thread] });
    seedAssistantMessage(thread.id, "Final answer");
    completeAssistantMessage(thread.id);
    useAppStore.getState().hydrateThreadCompletedTurns(thread.id, [
      {
        startedAt: new Date("2026-05-01T12:00:00.000Z").getTime(),
        endedAt: new Date("2026-05-01T12:01:15.000Z").getTime(),
        anchorItemId: ASSISTANT_ITEM_ID,
      },
    ]);

    const { container } = renderChatPane(thread);

    const text = container.textContent ?? "";
    expect(text.indexOf("Worked for 1m 15s")).toBeGreaterThanOrEqual(0);
    expect(text.indexOf("Worked for 1m 15s")).toBeLessThan(
      text.indexOf("Inherited history ends here"),
    );
    expect(screen.getAllByText("Worked for 1m 15s")).toHaveLength(1);
  });

  it("still tails a newer completed turn that follows the fork boundary", () => {
    const thread: Thread = {
      ...makeThread(),
      status: "idle" as const,
      activeTurnStartedAt: undefined,
      lastTurnStartedAt: "2026-05-01T12:02:00.000Z",
      lastTurnEndedAt: "2026-05-01T12:02:22.000Z",
      forkedFrom: {
        version: 1,
        threadId: "thread-source",
        title: "Source thread",
        throughItemId: ASSISTANT_ITEM_ID,
        inheritedTurnCount: 1,
        contextStrategy: "transcript",
      },
    };
    useAppStore.setState({ threads: [thread] });
    seedAssistantMessage(thread.id, "Inherited answer");
    completeAssistantMessage(thread.id);
    seedUserMessage(thread.id, "Follow-up prompt", "user-2");
    seedAssistantMessage(thread.id, "New answer", "asst-new");
    completeAssistantMessage(thread.id, "asst-new");
    useAppStore.getState().hydrateThreadCompletedTurns(thread.id, [
      {
        startedAt: new Date("2026-05-01T12:00:00.000Z").getTime(),
        endedAt: new Date("2026-05-01T12:01:15.000Z").getTime(),
        anchorItemId: ASSISTANT_ITEM_ID,
      },
      {
        startedAt: new Date("2026-05-01T12:02:00.000Z").getTime(),
        endedAt: new Date("2026-05-01T12:02:22.000Z").getTime(),
        anchorItemId: "asst-new",
      },
    ]);

    const { container } = renderChatPane(thread);

    const text = container.textContent ?? "";
    expect(screen.getAllByText("Worked for 1m 15s")).toHaveLength(1);
    expect(screen.getAllByText("Worked for 22s")).toHaveLength(1);
    expect(text.indexOf("Worked for 1m 15s")).toBeLessThan(
      text.indexOf("Inherited history ends here"),
    );
    expect(text.indexOf("Inherited history ends here")).toBeLessThan(
      text.indexOf("Worked for 22s"),
    );
  });

  it("waits for a base file checkpoint before finalizing a completed turn", async () => {
    const thread = { ...makeThread(), status: "idle" as const };
    useAppStore.setState({ projects: [project] });
    seedUserMessage(thread.id, "Initial prompt", "user-1");
    seedAssistantMessage(thread.id, "First answer", "assistant-1");
    useAppStore.getState().hydrateThreadCompletedTurns(thread.id, [
      {
        startedAt: new Date("2026-05-01T12:00:00.000Z").getTime(),
        endedAt: new Date("2026-05-01T12:00:05.000Z").getTime(),
        anchorItemId: "assistant-1",
      },
    ]);

    renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    expect(finalizeFileCheckpoint).not.toHaveBeenCalled();

    act(() => {
      useAppStore.getState().upsertThreadFileCheckpoint(thread.id, {
        threadId: thread.id,
        checkpointItemId: "user-1",
        ref: "refs/poracode/checkpoints/thread/user-1",
        commit: "abc123",
        capturedAt: "2026-05-01T12:00:00.000Z",
      });
    });

    await waitFor(() =>
      expect(finalizeFileCheckpoint).toHaveBeenCalledWith({
        threadId: thread.id,
        checkpointItemId: "assistant-1",
        baseCheckpointItemId: "user-1",
        projectLocation: project.location,
      }),
    );
  });

  it("shows checkpoint buttons on later user messages and reverts with one compound call", async () => {
    const thread = {
      ...makeThread(),
      status: "idle" as const,
      config: {
        model: "gpt-5.6-terra",
        effort: "high",
        approvalPolicy: "on-request",
        sandboxMode: "workspace-write",
      },
    };
    // The host owns the compound; the client sees one call plus the canonical
    // runtime.truncated event the backend publishes.
    const revertCheckpoint = vi
      .fn<
        (input: {
          threadId: string;
          checkpointItemId: string;
          operationKey: string;
        }) => Promise<{ outcome: string }>
      >()
      .mockImplementation(async (input) => {
        await publishRuntimeTruncation({
          threadId: input.threadId,
          itemId: input.checkpointItemId,
        });
        return { outcome: "completed" };
      });
    Object.assign(window, {
      poracode: {
        revertCheckpoint,
        dbSyncAll: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
        setWindowChrome: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
      },
    });
    seedUserMessage(thread.id, "Initial prompt", "user-1");
    seedAssistantMessage(thread.id, "First answer", "assistant-1");
    seedUserMessage(thread.id, "Follow-up prompt", "user-2");
    seedAssistantMessage(thread.id, "Second answer", "assistant-2");

    renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    const buttons = screen.getAllByRole("button", { name: "Revert to this checkpoint" });
    expect(buttons).toHaveLength(1);
    expect(screen.getByText("Follow-up prompt").closest(".surface")).toContainElement(buttons[0]!);
    expect(buttons[0]!.closest(".poracode-message-action-strip")).not.toBeNull();

    fireEvent.click(buttons[0]!);
    expect(await screen.findByText("Revert to checkpoint?")).toBeInTheDocument();
    expect(
      screen.getByText(/restores files when a checkpoint snapshot is available/),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Revert" }));

    await waitFor(() =>
      expect(revertCheckpoint).toHaveBeenCalledWith({
        threadId: thread.id,
        checkpointItemId: "assistant-1",
        operationKey: expect.stringMatching(/^ckpt-revert\.[0-9a-fA-F-]{36}$/),
      }),
    );
    await waitFor(() => expect(screen.queryByText("Follow-up prompt")).not.toBeInTheDocument());
    expect(screen.getByText("Initial prompt")).toBeInTheDocument();
    expect(screen.getByText("First answer")).toBeInTheDocument();
    expect(screen.queryByText("Second answer")).not.toBeInTheDocument();
    expect(useRevertedPromptStore.getState().byThread[thread.id]).toEqual([
      { kind: "text", text: "Follow-up prompt" },
    ]);
    expect(useAppStore.getState().pendingComposerFocusThreadId).toBe(thread.id);
  });

  it("reuses the same key after a lost-response rejection, then mints fresh after settle", async () => {
    localStorage.setItem("poracode-chat-checkpoint-revert-skip-confirm", "1");
    const thread = { ...makeThread(), status: "idle" as const };
    const revertCheckpoint = vi
      .fn<
        (input: {
          threadId: string;
          checkpointItemId: string;
          operationKey: string;
        }) => Promise<{ outcome: string }>
      >()
      .mockRejectedValueOnce(new Error("Backend request revertCheckpoint timed out."))
      .mockResolvedValue({ outcome: "completed" });
    Object.assign(window, {
      poracode: {
        revertCheckpoint,
        dbSyncAll: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
        setWindowChrome: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
      },
    });
    seedUserMessage(thread.id, "Initial prompt", "user-1");
    seedAssistantMessage(thread.id, "First answer", "assistant-1");
    seedUserMessage(thread.id, "Follow-up prompt", "user-2");
    seedAssistantMessage(thread.id, "Second answer", "assistant-2");
    renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    // First attempt: transport rejects (lost response is not authoritative).
    fireEvent.click(screen.getByRole("button", { name: "Revert to this checkpoint" }));
    await waitFor(() => expect(revertCheckpoint).toHaveBeenCalledTimes(1));
    const lostKey = revertCheckpoint.mock.calls[0]![0].operationKey;
    expect(lostKey).toMatch(/^ckpt-revert\.[0-9a-fA-F-]{36}$/);

    // Second click retries the SAME action: the retained key reconciles.
    fireEvent.click(screen.getByRole("button", { name: "Revert to this checkpoint" }));
    await waitFor(() => expect(revertCheckpoint).toHaveBeenCalledTimes(2));
    expect(revertCheckpoint.mock.calls[1]![0].operationKey).toBe(lostKey);

    // Third click after an explicit settle is a deliberate new action.
    fireEvent.click(screen.getByRole("button", { name: "Revert to this checkpoint" }));
    await waitFor(() => expect(revertCheckpoint).toHaveBeenCalledTimes(3));
    expect(revertCheckpoint.mock.calls[2]![0].operationKey).not.toBe(lostKey);
  });

  it("restores only the clicked prompt, not later turns or nested sub-agent prompts", async () => {
    const thread = { ...makeThread(), status: "idle" as const };
    Object.assign(window, {
      poracode: {
        revertCheckpoint: vi
          .fn<(input: { threadId: string }) => Promise<{ outcome: string }>>()
          .mockImplementation(async ({ threadId }) => {
            // The click targets the checkpoint before "Follow-up prompt".
            await publishRuntimeTruncation({ threadId, itemId: "assistant-1" });
            return { outcome: "completed" };
          }),
        dbSyncAll: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
        setWindowChrome: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
      },
    });
    seedUserMessage(thread.id, "Initial prompt", "user-1");
    seedAssistantMessage(thread.id, "First answer", "assistant-1");
    seedUserMessage(thread.id, "Follow-up prompt", "user-2");
    useAppStore.getState().applyRuntimeEvent(thread.id, {
      type: "item.started",
      threadId: thread.id,
      itemId: "subagent-user",
      itemType: "user_message",
      parentItemId: "tool-parent",
      payload: { content: [{ kind: "text", text: "internal child prompt" }] },
    });
    seedAssistantMessage(thread.id, "Second answer", "assistant-2");
    seedUserMessage(thread.id, "Later prompt", "user-3");

    renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    fireEvent.click(screen.getAllByRole("button", { name: "Revert to this checkpoint" })[0]!);
    fireEvent.click(await screen.findByRole("button", { name: "Revert" }));

    await waitFor(() => expect(screen.queryByText("Follow-up prompt")).not.toBeInTheDocument());
    expect(screen.queryByText("Later prompt")).not.toBeInTheDocument();
    expect(useRevertedPromptStore.getState().byThread[thread.id]).toEqual([
      { kind: "text", text: "Follow-up prompt" },
    ]);
  });

  it("restores the prompt snapshot taken before the compound call, not a late rewrite", async () => {
    const thread = { ...makeThread(), status: "idle" as const };
    let finishRevert!: () => void;
    const revertCheckpoint = vi.fn<(input: { threadId: string }) => Promise<{ outcome: string }>>(
      () =>
        new Promise<{ outcome: string }>((resolve) => {
          finishRevert = () => resolve({ outcome: "completed" });
        }),
    );
    Object.assign(window, {
      poracode: {
        revertCheckpoint,
        dbSyncAll: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
        setWindowChrome: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
      },
    });
    seedUserMessage(thread.id, "Initial prompt", "user-1");
    seedAssistantMessage(thread.id, "First answer", "assistant-1");
    seedUserMessage(thread.id, "Follow-up prompt", "user-2");
    seedUserMessage(thread.id, "Actually, use this steer", "user-3");
    seedAssistantMessage(thread.id, "Second answer", "assistant-2");
    renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    fireEvent.click(screen.getAllByRole("button", { name: "Revert to this checkpoint" })[1]!);
    const confirm = await screen.findByRole("button", { name: "Revert" });
    fireEvent.click(confirm);
    expect(revertCheckpoint).toHaveBeenCalledTimes(1);
    expect(useRevertedPromptStore.getState().byThread[thread.id]).toBeUndefined();

    // A late runtime event rewrites the source message while the compound is
    // in flight; the composer must still get the pre-revert snapshot.
    await act(async () => {
      useAppStore.getState().applyRuntimeEvent(thread.id, {
        type: "item.completed",
        threadId: thread.id,
        itemId: "user-3",
        payload: { content: [{ kind: "text", text: "Rewritten in flight" }] },
      });
      finishRevert();
    });
    await waitFor(() =>
      expect(useRevertedPromptStore.getState().byThread[thread.id]).toEqual([
        { kind: "text", text: "Actually, use this steer" },
      ]),
    );
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Revert" })).not.toBeInTheDocument(),
    );
  });

  it("shows the failure and lets confirmation retry after a failed compound", async () => {
    const thread = { ...makeThread(), status: "idle" as const };
    const revertCheckpoint = vi
      .fn<
        (input: {
          threadId: string;
          checkpointItemId: string;
          operationKey: string;
        }) => Promise<{ outcome: string }>
      >()
      .mockRejectedValueOnce(new Error("The checkpoint could not be restored."))
      .mockResolvedValue({ outcome: "completed" });
    Object.assign(window, {
      poracode: {
        revertCheckpoint,
        dbSyncAll: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
        setWindowChrome: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
      },
    });
    seedUserMessage(thread.id, "Initial prompt", "user-1");
    seedAssistantMessage(thread.id, "First answer", "assistant-1");
    seedUserMessage(thread.id, "Follow-up prompt", "user-2");
    seedAssistantMessage(thread.id, "Second answer", "assistant-2");
    useAppStore.setState({
      fileCheckpointsByThread: {
        [thread.id]: {
          "assistant-1": {
            threadId: thread.id,
            checkpointItemId: "assistant-1",
            ref: "refs/checkpoints/first",
            commit: "abc123",
            capturedAt: "2026-09-09T00:00:00Z",
          },
        },
      },
    });
    renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    fireEvent.click(screen.getByRole("button", { name: "Revert to this checkpoint" }));
    fireEvent.click(await screen.findByRole("button", { name: "Revert" }));
    expect(await screen.findByText("The checkpoint could not be restored.")).toBeInTheDocument();
    expect(screen.getByText("Follow-up prompt")).toBeInTheDocument();
    expect(screen.getByText("Second answer")).toBeInTheDocument();
    expect(useRevertedPromptStore.getState().byThread[thread.id]).toBeUndefined();

    fireEvent.click(screen.getByRole("button", { name: "Revert" }));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Revert" })).not.toBeInTheDocument(),
    );
    expect(revertCheckpoint).toHaveBeenCalledTimes(2);
    // A confirmation retry reuses the same deliberate action's key so the
    // lost-response retry reconciles instead of starting a new action.
    const firstKey = revertCheckpoint.mock.calls[0]![0].operationKey;
    expect(revertCheckpoint.mock.calls[0]![0]).toMatchObject({ threadId: thread.id });
    expect(revertCheckpoint.mock.calls[1]![0]).toMatchObject({
      threadId: thread.id,
      operationKey: firstKey,
    });
    expect(useRevertedPromptStore.getState().byThread[thread.id]).toEqual([
      { kind: "text", text: "Follow-up prompt" },
    ]);
  });

  it("does not converge the transcript until the compound call settles", async () => {
    const thread = { ...makeThread(), status: "idle" as const };
    let acknowledge!: () => void;
    const revertCheckpoint = vi.fn<(input: { threadId: string }) => Promise<{ outcome: string }>>(
      async ({ threadId }) => {
        await publishRuntimeTruncation({ threadId, itemId: "assistant-1" });
        await new Promise<void>((resolve) => {
          acknowledge = resolve;
        });
        return { outcome: "completed" };
      },
    );
    Object.assign(window, {
      poracode: {
        revertCheckpoint,
        dbSyncAll: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
        setWindowChrome: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
      },
    });
    seedUserMessage(thread.id, "Initial prompt", "user-1");
    seedAssistantMessage(thread.id, "First answer", "assistant-1");
    seedUserMessage(thread.id, "Follow-up prompt", "user-2");
    seedAssistantMessage(thread.id, "Second answer", "assistant-2");
    renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));
    fireEvent.click(screen.getByRole("button", { name: "Revert to this checkpoint" }));
    fireEvent.click(await screen.findByRole("button", { name: "Revert" }));
    await waitFor(() => expect(revertCheckpoint).toHaveBeenCalledTimes(1));
    await act(async () => {
      seedUserMessage(thread.id, "New prompt from another client", "user-new");
      acknowledge();
    });
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Revert" })).not.toBeInTheDocument(),
    );
    expect(screen.getByText("New prompt from another client")).toBeInTheDocument();
    expect(screen.queryByText("Second answer")).not.toBeInTheDocument();
  });

  it("locks the revert dialog actions while the compound is in flight", async () => {
    const thread = { ...makeThread(), status: "idle" as const };
    let settle!: (value: { outcome: string }) => void;
    const revertCheckpoint = vi
      .fn<(input: { threadId: string }) => Promise<{ outcome: string }>>()
      .mockImplementation(
        () =>
          new Promise((resolve) => {
            settle = resolve;
          }),
      );
    Object.assign(window, {
      poracode: {
        revertCheckpoint,
        dbSyncAll: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
        setWindowChrome: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
      },
    });
    seedUserMessage(thread.id, "Initial prompt", "user-1");
    seedAssistantMessage(thread.id, "First answer", "assistant-1");
    seedUserMessage(thread.id, "Follow-up prompt", "user-2");
    renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));
    fireEvent.click(screen.getByRole("button", { name: "Revert to this checkpoint" }));
    fireEvent.click(await screen.findByRole("button", { name: "Revert" }));

    // In flight: confirm shows progress and both actions are locked.
    await screen.findByText("Reverting…");
    expect(screen.getByRole("button", { name: "Reverting…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();

    settle({ outcome: "completed" });
    await waitFor(() => expect(screen.queryByText("Reverting…")).not.toBeInTheDocument());
    expect(screen.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
  });

  it.each([false, true])(
    "discloses a local-only checkpoint revert (skip confirmation: %s)",
    async (skipConfirmation) => {
      if (skipConfirmation) {
        localStorage.setItem("poracode-chat-checkpoint-revert-skip-confirm", "1");
      }
      const thread = { ...makeThread(), status: "idle" as const };
      const revertCheckpoint = vi
        .fn<(input: { threadId: string }) => Promise<{ outcome: string }>>()
        .mockImplementation(async ({ threadId }) => {
          await publishRuntimeTruncation({ threadId, itemId: "assistant-1" });
          return { outcome: "completed_local_only" };
        });
      Object.assign(window, {
        poracode: {
          revertCheckpoint,
          dbSyncAll: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
          setWindowChrome: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
        },
      });
      seedUserMessage(thread.id, "Initial prompt", "user-1");
      seedAssistantMessage(thread.id, "First answer", "assistant-1");
      seedUserMessage(thread.id, "Follow-up prompt", "user-2");
      seedAssistantMessage(thread.id, "Second answer", "assistant-2");

      renderChatPane(thread);
      await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

      fireEvent.click(screen.getByRole("button", { name: "Revert to this checkpoint" }));
      if (!skipConfirmation) {
        fireEvent.click(await screen.findByRole("button", { name: "Revert" }));
      }

      await waitFor(() => expect(screen.queryByText("Follow-up prompt")).not.toBeInTheDocument());
      expect(await screen.findByText("Provider conversation was not restored")).toBeVisible();
      expect(
        screen.getByText(
          "Local chat history was reverted. The provider may still use the removed messages.",
        ),
      ).toBeVisible();
      expect(screen.queryByText("Revert to checkpoint?")).not.toBeInTheDocument();
      expect(screen.queryByText("Second answer")).not.toBeInTheDocument();
      expect(useRevertedPromptStore.getState().byThread[thread.id]).toEqual([
        { kind: "text", text: "Follow-up prompt" },
      ]);
    },
  );

  it.each([
    { outcome: "failed", message: "The checkpoint could not be restored." },
    {
      outcome: "ambiguous",
      message: "Revert state is unknown; the provider did not confirm the rollback in time.",
    },
  ])(
    "shows a $outcome checkpoint error when confirmation is disabled",
    async ({ outcome, message }) => {
      localStorage.setItem("poracode-chat-checkpoint-revert-skip-confirm", "1");
      toastDangerSpy.mockImplementationOnce(showDangerToast);
      const thread = { ...makeThread(), status: "idle" as const };
      const revertCheckpoint = vi
        .fn<(input: { threadId: string }) => Promise<{ outcome: string }>>()
        .mockResolvedValue({ outcome });
      Object.assign(window.poracode, { revertCheckpoint });
      seedUserMessage(thread.id, "Initial prompt", "user-1");
      seedAssistantMessage(thread.id, "First answer", "assistant-1");
      seedUserMessage(thread.id, "Follow-up prompt", "user-2");

      renderChatPane(thread);
      await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));
      fireEvent.click(screen.getByRole("button", { name: "Revert to this checkpoint" }));

      expect(await screen.findByText(message)).toBeVisible();
      expect(screen.queryByText("Revert to checkpoint?")).not.toBeInTheDocument();
      expect(screen.getByText("Follow-up prompt")).toBeInTheDocument();
      expect(useRevertedPromptStore.getState().byThread[thread.id]).toBeUndefined();
      expect(revertCheckpoint).toHaveBeenCalledTimes(1);
    },
  );

  it("warns when checkpoint file restore would affect another chat on the main tree", async () => {
    const thread = { ...makeThread(), status: "idle" as const };
    const sibling = {
      ...makeThread(),
      id: "thread-sibling",
      title: "Sibling thread",
      status: "idle" as const,
    };
    useAppStore.setState((state) => ({ ...state, threads: [thread, sibling] }));
    seedUserMessage(thread.id, "Initial prompt", "user-1");
    seedAssistantMessage(thread.id, "First answer", "assistant-1");
    seedUserMessage(thread.id, "Follow-up prompt", "user-2");

    renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    fireEvent.click(screen.getAllByRole("button", { name: "Revert to this checkpoint" })[0]!);

    expect(await screen.findByText("Revert to checkpoint?")).toBeInTheDocument();
    expect(screen.queryByText("Chat only")).not.toBeInTheDocument();
    expect(screen.queryByText("Chat and files")).not.toBeInTheDocument();
    expect(screen.getByText(/No file checkpoint is stored/)).toBeInTheDocument();
    expect(screen.getByText(/Another chat uses this same tree/)).toBeInTheDocument();

    act(() => {
      useAppStore.setState({
        threads: [
          thread,
          { ...sibling, archived: true },
          { ...sibling, id: "worktree", worktreePath: "/other" },
          { ...sibling, id: "other", projectId: "other-project" },
        ],
      });
    });
    expect(screen.queryByText(/Another chat uses this same tree/)).not.toBeInTheDocument();

    act(() => {
      useAppStore.setState({ threads: [thread, sibling] });
    });
    expect(screen.getByText(/Another chat uses this same tree/)).toBeInTheDocument();
  });

  it("does not expose checkpoint revert controls while the thread is working", async () => {
    const thread = makeThread();
    seedUserMessage(thread.id, "Initial prompt", "user-1");
    seedAssistantMessage(thread.id, "Streaming answer", "assistant-1");

    renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    expect(
      screen.queryByRole("button", { name: "Revert to this checkpoint" }),
    ).not.toBeInTheDocument();
  });

  it("skips checkpoint confirmation after the user opts out", async () => {
    const thread = { ...makeThread(), status: "idle" as const };
    Object.assign(window, {
      poracode: {
        revertCheckpoint: vi
          .fn<
            (input: { threadId: string; checkpointItemId: string }) => Promise<{ outcome: string }>
          >()
          .mockImplementation(async ({ threadId, checkpointItemId }) => {
            await publishRuntimeTruncation({ threadId, itemId: checkpointItemId });
            return { outcome: "completed" };
          }),
        dbSyncAll: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
        setWindowChrome: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
      },
    });
    seedUserMessage(thread.id, "Initial prompt", "user-1");
    seedAssistantMessage(thread.id, "First answer", "assistant-1");
    seedUserMessage(thread.id, "Follow-up prompt", "user-2");

    renderChatPane(thread);
    await waitFor(() => expect(hydrateThreadRuntimeItems).toHaveBeenCalledWith(thread.id));

    fireEvent.click(screen.getAllByRole("button", { name: "Revert to this checkpoint" })[0]!);
    fireEvent.click(await screen.findByLabelText("Don't ask again"));
    fireEvent.click(screen.getByRole("button", { name: "Revert" }));

    await waitFor(() =>
      expect(localStorage.getItem("poracode-chat-checkpoint-revert-skip-confirm")).toBe("1"),
    );

    act(() => {
      useAppStore.getState().applyRuntimeEvent(thread.id, {
        type: "item.started",
        threadId: thread.id,
        itemId: "user-3",
        itemType: "user_message",
        payload: { content: [{ kind: "text", text: "Another prompt" }] },
      });
    });
    await screen.findByText("Another prompt");

    fireEvent.click(screen.getAllByRole("button", { name: "Revert to this checkpoint" })[0]!);

    expect(screen.queryByText("Revert to checkpoint?")).not.toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText("Another prompt")).not.toBeInTheDocument());
  });

  describe("live status bubble", () => {
    let slot: HTMLDivElement;

    beforeEach(() => {
      slot = document.createElement("div");
      document.body.appendChild(slot);
      useComposerBubbleSlotStore.getState().setSlot("status", "thread-gui", slot);
    });

    afterEach(() => {
      useComposerBubbleSlotStore.getState().setSlot("status", "thread-gui", null);
      useComposerBubbleSlotStore.getState().setEndInset("thread-gui", 0);
      slot.remove();
      useAppStore.setState({
        runtimeOpenTurnByThread: {},
        runtimeBackgroundTasksByThread: {},
      });
    });

    it("rides the bubble row's leading edge while the turn is working", () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-05-01T12:01:10.000Z"));

      const { container } = renderChatPane({
        ...makeThread(),
        activeTurnStartedAt: "2026-05-01T12:00:00.000Z",
      });

      const label = within(slot).getByText("Working for 1m 10s");
      const bubble = label.closest("[data-chat-status-bubble]");
      expect(bubble).not.toBeNull();
      expect(bubble).toHaveClass("poracode-floating-chrome--bubble");
      expect(container).not.toContainElement(label);
      expect(within(container).queryByText(/Working for/)).toBeNull();
      // The bubble row's end inset reserves its band, so the tail adds no row.
      const content = container.querySelector(".legend-list-content-container");
      expect(content?.querySelector(":scope > .pb-2")).toBeNull();
    });

    it("renders compact icon and elapsed time in the slot on compact layout", () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-05-01T12:01:10.000Z"));
      vi.stubGlobal(
        "matchMedia",
        vi.fn((query: string) => ({
          media: query,
          matches: query === "(max-width: 767px)",
          onchange: null,
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
          addListener: () => undefined,
          removeListener: () => undefined,
          dispatchEvent: () => true,
        })),
      );
      initializeAdaptiveLayout();
      onTestFinished(() => {
        resetAdaptiveLayoutForTest();
        vi.unstubAllGlobals();
      });

      const { container } = renderChatPane({
        ...makeThread(),
        activeTurnStartedAt: "2026-05-01T12:00:00.000Z",
      });

      const status = within(slot).getByRole("status", { name: "Working for 1m 10s" });
      expect(status).toHaveTextContent("1m 10s");
      expect(slot.querySelector(".poracode-turn-active-icon")).not.toBeNull();
      expect(within(slot).queryByText(/Working for/)).toBeNull();
      expect(within(container).queryByText(/Working for/)).toBeNull();
      expect(status.closest("[data-chat-status-bubble]")).not.toBeNull();
    });

    it("reserves the bubble row's floating band below the transcript tail", () => {
      useComposerBubbleSlotStore.getState().setEndInset("thread-gui", 34);

      const { container } = renderChatPane(makeThread());

      expect(container.querySelector(".legend-list-content-container")).toHaveAttribute(
        "data-end-inset",
        "34",
      );
    });

    it("keeps the compact composer's inset when no bubble row is mounted", () => {
      const { container } = renderChatPane(makeThread(), { bottomInset: 90 });

      expect(container.querySelector(".legend-list-content-container")).toHaveAttribute(
        "data-end-inset",
        "90",
      );
    });

    it("shows worktree provisioning in the slot only", () => {
      const thread = { ...makeThread(), status: "launching" as const };
      useAppStore.setState({
        threads: [thread],
        provisioningWorktreeThreadIds: { [thread.id]: true },
      });
      seedUserMessage(thread.id, "Build the feature");

      const { container } = renderChatPane(thread);

      expect(within(slot).getByText("Creating worktree…")).toBeInTheDocument();
      expect(within(container).queryByText("Creating worktree…")).not.toBeInTheDocument();
    });

    it("shows the background-wait status in the slot", () => {
      const thread = { ...makeThread(), status: "working" as const };
      useAppStore.setState({
        threads: [thread],
        runtimeOpenTurnByThread: { [thread.id]: false },
        runtimeBackgroundTasksByThread: {
          [thread.id]: [{ taskId: "server", kind: "command", description: "Admin server" }],
        },
      });

      renderChatPane(thread);

      expect(within(slot).getByText("Waiting for background tasks")).toBeInTheDocument();
    });

    it("keeps a completed turn's duration in the transcript and the slot empty", () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-05-01T12:02:00.000Z"));

      const { container } = renderChatPane({
        ...makeThread(),
        status: "idle",
        activeTurnStartedAt: undefined,
        lastTurnStartedAt: "2026-05-01T12:00:00.000Z",
        lastTurnEndedAt: "2026-05-01T12:01:15.000Z",
      });

      expect(within(container).getByText("Worked for 1m 15s")).toBeInTheDocument();
      expect(slot).toBeEmptyDOMElement();
    });

    it("moves the reconnect status into the bubble and keeps the fork row", () => {
      const thread = { ...makeThread(), status: "idle" as const };
      useAppStore.setState({ threads: [thread] });
      useAppStore.getState().applyRuntimeEvent(thread.id, {
        type: "item.started",
        threadId: thread.id,
        itemId: "tool-1",
        itemType: "tool_call",
        payload: { name: "Read", status: "completed", args: { file_path: "hello.txt" } },
      });
      useAppStore
        .getState()
        .hydrateThreadCompletedTurns(thread.id, [
          { startedAt: 1000, endedAt: 76000, anchorItemId: "tool-1" },
        ]);
      useAppStore.setState({
        threads: [thread],
        connectingThreadIds: { [thread.id]: "connection-1" },
      });

      const { container } = renderChatPane(thread);

      expect(within(slot).getByText("Resuming session…")).toBeInTheDocument();
      expect(
        within(slot).getByText("Resuming session…").closest("[data-chat-status-bubble]"),
      ).not.toBeNull();
      expect(within(container).getByText("Worked for 1m 15s")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Fork from here" })).toBeInTheDocument();
      expect(within(container).queryByText(/Resuming session/)).toBeNull();

      act(() => {
        useAppStore.getState().finishThreadConnecting(thread.id, "connection-1");
      });

      expect(slot).toBeEmptyDOMElement();
      expect(screen.getByText("Worked for 1m 15s")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Fork from here" })).toBeInTheDocument();
    });

    it("keeps the completed turn's duration in the transcript while resuming", () => {
      const thread = {
        ...makeThread(),
        status: "idle" as const,
        activeTurnStartedAt: undefined,
        lastTurnStartedAt: "2026-05-01T12:00:00.000Z",
        lastTurnEndedAt: "2026-05-01T12:01:15.000Z",
      };
      useAppStore.setState({
        threads: [thread],
        connectingThreadIds: { [thread.id]: "connection-1" },
      });

      const { container } = renderChatPane(thread);

      expect(within(slot).getByText("Resuming session…")).toBeInTheDocument();
      expect(within(container).getAllByText("Worked for 1m 15s")).toHaveLength(1);

      act(() => {
        useAppStore.getState().finishThreadConnecting(thread.id, "connection-1");
      });

      expect(slot).toBeEmptyDOMElement();
      expect(within(container).getAllByText("Worked for 1m 15s")).toHaveLength(1);
    });

    it("renders ImportedThreadNotice inside data-chat-compact-header on compact layout", () => {
      vi.stubGlobal(
        "matchMedia",
        vi.fn((query: string) => ({
          media: query,
          matches: query === "(max-width: 767px)",
          onchange: null,
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
          addListener: () => undefined,
          removeListener: () => undefined,
          dispatchEvent: () => true,
        })),
      );
      initializeAdaptiveLayout();
      onTestFinished(() => {
        resetAdaptiveLayoutForTest();
        vi.unstubAllGlobals();
      });

      const thread: Thread = {
        ...makeThread(),
        config: {
          model: "gpt-5.4",
          importedFrom: {
            path: "/tmp/imported-session.jsonl",
            importedAt: "2026-05-01T00:00:00.000Z",
          },
        },
      };
      useAppStore.setState({ threads: [thread] });

      const { container } = renderChatPane(thread);
      const compactHeader = container.querySelector<HTMLElement>("[data-chat-compact-header]");
      expect(compactHeader).not.toBeNull();
      expect(within(compactHeader!).getByText(/imported-session\.jsonl/)).toBeInTheDocument();
    });
  });
});

function renderChatPane(thread: Thread, props: Partial<Parameters<typeof ChatPane>[0]> = {}) {
  return render(
    <AppProvider>
      <ChatPane {...chatPaneProps(thread)} {...props} />
    </AppProvider>,
  );
}

function chatPaneProps(thread: Thread): Parameters<typeof ChatPane>[0] {
  return { thread };
}

const PLAN_ITEM_ID = "plan-1";

async function publishRuntimeTruncation({
  threadId,
  itemId,
}: {
  threadId: string;
  itemId: string;
}): Promise<void> {
  useAppStore.getState().applyRuntimeEvent(threadId, {
    type: "runtime.truncated",
    threadId,
    itemId,
    removedCompletedTurnAnchors: [],
  });
}

function seedPlanItem(
  threadId: string,
  steps: Array<{ step: string; status: "pending" | "in_progress" | "completed" }>,
) {
  useAppStore.getState().applyRuntimeEvent(threadId, {
    type: "item.started",
    threadId,
    itemId: PLAN_ITEM_ID,
    itemType: "plan",
  });
  useAppStore.getState().applyRuntimeEvent(threadId, {
    type: "item.updated",
    threadId,
    itemId: PLAN_ITEM_ID,
    payload: { steps },
  });
}

const ASSISTANT_ITEM_ID = "asst-grow";

function seedAssistantMessage(threadId: string, initialText: string, itemId = ASSISTANT_ITEM_ID) {
  useAppStore.getState().applyRuntimeEvent(threadId, {
    type: "item.started",
    threadId,
    itemId,
    itemType: "assistant_message",
  });
  useAppStore.getState().applyRuntimeEvent(threadId, {
    type: "content.delta",
    threadId,
    itemId,
    stream: "assistant_text",
    delta: initialText,
  });
}

function completeAssistantMessage(threadId: string, itemId = ASSISTANT_ITEM_ID) {
  useAppStore.getState().applyRuntimeEvent(threadId, {
    type: "item.completed",
    threadId,
    itemId,
  });
}

function appendAssistantText(threadId: string, delta: string) {
  useAppStore.getState().applyRuntimeEvent(threadId, {
    type: "content.delta",
    threadId,
    itemId: ASSISTANT_ITEM_ID,
    stream: "assistant_text",
    delta,
  });
}

function seedCommandItem(threadId: string, itemId: string, command: string, output: string) {
  startCommandItem(threadId, itemId, command);
  useAppStore.getState().applyRuntimeEvent(threadId, {
    type: "content.delta",
    threadId,
    itemId,
    stream: "command_output",
    delta: output,
  });
}

function startCommandItem(threadId: string, itemId: string, command: string) {
  useAppStore.getState().applyRuntimeEvent(threadId, {
    type: "item.started",
    threadId,
    itemId,
    itemType: "command_execution",
    payload: { command },
  });
}

function seedSubAgentTool(
  threadId: string,
  args: {
    itemId: string;
    model: string;
    tokens: number;
    lastToolName: string;
    stepCount: number;
  },
) {
  useAppStore.getState().applyRuntimeEvent(threadId, {
    type: "item.started",
    threadId,
    itemId: args.itemId,
    itemType: "tool_call",
    payload: {
      name: "Task",
      status: "running",
      args: { description: "Audit project", model: args.model },
      isSubAgent: true,
      progress: {
        model: args.model,
        tokens: args.tokens,
        lastToolName: args.lastToolName,
        stepCount: args.stepCount,
      },
    },
  });
}

function seedUserMessage(threadId: string, text: string, itemId = "user-1") {
  seedUserMessageContent(threadId, [{ kind: "text", text }], itemId);
}

function seedUserMessageContent(
  threadId: string,
  content: CanonicalContentBlock[],
  itemId = "user-1",
) {
  useAppStore.getState().applyRuntimeEvent(threadId, {
    type: "item.started",
    threadId,
    itemId,
    itemType: "user_message",
    payload: { content },
  });
}

function makeThread(): Thread {
  const now = new Date().toISOString();
  return {
    id: "thread-gui",
    projectId: "project-1",
    title: "ACP thread",
    agentKind: "copilot",
    config: {
      model: "gpt-5.4",
    },
    status: "working",
    attention: "none",
    canResumeWithConfig: false,
    archived: false,
    done: false,
    starred: false,
    presentationMode: "gui",
    createdAt: now,
    updatedAt: now,
  };
}

function getScrollElement(container: HTMLElement): HTMLDivElement {
  const element = container.querySelector(".overflow-y-auto");
  if (!(element instanceof HTMLDivElement)) {
    throw new Error("missing chat scroll container");
  }
  return element;
}

function getContentElement(scrollElement: HTMLDivElement): HTMLDivElement {
  const element = scrollElement.firstElementChild;
  if (!(element instanceof HTMLDivElement)) {
    throw new Error("missing chat content wrapper");
  }
  return element;
}

function virtualRowTop(row: HTMLElement): number {
  const container = row.parentElement;
  if (!(container instanceof HTMLElement)) throw new Error("missing virtual row container");
  return Number.parseFloat(container.style.top);
}

function getUserMessageContent(container: HTMLElement): HTMLDivElement {
  const element = container.querySelector("[data-user-message-content='true']");
  if (!(element instanceof HTMLDivElement)) {
    throw new Error("missing user message content element");
  }
  return element;
}

function installElementHeightMetrics(
  element: HTMLElement,
  initial: { scrollHeight: number; clientHeight: number },
) {
  let scrollHeight = initial.scrollHeight;
  let clientHeight = initial.clientHeight;

  Object.defineProperties(element, {
    scrollHeight: {
      configurable: true,
      get: () => scrollHeight,
    },
    clientHeight: {
      configurable: true,
      get: () => clientHeight,
    },
  });

  return {
    setClientHeight: (value: number) => {
      clientHeight = value;
    },
    setScrollHeight: (value: number) => {
      scrollHeight = value;
    },
  };
}

function installScrollMetrics(
  element: HTMLDivElement,
  initial: { scrollHeight: number; clientHeight: number; scrollTop: number },
) {
  let scrollHeight = initial.scrollHeight;
  let clientHeight = initial.clientHeight;
  let scrollTop = initial.scrollTop;

  Object.defineProperties(element, {
    scrollHeight: {
      configurable: true,
      get: () => scrollHeight,
    },
    clientHeight: {
      configurable: true,
      get: () => clientHeight,
    },
    scrollTop: {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
    },
  });

  return {
    getScrollTop: () => scrollTop,
    setClientHeight: (value: number) => {
      clientHeight = value;
    },
    setScrollHeight: (value: number) => {
      scrollHeight = value;
    },
    setScrollTop: (value: number) => {
      scrollTop = value;
    },
  };
}
