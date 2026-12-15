import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent } from "@testing-library/react";
import { Activity, createRef, useRef } from "react";
import { renderWithI18n } from "@/renderer/testUtils/i18n";
import { useComposerBubbleSlotStore } from "@/renderer/state/composerBubbleSlotStore";
import { ChatScrollControls, type ChatScrollControlsHandle } from "./ChatScrollControls";
import {
  ChatReaderFollowContext,
  createChatReaderFollowSignal,
  type ChatReaderFollowSignal,
} from "./chatReaderFollow";

let scrollToBottomToken = 0;
const clearChatPromptAnchor = vi.fn<(threadId: string) => void>();

vi.mock("@/renderer/state/appStore", () => ({
  useAppStore: (
    selector: (s: {
      chatScrollToBottomTokens: Record<string, number>;
      clearChatPromptAnchor: (threadId: string) => void;
    }) => unknown,
  ) =>
    selector({
      chatScrollToBottomTokens: { "thread-1": scrollToBottomToken },
      clearChatPromptAnchor,
    }),
}));

vi.mock("@/renderer/state/panelResizeSignal", () => ({
  isPanelResizing: () => false,
  subscribePanelResize: () => () => undefined,
}));

function Harness({
  scrollEl,
  controlsRef,
  virtualScrollToBottom,
  initialScrollSettled = true,
  initialLayoutReady = false,
  initialScrollRevealDelayMs = 0,
  tailEntryId,
  historyLoading = false,
  onInitialScrollSettled,
  readerFollow,
}: {
  scrollEl: HTMLDivElement;
  controlsRef: React.RefObject<ChatScrollControlsHandle | null>;
  virtualScrollToBottom: () => void;
  initialScrollSettled?: boolean;
  initialLayoutReady?: boolean;
  initialScrollRevealDelayMs?: number;
  tailEntryId?: string | null;
  historyLoading?: boolean;
  onInitialScrollSettled?: () => void;
  readerFollow?: ChatReaderFollowSignal;
}) {
  const scrollRef = useRef(scrollEl);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const virtualScrollToBottomRef = useRef(virtualScrollToBottom);
  return (
    <ChatReaderFollowContext.Provider value={readerFollow ?? null}>
      <ChatScrollControls
        ref={controlsRef}
        scrollRef={scrollRef}
        contentRef={contentRef}
        layoutChangeToken={null}
        tailEntryId={tailEntryId ?? "entry-1"}
        threadId="thread-1"
        historyLoading={historyLoading}
        tailLoaderVisible={false}
        initialScrollSettled={initialScrollSettled}
        initialLayoutReady={initialLayoutReady}
        initialScrollRevealDelayMs={initialScrollRevealDelayMs}
        virtualScrollToBottomRef={virtualScrollToBottomRef}
        onInitialScrollSettled={onInitialScrollSettled ?? (() => undefined)}
      />
    </ChatReaderFollowContext.Provider>
  );
}

describe("ChatScrollControls", () => {
  beforeEach(() => {
    scrollToBottomToken = 0;
    clearChatPromptAnchor.mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("preserves a reader's scrollback when Activity reconnects a retained panel", () => {
    vi.useFakeTimers();
    let scrollTop = 800;
    const scrollEl = document.createElement("div");
    Object.defineProperties(scrollEl, {
      scrollHeight: { configurable: true, get: () => 1000 },
      clientHeight: { configurable: true, get: () => 200 },
      scrollTop: {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = Math.min(value, 800);
        },
      },
    });
    const controlsRef = createRef<ChatScrollControlsHandle>();
    const virtualScrollToBottom = vi.fn<() => void>();
    const body = (visible: boolean) => (
      <Activity mode={visible ? "visible" : "hidden"}>
        <Harness
          scrollEl={scrollEl}
          controlsRef={controlsRef}
          virtualScrollToBottom={virtualScrollToBottom}
        />
      </Activity>
    );
    const view = renderWithI18n(body(true));
    act(() => {
      vi.advanceTimersByTime(100);
      controlsRef.current?.disableStickToBottom();
      scrollTop = 400;
      fireEvent.scroll(scrollEl);
    });
    view.rerender(body(false));
    virtualScrollToBottom.mockClear();
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    view.rerender(body(true));
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(scrollTop).toBe(400);
    expect(controlsRef.current?.isStickToBottom()).toBe(false);
    expect(virtualScrollToBottom).not.toHaveBeenCalled();
  });

  it("renders into the thread's composer bubble slot when one is published", () => {
    const scrollEl = document.createElement("div");
    Object.defineProperties(scrollEl, {
      scrollHeight: { configurable: true, get: () => 1000 },
      clientHeight: { configurable: true, get: () => 200 },
      scrollTop: { configurable: true, get: () => 400, set: () => {} },
    });
    const slot = document.createElement("div");
    document.body.appendChild(slot);
    useComposerBubbleSlotStore.getState().setSlot("control", "thread-1", slot);
    try {
      const { container, getByRole } = renderWithI18n(
        <Harness
          scrollEl={scrollEl}
          controlsRef={createRef<ChatScrollControlsHandle>()}
          virtualScrollToBottom={() => {}}
        />,
      );
      const button = getByRole("button", { hidden: true });
      expect(slot).toContainElement(button);
      expect(container).not.toContainElement(button);
      // Shares the composer bubble material instead of floating over the pane.
      expect(button).toHaveClass("poracode-floating-chrome--bubble", "size-7", "rounded-full");
      expect(button).not.toHaveClass("absolute");
    } finally {
      useComposerBubbleSlotStore.getState().setSlot("control", "thread-1", null);
      slot.remove();
    }
  });

  it("keeps the same scroll button usable while it shows the history loader", () => {
    const scrollEl = document.createElement("div");
    Object.defineProperties(scrollEl, {
      scrollHeight: { configurable: true, value: 1000 },
      clientHeight: { configurable: true, value: 200 },
      scrollTop: { configurable: true, writable: true, value: 0 },
    });
    const props = {
      scrollEl,
      controlsRef: createRef<ChatScrollControlsHandle>(),
      virtualScrollToBottom: vi.fn<() => void>(),
    };
    const { getByRole, rerender } = renderWithI18n(<Harness {...props} historyLoading />);
    const button = getByRole("button", { name: "Scroll to bottom" });
    expect(button.querySelector('[data-chat-history-status="loading"]')).toBeInTheDocument();
    expect(getByRole("status")).toHaveTextContent("Loading earlier messages…");
    props.virtualScrollToBottom.mockClear();
    fireEvent.click(button);
    expect(props.virtualScrollToBottom).toHaveBeenCalled();
    rerender(<Harness {...props} />);
    expect(getByRole("button", { hidden: true })).toBe(button);
    expect(button.querySelector('[data-chat-history-status="loading"]')).toBeNull();
  });

  it("floats over the pane when no composer bubble slot exists", () => {
    const scrollEl = document.createElement("div");
    Object.defineProperties(scrollEl, {
      scrollHeight: { configurable: true, get: () => 1000 },
      clientHeight: { configurable: true, get: () => 200 },
      scrollTop: { configurable: true, get: () => 400, set: () => {} },
    });
    const { getByRole } = renderWithI18n(
      <Harness
        scrollEl={scrollEl}
        controlsRef={createRef<ChatScrollControlsHandle>()}
        virtualScrollToBottom={() => {}}
      />,
    );
    expect(getByRole("button", { hidden: true })).toHaveClass("absolute", "bottom-4", "left-1/2");
  });

  it("ignores reserved reply space but shows the button when actual content is below the viewport", () => {
    vi.useFakeTimers();
    let scrollTop = 800;
    const scrollEl = document.createElement("div");
    Object.defineProperties(scrollEl, {
      scrollHeight: { configurable: true, get: () => 1000 },
      clientHeight: { configurable: true, get: () => 200 },
      scrollTop: {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = Math.min(value, 800);
        },
      },
    });
    const controlsRef = createRef<ChatScrollControlsHandle>();
    const { getByRole } = renderWithI18n(
      <Harness
        scrollEl={scrollEl}
        controlsRef={controlsRef}
        virtualScrollToBottom={() => undefined}
      />,
    );
    const button = getByRole("button", { hidden: true });
    act(() => {
      scrollEl.dataset.chatEndSpaceSize = "400";
      controlsRef.current?.disableStickToBottom();
      controlsRef.current?.noteProgrammaticScroll(400);
      scrollTop = 400;
      fireEvent.scroll(scrollEl);
    });
    expect(button).toBeDisabled();
    expect(controlsRef.current?.isStickToBottom()).toBe(false);

    act(() => controlsRef.current?.onContentHeightChange());
    act(() => {
      vi.advanceTimersByTime(50);
    });
    expect(button).toBeDisabled();
    expect(scrollTop).toBe(400);

    act(() => {
      // Reply growth consumes the spacer without changing scrollHeight.
      scrollEl.dataset.chatEndSpaceSize = "300";
      controlsRef.current?.onContentHeightChange();
    });
    act(() => {
      vi.advanceTimersByTime(50);
    });
    expect(button).toBeEnabled();
    expect(scrollTop).toBe(400);

    act(() => {
      // A viewport/content change can make the actual tail visible again.
      scrollEl.dataset.chatEndSpaceSize = "400";
      controlsRef.current?.onContentHeightChange();
    });
    act(() => {
      vi.advanceTimersByTime(50);
    });
    expect(button).toBeDisabled();

    act(() => {
      delete scrollEl.dataset.chatEndSpaceSize;
      controlsRef.current?.onContentHeightChange();
    });
    act(() => {
      vi.advanceTimersByTime(50);
    });
    expect(button).toBeEnabled();
  });

  it.each(["button", "user end"])(
    "keeps a top-aligned prompt anchored until %s",
    (returnAction) => {
      vi.useFakeTimers();
      let scrollTop = 800;
      let scrollHeight = 1000;
      const scrollEl = document.createElement("div");
      Object.defineProperties(scrollEl, {
        scrollHeight: { configurable: true, get: () => scrollHeight },
        clientHeight: { configurable: true, get: () => 200 },
        scrollTop: {
          configurable: true,
          get: () => scrollTop,
          set: (value: number) => {
            scrollTop = Math.min(value, scrollHeight - 200);
          },
        },
      });
      const readerFollow = createChatReaderFollowSignal();
      const controlsRef = createRef<ChatScrollControlsHandle>();
      const { getByRole } = renderWithI18n(
        <Harness
          scrollEl={scrollEl}
          controlsRef={controlsRef}
          virtualScrollToBottom={() => undefined}
          readerFollow={readerFollow}
        />,
      );
      const button = getByRole("button", { hidden: true });
      act(() => {
        scrollEl.dataset.chatEndSpaceSize = "100";
        controlsRef.current?.anchorToPrompt();
        controlsRef.current?.noteProgrammaticScroll(800);
        fireEvent.scroll(scrollEl);
        controlsRef.current?.onContentHeightChange();
      });
      act(() => {
        vi.advanceTimersByTime(50);
      });
      expect(button).toBeDisabled();
      expect(controlsRef.current?.isStickToBottom()).toBe(false);
      expect(readerFollow.isFollowing()).toBe(true);

      act(() => {
        // Pointerdown can arm scroll intent without moving the transcript.
        controlsRef.current?.markUserScrollIntent();
        controlsRef.current?.disableStickToBottom();
        controlsRef.current?.onContentHeightChange();
      });
      act(() => {
        vi.advanceTimersByTime(50);
      });
      expect(controlsRef.current?.isStickToBottom()).toBe(false);

      act(() => {
        scrollEl.dataset.chatEndSpaceSize = "0";
        scrollHeight = 1400;
        controlsRef.current?.onContentHeightChange();
      });
      act(() => {
        vi.advanceTimersByTime(50);
      });
      expect(scrollTop).toBe(800);
      expect(button).toBeEnabled();
      if (returnAction === "button") {
        fireEvent.click(button);
      } else {
        act(() => {
          controlsRef.current?.markUserScrollIntent();
          scrollTop = 1200;
          fireEvent.scroll(scrollEl);
        });
      }
      expect(scrollTop).toBe(1200);
      expect(clearChatPromptAnchor).toHaveBeenCalledWith("thread-1");
      expect(controlsRef.current?.isStickToBottom()).toBe(true);
      expect(button).toBeDisabled();

      act(() => {
        // Scrolling within blank reply space does not hide any messages.
        scrollEl.dataset.chatEndSpaceSize = "400";
        controlsRef.current?.markUserScrollIntent();
        controlsRef.current?.disableStickToBottom();
        scrollTop = 1100;
        fireEvent.scroll(scrollEl);
      });
      expect(readerFollow.isFollowing()).toBe(true);
      expect(button).toBeDisabled();
    },
  );

  it.each(["button", "user end"])(
    "keeps the prompt anchor when returning to end before LegendList reports reserved space: %s",
    (returnAction) => {
      vi.useFakeTimers();
      try {
        vi.advanceTimersByTime(1_000);
        let scrollTop = 800;
        const scrollEl = document.createElement("div");
        Object.defineProperties(scrollEl, {
          scrollHeight: { configurable: true, get: () => 1000 },
          clientHeight: { configurable: true, get: () => 200 },
          scrollTop: {
            configurable: true,
            get: () => scrollTop,
            set: (value: number) => {
              scrollTop = Math.min(value, 800);
            },
          },
        });
        const readerFollow = createChatReaderFollowSignal();
        const controlsRef = createRef<ChatScrollControlsHandle>();
        const { getByRole } = renderWithI18n(
          <Harness
            scrollEl={scrollEl}
            controlsRef={controlsRef}
            virtualScrollToBottom={() => undefined}
            readerFollow={readerFollow}
          />,
        );
        const button = getByRole("button", { hidden: true });
        const triggerReturn = () => {
          if (returnAction === "button") {
            fireEvent.click(button);
          } else {
            act(() => {
              controlsRef.current?.markUserScrollIntent();
              scrollTop = 800;
              fireEvent.scroll(scrollEl);
            });
          }
        };
        act(() => {
          controlsRef.current?.anchorToPrompt();
          controlsRef.current?.markUserScrollIntent();
          scrollTop = 300;
          fireEvent.scroll(scrollEl);
        });
        expect(button).toBeEnabled();

        triggerReturn();
        expect(scrollTop).toBe(800);
        expect(clearChatPromptAnchor).not.toHaveBeenCalled();

        act(() => {
          vi.advanceTimersByTime(100);
          controlsRef.current?.markUserScrollIntent();
          scrollTop = 300;
          fireEvent.scroll(scrollEl);
        });
        scrollEl.dataset.chatEndSpaceSize = "0";
        triggerReturn();
        expect(clearChatPromptAnchor).toHaveBeenCalledWith("thread-1");
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(["with growth", "before growth"])(
    "follows the tail once the reply fills the space reserved under its prompt: %s",
    (sequence) => {
      vi.useFakeTimers();
      // Start off t=0: `performance.now() <= userScrollIntentUntil(0)` would
      // otherwise read as a recent scroll intent.
      vi.advanceTimersByTime(1_000);
      let scrollTop = 800;
      let scrollHeight = 1000;
      const scrollEl = document.createElement("div");
      Object.defineProperties(scrollEl, {
        scrollHeight: { configurable: true, get: () => scrollHeight },
        clientHeight: { configurable: true, get: () => 200 },
        scrollTop: {
          configurable: true,
          get: () => scrollTop,
          set: (value: number) => {
            scrollTop = Math.min(value, scrollHeight - 200);
          },
        },
      });
      const controlsRef = createRef<ChatScrollControlsHandle>();
      const { getByRole } = renderWithI18n(
        <Harness
          scrollEl={scrollEl}
          controlsRef={controlsRef}
          virtualScrollToBottom={() => undefined}
        />,
      );
      const button = getByRole("button", { hidden: true });
      act(() => {
        scrollEl.dataset.chatEndSpaceSize = "100";
        controlsRef.current?.anchorToPrompt();
        controlsRef.current?.noteProgrammaticScroll(800);
        fireEvent.scroll(scrollEl);
        controlsRef.current?.onContentHeightChange();
      });
      act(() => {
        vi.advanceTimersByTime(50);
      });
      expect(controlsRef.current?.isStickToBottom()).toBe(false);
      expect(scrollTop).toBe(800);
      expect(clearChatPromptAnchor).not.toHaveBeenCalled();
      expect(button).toBeDisabled();

      act(() => {
        // A transient missing attribute (before LegendList reports the new
        // prompt's space) must not clear the prompt anchor.
        delete scrollEl.dataset.chatEndSpaceSize;
        controlsRef.current?.onContentHeightChange();
      });
      act(() => {
        vi.advanceTimersByTime(50);
      });
      expect(clearChatPromptAnchor).not.toHaveBeenCalled();

      if (sequence === "before growth") {
        act(() => {
          // The reserved space empties one layout before the transcript grows.
          scrollEl.dataset.chatEndSpaceSize = "0";
          controlsRef.current?.onContentHeightChange();
        });
        act(() => {
          vi.advanceTimersByTime(50);
        });
      }
      // Only "before growth" hands the view back while the height is unchanged.
      const handedOffBeforeGrowth = sequence === "before growth";
      expect(controlsRef.current?.isStickToBottom()).toBe(handedOffBeforeGrowth);
      expect(scrollTop).toBe(800);
      expect(clearChatPromptAnchor.mock.calls).toEqual(handedOffBeforeGrowth ? [["thread-1"]] : []);

      act(() => {
        // The reply now fills the reserved space, so the prompt is no longer
        // the reader's page: hand the view back to the tail.
        scrollEl.dataset.chatEndSpaceSize = "0";
        scrollHeight = 1400;
        controlsRef.current?.onContentHeightChange();
      });
      act(() => {
        vi.advanceTimersByTime(50);
      });
      expect(scrollTop).toBe(1200);
      expect(controlsRef.current?.isStickToBottom()).toBe(true);
      expect(clearChatPromptAnchor).toHaveBeenCalledWith("thread-1");
      expect(button).toBeDisabled();

      act(() => {
        scrollHeight = 1600;
        controlsRef.current?.onContentHeightChange();
      });
      act(() => {
        vi.advanceTimersByTime(50);
      });
      expect(scrollTop).toBe(1400);
    },
  );

  it("keeps a prompt parked when no reply space was reserved", () => {
    vi.useFakeTimers();
    // Start off t=0: `performance.now() <= userScrollIntentUntil(0)` would
    // otherwise read as a recent scroll intent.
    vi.advanceTimersByTime(1_000);
    let scrollTop = 800;
    let scrollHeight = 1000;
    const scrollEl = document.createElement("div");
    Object.defineProperties(scrollEl, {
      scrollHeight: { configurable: true, get: () => scrollHeight },
      clientHeight: { configurable: true, get: () => 200 },
      scrollTop: {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = Math.min(value, scrollHeight - 200);
        },
      },
    });
    const controlsRef = createRef<ChatScrollControlsHandle>();
    renderWithI18n(
      <Harness
        scrollEl={scrollEl}
        controlsRef={controlsRef}
        virtualScrollToBottom={() => undefined}
      />,
    );
    act(() => {
      controlsRef.current?.anchorToPrompt();
      controlsRef.current?.noteProgrammaticScroll(800);
      fireEvent.scroll(scrollEl);
      controlsRef.current?.onContentHeightChange();
    });
    act(() => {
      vi.advanceTimersByTime(50);
    });
    act(() => {
      scrollHeight = 1400;
      controlsRef.current?.onContentHeightChange();
    });
    act(() => {
      vi.advanceTimersByTime(50);
    });
    expect(scrollTop).toBe(800);
    expect(controlsRef.current?.isStickToBottom()).toBe(false);
    expect(clearChatPromptAnchor).not.toHaveBeenCalled();
  });

  it("keeps a keyboard reader's place when the reply fills its space", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let now = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const animationFrames = new Map<number, FrameRequestCallback>();
    let nextAnimationFrameHandle = 0;
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      nextAnimationFrameHandle += 1;
      animationFrames.set(nextAnimationFrameHandle, callback);
      return nextAnimationFrameHandle;
    });
    vi.stubGlobal("cancelAnimationFrame", (handle: number) => {
      animationFrames.delete(handle);
    });
    let scrollTop = 800;
    let scrollHeight = 1000;
    const scrollEl = document.createElement("div");
    Object.defineProperties(scrollEl, {
      scrollHeight: { configurable: true, get: () => scrollHeight },
      clientHeight: { configurable: true, get: () => 200 },
      scrollTop: {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = Math.min(value, scrollHeight - 200);
        },
      },
    });
    const controlsRef = createRef<ChatScrollControlsHandle>();
    renderWithI18n(
      <Harness
        scrollEl={scrollEl}
        controlsRef={controlsRef}
        virtualScrollToBottom={() => undefined}
      />,
    );
    const flushPaint = () => {
      let steps = 0;
      while (animationFrames.size > 0 && steps < 10) {
        const callbacks = [...animationFrames.values()];
        animationFrames.clear();
        steps += 1;
        act(() => callbacks.forEach((callback) => callback(0)));
      }
    };
    act(() => {
      scrollEl.dataset.chatEndSpaceSize = "100";
      controlsRef.current?.anchorToPrompt();
      controlsRef.current?.noteProgrammaticScroll(800);
      fireEvent.scroll(scrollEl);
      controlsRef.current?.onContentHeightChange();
    });
    flushPaint();
    expect(scrollTop).toBe(800);
    expect(controlsRef.current?.isStickToBottom()).toBe(false);

    act(() => {
      // Keyboard navigation arms intent without a wheel/pointer takeover.
      controlsRef.current?.markUserScrollIntent();
    });
    act(() => {
      scrollEl.dataset.chatEndSpaceSize = "0";
      scrollHeight = 1400;
      controlsRef.current?.onContentHeightChange();
    });
    flushPaint();
    expect(scrollTop).toBe(800);
    expect(controlsRef.current?.isStickToBottom()).toBe(false);
    expect(clearChatPromptAnchor).not.toHaveBeenCalled();

    // Once intent expires the consumed hand-off must not yank the page later.
    now += 1_000;
    act(() => {
      scrollHeight = 1600;
      controlsRef.current?.onContentHeightChange();
    });
    flushPaint();
    expect(scrollTop).toBe(800);
    expect(controlsRef.current?.isStickToBottom()).toBe(false);
  });

  it.each([
    { name: "toward end", markTowardEnd: true, expireTowardEnd: false, expected: true },
    { name: "layout only", markTowardEnd: false, expireTowardEnd: false, expected: false },
    { name: "expired", markTowardEnd: true, expireTowardEnd: true, expected: false },
  ])(
    "resumes following on a downward wheel to the end during live layout changes: $name",
    ({ markTowardEnd, expireTowardEnd, expected }) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      let now = 1_000;
      vi.spyOn(performance, "now").mockImplementation(() => now);
      let scrollTop = 800;
      const scrollEl = document.createElement("div");
      Object.defineProperties(scrollEl, {
        scrollHeight: { configurable: true, get: () => 1000 },
        clientHeight: { configurable: true, get: () => 200 },
        scrollTop: {
          configurable: true,
          get: () => scrollTop,
          set: (value: number) => {
            scrollTop = Math.min(value, 800);
          },
        },
      });
      const readerFollow = createChatReaderFollowSignal();
      const controlsRef = createRef<ChatScrollControlsHandle>();
      renderWithI18n(
        <Harness
          scrollEl={scrollEl}
          controlsRef={controlsRef}
          virtualScrollToBottom={() => undefined}
          readerFollow={readerFollow}
        />,
      );
      act(() => {
        controlsRef.current?.markUserScrollIntent();
        scrollTop = 300;
        fireEvent.scroll(scrollEl);
      });
      expect(readerFollow.isFollowing()).toBe(false);

      // Intent has expired and streaming holds a live layout window open, so
      // only a tagged downward wheel identifies the reader returning.
      now += 1_000;
      act(() => {
        if (markTowardEnd) controlsRef.current?.markUserScrollTowardEnd();
        if (expireTowardEnd) now += 1_000;
        controlsRef.current?.beginLiveVirtualizerLayoutChange();
        scrollTop = 800;
        fireEvent.scroll(scrollEl);
      });
      expect(readerFollow.isFollowing()).toBe(expected);
      expect(controlsRef.current?.isStickToBottom()).toBe(expected);
    },
  );

  it.each(["button", "user end"])("keeps reserved reply space on %s", (returnAction) => {
    vi.useFakeTimers();
    let scrollTop = 800;
    const scrollEl = document.createElement("div");
    Object.defineProperties(scrollEl, {
      scrollHeight: { configurable: true, get: () => 1000 },
      clientHeight: { configurable: true, get: () => 200 },
      scrollTop: {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = Math.min(value, 800);
        },
      },
    });
    const readerFollow = createChatReaderFollowSignal();
    const controlsRef = createRef<ChatScrollControlsHandle>();
    const { getByRole } = renderWithI18n(
      <Harness
        scrollEl={scrollEl}
        controlsRef={controlsRef}
        virtualScrollToBottom={() => undefined}
        readerFollow={readerFollow}
      />,
    );
    act(() => {
      scrollEl.dataset.chatEndSpaceSize = "150";
      controlsRef.current?.anchorToPrompt();
      controlsRef.current?.noteProgrammaticScroll(800);
      fireEvent.scroll(scrollEl);
    });
    act(() => {
      controlsRef.current?.markUserScrollIntent();
      scrollTop = 300;
      fireEvent.scroll(scrollEl);
    });
    act(() => {
      vi.advanceTimersByTime(50);
    });
    const button = getByRole("button", { hidden: true });
    expect(readerFollow.isFollowing()).toBe(false);
    expect(button).toBeEnabled();

    if (returnAction === "button") {
      fireEvent.click(button);
    } else {
      act(() => {
        controlsRef.current?.markUserScrollIntent();
        scrollTop = 800;
        fireEvent.scroll(scrollEl);
      });
    }
    expect(scrollTop).toBe(800);
    expect(readerFollow.isFollowing()).toBe(true);
    expect(controlsRef.current?.isStickToBottom()).toBe(true);
    expect(clearChatPromptAnchor).not.toHaveBeenCalled();
    expect(button).toBeDisabled();
  });

  it("skips scrollTop writes and virtualizer reconcile when already at bottom", () => {
    const scrollEl = document.createElement("div");
    const scrollTopSetter = vi.fn<(value: number) => void>();
    Object.defineProperties(scrollEl, {
      scrollHeight: { configurable: true, get: () => 1000 },
      clientHeight: { configurable: true, get: () => 200 },
      scrollTop: {
        configurable: true,
        get: () => 800,
        set: scrollTopSetter,
      },
    });
    const virtualScrollToBottom = vi.fn<() => void>();
    const controlsRef = createRef<ChatScrollControlsHandle>();

    renderWithI18n(
      <Harness
        scrollEl={scrollEl}
        controlsRef={controlsRef}
        virtualScrollToBottom={virtualScrollToBottom}
      />,
    );

    scrollTopSetter.mockClear();
    virtualScrollToBottom.mockClear();

    act(() => {
      controlsRef.current?.onContentHeightChange();
    });

    expect(scrollTopSetter).not.toHaveBeenCalled();
    expect(virtualScrollToBottom).not.toHaveBeenCalled();
  });

  it("reports thread-open settling until a user scroll-away ends the window", () => {
    let scrollTop = 100;
    const scrollEl = document.createElement("div");
    Object.defineProperties(scrollEl, {
      scrollHeight: { configurable: true, get: () => 1000 },
      clientHeight: { configurable: true, get: () => 200 },
      scrollTop: {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = value;
        },
      },
    });
    const controlsRef = createRef<ChatScrollControlsHandle>();

    renderWithI18n(
      <Harness
        scrollEl={scrollEl}
        controlsRef={controlsRef}
        virtualScrollToBottom={() => undefined}
      />,
    );

    // The [threadId] open effect just armed the coalesce window.
    expect(controlsRef.current?.isThreadOpenSettling()).toBe(true);

    act(() => {
      controlsRef.current?.disableStickToBottom();
    });

    // A scroll-away zeroes the window so consumers stop suppressing work.
    expect(controlsRef.current?.isThreadOpenSettling()).toBe(false);
  });

  it("waits for stable geometry after measured initial history before revealing", () => {
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrame = 0;
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frames.set(++nextFrame, callback);
      return nextFrame;
    });
    vi.stubGlobal("cancelAnimationFrame", (handle: number) => frames.delete(handle));
    const scrollEl = document.createElement("div");
    let scrollHeight = 1000;
    let clientHeight = 200;
    let scrollTop = 0;
    Object.defineProperties(scrollEl, {
      scrollHeight: { configurable: true, get: () => scrollHeight },
      clientHeight: { configurable: true, get: () => clientHeight },
      scrollTop: {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = Math.max(0, Math.min(value, scrollHeight - clientHeight));
        },
      },
    });
    const flushPaint = () => {
      const callbacks = [...frames.values()];
      frames.clear();
      act(() => callbacks.forEach((callback) => callback(performance.now())));
    };
    const onInitialScrollSettled = vi.fn<() => void>();
    const reconcile = vi.fn<() => void>();
    const controlsRef = createRef<ChatScrollControlsHandle>();
    const { rerender } = renderWithI18n(
      <Harness
        scrollEl={scrollEl}
        controlsRef={controlsRef}
        virtualScrollToBottom={reconcile}
        initialScrollSettled={false}
        onInitialScrollSettled={onInitialScrollSettled}
      />,
    );
    expect(onInitialScrollSettled).not.toHaveBeenCalled();
    reconcile.mockClear();

    rerender(
      <Harness
        scrollEl={scrollEl}
        controlsRef={controlsRef}
        virtualScrollToBottom={reconcile}
        initialScrollSettled={false}
        initialLayoutReady
        onInitialScrollSettled={onInitialScrollSettled}
      />,
    );
    expect(onInitialScrollSettled).not.toHaveBeenCalled();

    clientHeight = 0;
    flushPaint();
    expect(onInitialScrollSettled).not.toHaveBeenCalled();
    clientHeight = 200;

    flushPaint();
    expect(onInitialScrollSettled).not.toHaveBeenCalled();
    expect(scrollTop).toBe(800);

    // A late virtual tail measurement can still move both content geometry and
    // the pinned offset after LegendList's first load callback.
    scrollHeight = 1200;
    scrollTop = 500;
    flushPaint();
    expect(onInitialScrollSettled).not.toHaveBeenCalled();
    expect(scrollTop).toBe(1000);

    // A non-live measurement signal alone also restarts the frame comparison.
    act(() => controlsRef.current?.beginVirtualizerLayoutChange());
    flushPaint();
    expect(onInitialScrollSettled).not.toHaveBeenCalled();
    expect(scrollTop).toBe(1000);

    act(() => controlsRef.current?.beginLiveVirtualizerLayoutChange());
    flushPaint();
    expect(onInitialScrollSettled).toHaveBeenCalledOnce();
    expect(scrollTop).toBe(1000);
    expect(reconcile).not.toHaveBeenCalled();

    rerender(
      <Harness
        scrollEl={scrollEl}
        controlsRef={controlsRef}
        virtualScrollToBottom={reconcile}
        initialScrollSettled
        initialLayoutReady
        onInitialScrollSettled={onInitialScrollSettled}
      />,
    );
    flushPaint();
    expect(reconcile).not.toHaveBeenCalled();
    expect(onInitialScrollSettled).toHaveBeenCalledOnce();
    expect(scrollTop).toBe(1000);
  });

  it("reveals the reader's position when they take over during the measured settle", () => {
    const animationFrames = new Map<number, FrameRequestCallback>();
    let nextAnimationFrameHandle = 0;
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      nextAnimationFrameHandle += 1;
      animationFrames.set(nextAnimationFrameHandle, callback);
      return nextAnimationFrameHandle;
    });
    vi.stubGlobal("cancelAnimationFrame", (handle: number) => {
      animationFrames.delete(handle);
    });
    const scrollEl = document.createElement("div");
    Object.defineProperties(scrollEl, {
      scrollHeight: { configurable: true, get: () => 1000 },
      clientHeight: { configurable: true, get: () => 200 },
      scrollTop: { configurable: true, writable: true, value: 0 },
    });
    const onInitialScrollSettled = vi.fn<() => void>();
    const virtualScrollToBottom = vi.fn<() => void>();
    const controlsRef = createRef<ChatScrollControlsHandle>();

    renderWithI18n(
      <Harness
        scrollEl={scrollEl}
        controlsRef={controlsRef}
        virtualScrollToBottom={virtualScrollToBottom}
        initialScrollSettled={false}
        initialLayoutReady
        onInitialScrollSettled={onInitialScrollSettled}
      />,
    );

    virtualScrollToBottom.mockClear();
    expect(onInitialScrollSettled).not.toHaveBeenCalled();
    act(() => {
      controlsRef.current?.markUserScrollIntent();
      controlsRef.current?.disableStickToBottom();
      scrollEl.scrollTop = 230;
    });
    act(() => {
      const callbacks = [...animationFrames.values()];
      animationFrames.clear();
      callbacks.forEach((callback) => callback(0));
    });
    expect(onInitialScrollSettled).toHaveBeenCalledOnce();
    expect(scrollEl.scrollTop).toBe(230);
    expect(virtualScrollToBottom).not.toHaveBeenCalled();
  });

  it("keeps the fixed fallback hidden until geometry stops changing across frames", () => {
    const animationFrames = new Map<number, FrameRequestCallback>();
    let nextAnimationFrameHandle = 0;
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      nextAnimationFrameHandle += 1;
      animationFrames.set(nextAnimationFrameHandle, callback);
      return nextAnimationFrameHandle;
    });
    vi.stubGlobal("cancelAnimationFrame", (handle: number) => {
      animationFrames.delete(handle);
    });
    let scrollHeight = 1000;
    let clientHeight = 200;
    let scrollTop = 0;
    const scrollEl = document.createElement("div");
    Object.defineProperties(scrollEl, {
      scrollHeight: { configurable: true, get: () => scrollHeight },
      clientHeight: { configurable: true, get: () => clientHeight },
      scrollTop: {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = Math.max(0, Math.min(value, scrollHeight - clientHeight));
        },
      },
    });
    const onInitialScrollSettled = vi.fn<() => void>();
    const virtualScrollToBottom = vi.fn<() => void>();

    renderWithI18n(
      <Harness
        scrollEl={scrollEl}
        controlsRef={createRef<ChatScrollControlsHandle>()}
        virtualScrollToBottom={virtualScrollToBottom}
        initialScrollSettled={false}
        onInitialScrollSettled={onInitialScrollSettled}
      />,
    );

    const flushPaint = () => {
      const callbacks = [...animationFrames.values()];
      animationFrames.clear();
      act(() => callbacks.forEach((callback) => callback(0)));
    };
    // Every pre-reveal fallback pass reconciles the virtualizer. The first
    // pass that does not is the shared final geometry check's baseline frame.
    let sawGeometryBaseline = false;
    for (let frame = 0; frame < 8 && !sawGeometryBaseline; frame += 1) {
      const reconcilesBeforeFlush = virtualScrollToBottom.mock.calls.length;
      flushPaint();
      sawGeometryBaseline = virtualScrollToBottom.mock.calls.length === reconcilesBeforeFlush;
    }
    expect(sawGeometryBaseline).toBe(true);
    expect(onInitialScrollSettled).not.toHaveBeenCalled();
    expect(scrollTop).toBe(800);

    // Rows that finish positioning after that first check move both the tail
    // height and the offset. The next frame re-pins but must still stay hidden.
    scrollHeight = 1400;
    scrollTop = 620;
    flushPaint();
    expect(onInitialScrollSettled).not.toHaveBeenCalled();
    expect(scrollTop).toBe(1200);

    flushPaint();
    expect(onInitialScrollSettled).toHaveBeenCalledOnce();
    expect(scrollTop).toBe(1200);

    const reconcilesAtReveal = virtualScrollToBottom.mock.calls.length;
    flushPaint();
    expect(virtualScrollToBottom).toHaveBeenCalledTimes(reconcilesAtReveal);
  });

  it("reveals the initial transcript if startup animation frames never run", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.stubGlobal("requestAnimationFrame", () => 1);
    vi.stubGlobal("cancelAnimationFrame", () => undefined);
    let scrollTop = 0;
    const scrollEl = document.createElement("div");
    Object.defineProperties(scrollEl, {
      scrollHeight: { configurable: true, get: () => 1000 },
      clientHeight: { configurable: true, get: () => 200 },
      scrollTop: {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = value;
        },
      },
    });
    const onInitialScrollSettled = vi.fn<() => void>();
    const virtualScrollToBottom = vi.fn<() => void>();

    renderWithI18n(
      <Harness
        scrollEl={scrollEl}
        controlsRef={createRef<ChatScrollControlsHandle>()}
        virtualScrollToBottom={virtualScrollToBottom}
        initialScrollSettled={false}
        onInitialScrollSettled={onInitialScrollSettled}
      />,
    );

    act(() => {
      vi.advanceTimersByTime(999);
    });
    expect(onInitialScrollSettled).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(virtualScrollToBottom).toHaveBeenCalled();
    expect(scrollTop).toBe(1000);
    expect(onInitialScrollSettled).toHaveBeenCalledOnce();
  });

  it("waits for an opt-in delay after virtualizer settle before revealing", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let now = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const animationFrames = new Map<number, FrameRequestCallback>();
    let nextAnimationFrameHandle = 0;
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      nextAnimationFrameHandle += 1;
      animationFrames.set(nextAnimationFrameHandle, callback);
      return nextAnimationFrameHandle;
    });
    vi.stubGlobal("cancelAnimationFrame", (handle: number) => {
      animationFrames.delete(handle);
    });
    let scrollTop = 800;
    const scrollEl = document.createElement("div");
    Object.defineProperties(scrollEl, {
      scrollHeight: { configurable: true, get: () => 1000 },
      clientHeight: { configurable: true, get: () => 200 },
      scrollTop: {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = value;
        },
      },
    });
    const onInitialScrollSettled = vi.fn<() => void>();
    const controlsRef = createRef<ChatScrollControlsHandle>();
    const virtualScrollToBottom = vi.fn<() => void>();

    const view = renderWithI18n(
      <Harness
        scrollEl={scrollEl}
        controlsRef={controlsRef}
        virtualScrollToBottom={virtualScrollToBottom}
        initialScrollSettled={false}
        initialScrollRevealDelayMs={50}
        initialLayoutReady
        onInitialScrollSettled={onInitialScrollSettled}
      />,
    );

    const flushPaint = () => {
      const callbacks = [...animationFrames.values()];
      animationFrames.clear();
      act(() => callbacks.forEach((callback) => callback(0)));
    };
    flushPaint();
    flushPaint();
    flushPaint();
    flushPaint();

    // A late LegendList anchor adjustment moves upward while the transcript
    // is hidden. The mobile reveal must not mistake its anti-drag holdoff for
    // real user intent and strand the viewport here.
    scrollTop = 400;
    fireEvent.scroll(scrollEl);

    // Another measurement 100ms later extends the virtualizer deadline. The
    // original timeout must wake without revealing and follow the new one.
    now = 1_100;
    act(() => controlsRef.current?.beginVirtualizerLayoutChange());

    expect(onInitialScrollSettled).not.toHaveBeenCalled();
    now = 1_299;
    act(() => {
      vi.advanceTimersByTime(299);
    });
    expect(onInitialScrollSettled).not.toHaveBeenCalled();
    expect(scrollTop).toBe(400);
    now = 1_300;
    act(() => {
      vi.advanceTimersByTime(1);
    });
    // The late measurement moved settle+50ms to t=1400.
    expect(onInitialScrollSettled).not.toHaveBeenCalled();
    now = 1_399;
    act(() => {
      vi.advanceTimersByTime(99);
    });
    expect(onInitialScrollSettled).not.toHaveBeenCalled();
    now = 1_400;
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(onInitialScrollSettled).toHaveBeenCalledOnce();
    expect(scrollTop).toBe(1000);

    virtualScrollToBottom.mockClear();
    view.rerender(
      <Harness
        scrollEl={scrollEl}
        controlsRef={controlsRef}
        virtualScrollToBottom={virtualScrollToBottom}
        initialScrollSettled
        initialScrollRevealDelayMs={50}
        onInitialScrollSettled={onInitialScrollSettled}
      />,
    );
    expect(virtualScrollToBottom).not.toHaveBeenCalled();
  });

  it("does not extend the initial reveal wait for live layout changes", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let now = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const animationFrames = new Map<number, FrameRequestCallback>();
    let nextAnimationFrameHandle = 0;
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      nextAnimationFrameHandle += 1;
      animationFrames.set(nextAnimationFrameHandle, callback);
      return nextAnimationFrameHandle;
    });
    vi.stubGlobal("cancelAnimationFrame", (handle: number) => {
      animationFrames.delete(handle);
    });
    let scrollTop = 800;
    const scrollEl = document.createElement("div");
    Object.defineProperties(scrollEl, {
      scrollHeight: { configurable: true, get: () => 1000 },
      clientHeight: { configurable: true, get: () => 200 },
      scrollTop: {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = value;
        },
      },
    });
    const onInitialScrollSettled = vi.fn<() => void>();
    const controlsRef = createRef<ChatScrollControlsHandle>();
    const virtualScrollToBottom = vi.fn<() => void>();

    renderWithI18n(
      <Harness
        scrollEl={scrollEl}
        controlsRef={controlsRef}
        virtualScrollToBottom={virtualScrollToBottom}
        initialScrollSettled={false}
        initialScrollRevealDelayMs={50}
        onInitialScrollSettled={onInitialScrollSettled}
      />,
    );

    const flushPaint = () => {
      const callbacks = [...animationFrames.values()];
      animationFrames.clear();
      act(() => callbacks.forEach((callback) => callback(0)));
    };
    flushPaint();
    flushPaint();
    flushPaint();
    flushPaint();

    // A streaming row grows before the initial settle completes. It still arms
    // the general layout guard, but the original t=1300 reveal remains fixed.
    now = 1_100;
    act(() => {
      controlsRef.current?.beginLiveVirtualizerLayoutChange();
    });

    now = 1_299;
    act(() => {
      vi.advanceTimersByTime(299);
    });
    expect(onInitialScrollSettled).not.toHaveBeenCalled();

    now = 1_300;
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(onInitialScrollSettled).toHaveBeenCalledOnce();
    expect(scrollTop).toBe(1000);
  });

  it("pins streaming content growth synchronously without waiting for LegendList", () => {
    let scrollHeight = 1000;
    let scrollTop = 800;
    const scrollEl = document.createElement("div");
    Object.defineProperties(scrollEl, {
      scrollHeight: { configurable: true, get: () => scrollHeight },
      clientHeight: { configurable: true, get: () => 200 },
      scrollTop: {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = value;
        },
      },
    });
    const virtualScrollToBottom = vi.fn<() => void>();
    const controlsRef = createRef<ChatScrollControlsHandle>();

    renderWithI18n(
      <Harness
        scrollEl={scrollEl}
        controlsRef={controlsRef}
        virtualScrollToBottom={virtualScrollToBottom}
      />,
    );

    // Opening/reconciling the virtualized list still delegates to LegendList.
    expect(virtualScrollToBottom).toHaveBeenCalled();
    virtualScrollToBottom.mockClear();

    // The live row grows before LegendList's async scrollToEnd can settle.
    scrollHeight = 1025;
    act(() => {
      controlsRef.current?.onContentHeightChange();
    });

    expect(virtualScrollToBottom).not.toHaveBeenCalled();
    expect(scrollTop).toBe(1025);
  });

  it("keeps following the tail when composer edits resize the viewport", () => {
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    let resizeCallback: ResizeObserverCallback | null = null;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: ResizeObserverCallback) {
          resizeCallback = callback;
        }
        observe() {}
        disconnect() {}
      },
    );
    // Finish the normal open settle before exercising the synchronous resize
    // path; a pending settle pin would mask this regression.
    const animationFrames = new Map<number, FrameRequestCallback>();
    let nextAnimationFrameHandle = 0;
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      nextAnimationFrameHandle += 1;
      animationFrames.set(nextAnimationFrameHandle, callback);
      return nextAnimationFrameHandle;
    });
    vi.stubGlobal("cancelAnimationFrame", (handle: number) => {
      animationFrames.delete(handle);
    });

    const scrollHeight = 1000;
    let clientHeight = 200;
    let scrollTop = 800;
    const scrollEl = document.createElement("div");
    Object.defineProperties(scrollEl, {
      scrollHeight: { configurable: true, get: () => scrollHeight },
      clientHeight: { configurable: true, get: () => clientHeight },
      scrollTop: {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = Math.min(value, scrollHeight - clientHeight);
        },
      },
    });

    renderWithI18n(
      <Harness
        scrollEl={scrollEl}
        controlsRef={createRef<ChatScrollControlsHandle>()}
        virtualScrollToBottom={() => undefined}
      />,
    );

    while (animationFrames.size > 0) {
      const callbacks = [...animationFrames.values()];
      animationFrames.clear();
      act(() => callbacks.forEach((callback) => callback(0)));
    }
    now = 1000;

    act(() => {
      // Chromium/LegendList can adjust scrollTop before ResizeObserver reports
      // the viewport shrink caused by a taller composer.
      clientHeight = 160;
      scrollTop = 760;
      scrollEl.dispatchEvent(new Event("scroll"));
      const callback = resizeCallback as ResizeObserverCallback | null;
      callback?.([{ target: scrollEl } as unknown as ResizeObserverEntry], {} as ResizeObserver);
    });

    expect(scrollTop).toBe(840);

    while (animationFrames.size > 0) {
      const callbacks = [...animationFrames.values()];
      animationFrames.clear();
      act(() => callbacks.forEach((callback) => callback(0)));
    }

    act(() => {
      // Removing a line grows the chat viewport. LegendList can adjust its
      // visible-content anchor before ResizeObserver reports that inverse
      // composer resize, so the previous at-bottom cache must not suppress
      // the corrective pin.
      clientHeight = 200;
      scrollTop = 760;
      scrollEl.dispatchEvent(new Event("scroll"));
      const callback = resizeCallback as ResizeObserverCallback | null;
      callback?.([{ target: scrollEl } as unknown as ResizeObserverEntry], {} as ResizeObserver);
    });

    while (animationFrames.size > 0) {
      const callbacks = [...animationFrames.values()];
      animationFrames.clear();
      act(() => callbacks.forEach((callback) => callback(0)));
    }

    expect(scrollTop).toBe(800);
  });

  it("keeps sticky while LegendList adjusts its anchor before scrollHeight changes", () => {
    let now = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    let scrollHeight = 1000;
    let scrollTop = 800;
    const scrollEl = document.createElement("div");
    Object.defineProperties(scrollEl, {
      scrollHeight: { configurable: true, get: () => scrollHeight },
      clientHeight: { configurable: true, get: () => 200 },
      scrollTop: {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = value;
        },
      },
    });
    const controlsRef = createRef<ChatScrollControlsHandle>();

    renderWithI18n(
      <Harness
        scrollEl={scrollEl}
        controlsRef={controlsRef}
        virtualScrollToBottom={() => undefined}
      />,
    );

    act(() => {
      controlsRef.current?.beginVirtualizerLayoutChange();
      // Visible-content anchoring moves first; the matching height update is
      // not observable until LegendList completes its measurement pass.
      scrollTop = 500;
      fireEvent.scroll(scrollEl);
    });

    expect(controlsRef.current?.isStickToBottom()).toBe(true);

    // The untagged upward move could equally be a native scrollbar-thumb drag
    // (no pointer events), so pins pause for a short holdoff before the next
    // content-growth pin reattaches the transcript.
    scrollHeight = 1200;
    act(() => controlsRef.current?.onContentHeightChange());
    expect(scrollTop).toBe(500);

    now += 149;
    act(() => controlsRef.current?.onContentHeightChange());
    expect(scrollTop).toBe(500);

    now += 1;
    act(() => controlsRef.current?.onContentHeightChange());
    expect(scrollTop).toBe(1200);
  });

  it("re-pins an automatic tool-group collapse immediately on touch-first devices", () => {
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query) =>
        ({
          matches: query === "(hover: none) and (pointer: coarse)",
          media: query,
          onchange: null,
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
          addListener: () => undefined,
          removeListener: () => undefined,
          dispatchEvent: () => false,
        }) as MediaQueryList,
    );
    let scrollHeight = 1400;
    let scrollTop = 1200;
    const scrollEl = document.createElement("div");
    Object.defineProperties(scrollEl, {
      scrollHeight: { configurable: true, get: () => scrollHeight },
      clientHeight: { configurable: true, get: () => 200 },
      scrollTop: {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = Math.min(value, scrollHeight - 200);
        },
      },
    });
    const controlsRef = createRef<ChatScrollControlsHandle>();

    renderWithI18n(
      <Harness
        scrollEl={scrollEl}
        controlsRef={controlsRef}
        virtualScrollToBottom={() => undefined}
      />,
    );

    act(() => {
      // When the next assistant item arrives, the live tool group automatically
      // collapses. Its row shrinks before the post-commit height notification,
      // and LegendList's visible-content compensation rewrites scrollTop.
      scrollHeight = 1000;
      scrollTop = 500;
      fireEvent.scroll(scrollEl);
    });

    expect(scrollTop).toBe(800);
    expect(controlsRef.current?.isStickToBottom()).toBe(true);
  });

  it("re-pins after the submitted message is appended", async () => {
    let scrollHeight = 1000;
    let scrollTop = 800;
    const scrollEl = document.createElement("div");
    Object.defineProperties(scrollEl, {
      scrollHeight: { configurable: true, get: () => scrollHeight },
      clientHeight: { configurable: true, get: () => 200 },
      scrollTop: {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = Math.max(0, Math.min(value, scrollHeight - 200));
        },
      },
    });
    const controlsRef = createRef<ChatScrollControlsHandle>();
    const virtualScrollToBottom = vi.fn<() => void>();
    let tailEntryId = "entry-1";
    const renderHarness = () => (
      <Harness
        scrollEl={scrollEl}
        controlsRef={controlsRef}
        virtualScrollToBottom={virtualScrollToBottom}
        tailEntryId={tailEntryId}
      />
    );
    const { rerender } = renderWithI18n(renderHarness());

    act(() => {
      controlsRef.current?.markUserScrollIntent();
      controlsRef.current?.disableStickToBottom();
      scrollTop = 400;
    });

    scrollToBottomToken += 1;
    rerender(renderHarness());

    expect(virtualScrollToBottom).toHaveBeenCalled();
    expect(scrollTop).toBe(800);
    expect(controlsRef.current?.isStickToBottom()).toBe(true);

    virtualScrollToBottom.mockClear();
    scrollHeight = 1200;
    tailEntryId = "submitted-entry";
    rerender(renderHarness());

    // With no content observer attached, the structural fallback still follows
    // the optimistic row that mounted after the explicit submission signal.
    await act(async () => {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    });
    expect(virtualScrollToBottom).not.toHaveBeenCalled();
    expect(scrollTop).toBe(1000);
    expect(controlsRef.current?.isStickToBottom()).toBe(true);
  });

  it("preserves manual scrollback when the tail changes without a submission", () => {
    let scrollHeight = 1000;
    let scrollTop = 800;
    let tailEntryId = "entry-1";
    const scrollEl = document.createElement("div");
    Object.defineProperties(scrollEl, {
      scrollHeight: { configurable: true, get: () => scrollHeight },
      clientHeight: { configurable: true, get: () => 200 },
      scrollTop: {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = value;
        },
      },
    });
    const controlsRef = createRef<ChatScrollControlsHandle>();
    const renderHarness = () => (
      <Harness
        scrollEl={scrollEl}
        controlsRef={controlsRef}
        virtualScrollToBottom={() => undefined}
        tailEntryId={tailEntryId}
      />
    );
    const { rerender } = renderWithI18n(renderHarness());

    act(() => {
      controlsRef.current?.markUserScrollIntent();
      controlsRef.current?.disableStickToBottom();
      scrollTop = 400;
    });

    scrollHeight = 1200;
    tailEntryId = "new-agent-entry";
    rerender(renderHarness());

    expect(scrollTop).toBe(400);
    expect(controlsRef.current?.isStickToBottom()).toBe(false);
  });

  it("scrolls on the first button press during the scroll-away intent window", () => {
    let scrollTop = 800;
    const scrollEl = document.createElement("div");
    Object.defineProperties(scrollEl, {
      scrollHeight: { configurable: true, get: () => 1000 },
      clientHeight: { configurable: true, get: () => 200 },
      scrollTop: {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = value;
        },
      },
    });
    const controlsRef = createRef<ChatScrollControlsHandle>();
    const virtualScrollToBottom = vi.fn<() => void>();
    const { getByRole, queryByRole } = renderWithI18n(
      <Harness
        scrollEl={scrollEl}
        controlsRef={controlsRef}
        virtualScrollToBottom={virtualScrollToBottom}
      />,
    );

    expect(queryByRole("button", { name: "Scroll to bottom" })).toBeNull();
    const hiddenButton = getByRole("button", { hidden: true });
    expect(hiddenButton).toBeDisabled();

    virtualScrollToBottom.mockClear();
    act(() => {
      controlsRef.current?.markUserScrollIntent();
      controlsRef.current?.disableStickToBottom();
      scrollTop = 400;
      fireEvent.scroll(scrollEl);
    });

    const visibleButton = getByRole("button", { name: "Scroll to bottom" });
    expect(visibleButton).toBeEnabled();
    expect(visibleButton).toHaveAttribute("tabindex", "0");
    fireEvent.click(visibleButton);

    expect(virtualScrollToBottom).toHaveBeenCalledOnce();
    expect(scrollTop).toBe(1000);
    expect(controlsRef.current?.isStickToBottom()).toBe(true);
  });

  it.each(["button", "user end", "submission"])(
    "publishes confirmed reader intent and releases it on %s before reconciling the tail",
    (returnAction) => {
      let now = 1_000;
      vi.spyOn(performance, "now").mockImplementation(() => now);
      let scrollHeight = 1_000;
      let scrollTop = 800;
      const scrollEl = document.createElement("div");
      Object.defineProperties(scrollEl, {
        scrollHeight: { configurable: true, get: () => scrollHeight },
        clientHeight: { configurable: true, get: () => 200 },
        scrollTop: {
          configurable: true,
          get: () => scrollTop,
          set: (value: number) => {
            scrollTop = value;
          },
        },
      });
      const readerFollow = createChatReaderFollowSignal();
      const controlsRef = createRef<ChatScrollControlsHandle>();
      const virtualScrollToBottom = vi.fn<() => void>(() => {
        expect(readerFollow.isFollowing()).toBe(true);
      });
      const renderHarness = () => (
        <Harness
          scrollEl={scrollEl}
          controlsRef={controlsRef}
          virtualScrollToBottom={virtualScrollToBottom}
          readerFollow={readerFollow}
        />
      );
      const { rerender, getByRole } = renderWithI18n(renderHarness());
      act(() => {
        // A library-only compensation must not establish reader intent.
        controlsRef.current?.beginVirtualizerLayoutChange();
        scrollTop = 700;
        fireEvent.scroll(scrollEl);
      });
      expect(readerFollow.isFollowing()).toBe(true);
      now = 2_000;
      act(() => {
        // Pointer/wheel arming alone also must not freeze a body.
        controlsRef.current?.markUserScrollIntent();
        controlsRef.current?.disableStickToBottom();
      });
      expect(readerFollow.isFollowing()).toBe(true);
      act(() => {
        scrollTop = 400;
        fireEvent.scroll(scrollEl);
      });
      expect(readerFollow.isFollowing()).toBe(false);
      act(() => {
        // Resize can make the old reader page physically reach the bottom;
        // only an explicit return should release its detached text.
        scrollHeight = 600;
        controlsRef.current?.onContentHeightChange();
      });
      expect(readerFollow.isFollowing()).toBe(false);
      expect(controlsRef.current?.isStickToBottom()).toBe(false);
      const returnButton = getByRole("button", { name: "Scroll to bottom" });
      expect(returnButton).toBeEnabled();
      virtualScrollToBottom.mockClear();
      if (returnAction === "button") {
        fireEvent.click(returnButton);
      } else if (returnAction === "user end") {
        act(() => {
          scrollTop = 500;
          fireEvent.scroll(scrollEl);
        });
      } else {
        scrollToBottomToken += 1;
        rerender(renderHarness());
      }
      expect(readerFollow.isFollowing()).toBe(true);
      expect(controlsRef.current?.isStickToBottom()).toBe(true);
      expect(virtualScrollToBottom).toHaveBeenCalledOnce();
    },
  );

  it("reasserts an explicit bottom pin after the virtualizer settles short", async () => {
    let scrollTop = 800;
    const scrollEl = document.createElement("div");
    Object.defineProperties(scrollEl, {
      scrollHeight: { configurable: true, get: () => 1000 },
      clientHeight: { configurable: true, get: () => 200 },
      scrollTop: {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = value;
        },
      },
    });
    const controlsRef = createRef<ChatScrollControlsHandle>();
    const virtualScrollToBottom = vi.fn<() => void>(() => {
      requestAnimationFrame(() => {
        // LegendList's measured end excludes its trailing row gap, so its
        // deferred update can overwrite the direct scrollHeight pin.
        scrollTop = 775;
        fireEvent.scroll(scrollEl);
      });
    });
    const { getByRole } = renderWithI18n(
      <Harness
        scrollEl={scrollEl}
        controlsRef={controlsRef}
        virtualScrollToBottom={virtualScrollToBottom}
      />,
    );

    virtualScrollToBottom.mockClear();
    act(() => {
      controlsRef.current?.markUserScrollIntent();
      controlsRef.current?.disableStickToBottom();
      scrollTop = 400;
      fireEvent.scroll(scrollEl);
    });

    fireEvent.click(getByRole("button", { name: "Scroll to bottom" }));

    expect(virtualScrollToBottom).toHaveBeenCalledOnce();
    expect(scrollTop).toBe(1000);

    await act(async () => {
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      });
    });

    expect(scrollTop).toBe(1000);
    expect(controlsRef.current?.isStickToBottom()).toBe(true);
  });

  it("re-pins when content grows after an open pin even if the at-bottom cache is warm", async () => {
    // Regression: the open-storm at-bottom time cache used to short-circuit even
    // when scrollHeight grew, so newly opened chats stayed mid-transcript.
    let scrollHeight = 400;
    let scrollTop = 200;
    const scrollEl = document.createElement("div");
    Object.defineProperties(scrollEl, {
      scrollHeight: { configurable: true, get: () => scrollHeight },
      clientHeight: { configurable: true, get: () => 200 },
      scrollTop: {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = value;
        },
      },
    });
    const virtualScrollToBottom = vi.fn<() => void>();
    const controlsRef = createRef<ChatScrollControlsHandle>();

    renderWithI18n(
      <Harness
        scrollEl={scrollEl}
        controlsRef={controlsRef}
        virtualScrollToBottom={virtualScrollToBottom}
      />,
    );

    // Mount open path delegates the short estimated-height pin to LegendList.
    expect(virtualScrollToBottom).toHaveBeenCalled();
    virtualScrollToBottom.mockClear();

    // Virtualizer measures taller rows; leave scrollTop where the short pin left it.
    scrollHeight = 1200;
    scrollTop = 200;

    // Open-storm layout sync is coalesced onto rAF — flush it.
    act(() => {
      controlsRef.current?.onContentHeightChange();
    });
    await act(async () => {
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => resolve());
      });
    });

    expect(virtualScrollToBottom).toHaveBeenCalled();
    expect(scrollTop).toBe(1200);
  });

  it("re-pins when content shrinks while sticky (tool collapse)", async () => {
    // Regression: collapsing a tool while at the bottom shrank scrollHeight;
    // shouldSkip treated the transient geometry as still-at-bottom and skipped
    // the pin write, leaving the transcript above the bottom.
    let scrollHeight = 1000;
    let scrollTop = 800;
    const scrollEl = document.createElement("div");
    Object.defineProperties(scrollEl, {
      scrollHeight: { configurable: true, get: () => scrollHeight },
      clientHeight: { configurable: true, get: () => 200 },
      scrollTop: {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = value;
        },
      },
    });
    const virtualScrollToBottom = vi.fn<() => void>();
    const controlsRef = createRef<ChatScrollControlsHandle>();

    renderWithI18n(
      <Harness
        scrollEl={scrollEl}
        controlsRef={controlsRef}
        virtualScrollToBottom={virtualScrollToBottom}
      />,
    );

    // Mount delegates the tall-content pin to LegendList.
    expect(virtualScrollToBottom).toHaveBeenCalled();
    virtualScrollToBottom.mockClear();

    // Tool collapse: content shrinks; scrollTop left where it was (or partially
    // compensated), so we are no longer at the new bottom without a pin write.
    scrollHeight = 700;
    scrollTop = 600;

    act(() => {
      controlsRef.current?.onContentHeightChange();
    });
    // Layout sync may still be coalesced inside the open-storm window.
    await act(async () => {
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => resolve());
      });
    });

    expect(virtualScrollToBottom).toHaveBeenCalled();
    expect(scrollTop).toBe(700);
  });

  it("cancels pending pins and the delayed reveal on unmount", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let now = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const animationFrames = new Map<number, FrameRequestCallback>();
    let nextAnimationFrameHandle = 0;
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      nextAnimationFrameHandle += 1;
      animationFrames.set(nextAnimationFrameHandle, callback);
      return nextAnimationFrameHandle;
    });
    vi.stubGlobal("cancelAnimationFrame", (handle: number) => {
      animationFrames.delete(handle);
    });
    let scrollTop = 800;
    const scrollEl = document.createElement("div");
    Object.defineProperties(scrollEl, {
      scrollHeight: { configurable: true, get: () => 1000 },
      clientHeight: { configurable: true, get: () => 200 },
      scrollTop: {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = value;
        },
      },
    });
    const onInitialScrollSettled = vi.fn<() => void>();

    const view = renderWithI18n(
      <Harness
        scrollEl={scrollEl}
        controlsRef={createRef<ChatScrollControlsHandle>()}
        virtualScrollToBottom={() => undefined}
        initialScrollSettled={false}
        initialScrollRevealDelayMs={50}
        onInitialScrollSettled={onInitialScrollSettled}
      />,
    );

    // Unmount before the pending pin frame fires. Every scheduled frame and
    // timer must be gone so no post-teardown settle can be rescheduled.
    view.unmount();
    expect(animationFrames.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    // Flush the way a live rAF loop would: a surviving pin frame would call
    // scheduleInitialScrollSettle and arm fresh frames plus a reveal timeout.
    let steps = 0;
    while (animationFrames.size > 0 && steps < 10) {
      const callbacks = [...animationFrames.values()];
      animationFrames.clear();
      steps += 1;
      act(() => callbacks.forEach((callback) => callback(0)));
      act(() => {
        vi.advanceTimersByTime(500);
      });
      now += 500;
    }
    act(() => {
      vi.advanceTimersByTime(5_000);
    });

    expect(onInitialScrollSettled).not.toHaveBeenCalled();
    expect(animationFrames.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
