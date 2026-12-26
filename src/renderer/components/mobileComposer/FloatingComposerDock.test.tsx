// @vitest-environment jsdom
import { act, createEvent, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Button } from "@heroui/react";
import { useState } from "react";
import { createPortal } from "react-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useRealAnimationFrames } from "@/renderer/testUtils/realAnimationFrames";
import { FloatingComposerDock } from "./FloatingComposerDock";
import { suppressNextGhostTap } from "./suppressGhostTap";
import { resetComposerKeyboardMemoryForTests } from "./useComposerKeyboard";

const keyboardMock = vi.hoisted(() => ({ offset: 0 }));
const scrollLockMock = vi.hoisted(() => ({
  focusWithoutScroll: vi.fn<(element: HTMLElement | null | undefined) => void>((element) =>
    element?.focus(),
  ),
  lockComposeScroll: vi.fn<(source?: HTMLElement | null) => void>(),
  unlockComposeScroll: vi.fn<() => void>(),
}));
const originalResizeObserver = globalThis.ResizeObserver;

vi.mock("./useKeyboardOffset", () => ({
  useKeyboardGeometry: () => ({
    liftOffset: keyboardMock.offset,
    visibilityOffset: keyboardMock.offset,
  }),
  useKeyboardOffset: () => keyboardMock.offset,
  useKeyboardVisibilityOffset: () => keyboardMock.offset,
}));

vi.mock("./composeScrollLock", () => scrollLockMock);

function installVisualViewport(): () => void {
  const original = window.visualViewport;
  Object.defineProperty(window, "visualViewport", {
    configurable: true,
    value: {
      height: 500,
      offsetTop: 0,
      pageTop: 0,
      scale: 1,
      addEventListener:
        vi.fn<
          (
            type: string,
            listener: EventListenerOrEventListenerObject,
            options?: boolean | AddEventListenerOptions,
          ) => void
        >(),
      removeEventListener:
        vi.fn<
          (
            type: string,
            listener: EventListenerOrEventListenerObject,
            options?: boolean | EventListenerOptions,
          ) => void
        >(),
    },
  });
  return () => {
    if (original) {
      Object.defineProperty(window, "visualViewport", { configurable: true, value: original });
    } else {
      Reflect.deleteProperty(window, "visualViewport");
    }
  };
}

async function waitForTwoFrames(): Promise<void> {
  await new Promise<void>((resolve) => {
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => resolve());
    });
  });
}

async function waitForOneFrame(): Promise<void> {
  await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
}

function ControlledDockHarness(props: { collapseContentSwapMs?: number }) {
  const [expanded, setExpanded] = useState(false);

  return (
    <FloatingComposerDock
      keyboardKey="thread-1"
      expanded={expanded}
      focusOnExpand
      scrimLabel="Close composer"
      collapsedTapLabel="Open composer"
      onExpandedChange={setExpanded}
      {...(props.collapseContentSwapMs !== undefined
        ? { collapseContentSwapMs: props.collapseContentSwapMs }
        : {})}
    >
      <div data-composer-input-anchor="">
        <div
          role="textbox"
          tabIndex={0}
          contentEditable
          suppressContentEditableWarning
          aria-label="Composer input"
        />
      </div>
    </FloatingComposerDock>
  );
}

function FocusLossHarness(props: { collapseOnFocusLoss?: boolean }) {
  const [expanded, setExpanded] = useState(true);

  return (
    <FloatingComposerDock
      keyboardKey="thread-1"
      expanded={expanded}
      scrimLabel="Close composer"
      onExpandedChange={setExpanded}
      {...(props.collapseOnFocusLoss ? { collapseOnFocusLoss: true } : {})}
    >
      <div data-composer-input-anchor="">
        <div
          role="textbox"
          tabIndex={0}
          contentEditable
          suppressContentEditableWarning
          aria-label="Composer input"
        />
      </div>
      <Button aria-label="Worktree mode" />
    </FloatingComposerDock>
  );
}

describe("FloatingComposerDock", () => {
  useRealAnimationFrames();

  afterEach(() => {
    // Replace and disarm any guard left by a touch without a matching click.
    const disarmGhostTap = suppressNextGhostTap();
    disarmGhostTap();
    globalThis.ResizeObserver = originalResizeObserver;
    vi.useRealTimers();
  });

  beforeEach(() => {
    keyboardMock.offset = 0;
    window.localStorage.clear();
    resetComposerKeyboardMemoryForTests();
    scrollLockMock.focusWithoutScroll.mockClear();
    scrollLockMock.lockComposeScroll.mockClear();
    scrollLockMock.unlockComposeScroll.mockClear();
  });

  it.each(["mouse", "touch"])(
    "keeps the pinned recovery target stable through its first %s press",
    (pointerType) => {
      const onPress = vi.fn<() => void>();
      render(
        <FloatingComposerDock
          keyboardKey="thread-1"
          scrimLabel="Close composer"
          collapsedTapLabel="Open composer"
          inputHasContent
        >
          <div data-composer-input-anchor="">
            <div
              role="textbox"
              aria-label="Composer input"
              contentEditable
              suppressContentEditableWarning
              tabIndex={0}
            />
          </div>
          <div className="tooltip__trigger">
            <Button
              className="poracode-composer-send"
              aria-label="Resume response"
              onPress={onPress}
            >
              <svg data-testid="recovery-icon" />
            </Button>
          </div>
        </FloatingComposerDock>,
      );
      const button = screen.getByRole("button", { name: "Resume response" });
      const icon = screen.getByTestId("recovery-icon");
      const dock = document.querySelector(".m-compose-dock");
      fireEvent.pointerDown(icon, { pointerType, pointerId: 1, button: 0, isPrimary: true });
      expect(dock).not.toHaveAttribute("data-expanded");
      act(() => button.focus());
      expect(dock).not.toHaveAttribute("data-expanded");
      expect(document.activeElement).toBe(button);
      fireEvent.pointerUp(icon, { pointerType, pointerId: 1, button: 0, isPrimary: true });
      fireEvent.click(button);
      expect(onPress).toHaveBeenCalledOnce();
      expect(scrollLockMock.focusWithoutScroll).not.toHaveBeenCalled();
    },
  );

  it("keeps the collapsed recovery target stable on keyboard focus", () => {
    render(
      <FloatingComposerDock
        keyboardKey="thread-1"
        scrimLabel="Close composer"
        collapsedTapLabel="Open composer"
        inputHasContent
      >
        <button type="button" className="poracode-composer-send">
          Resume response
        </button>
      </FloatingComposerDock>,
    );
    act(() => screen.getByRole("button", { name: "Resume response" }).focus());
    expect(document.querySelector(".m-compose-dock")).not.toHaveAttribute("data-expanded");
  });

  it("opens a selection preview without expanding or focusing the composer", () => {
    const onPress = vi.fn<() => void>();
    render(
      <FloatingComposerDock
        keyboardKey="thread-1"
        scrimLabel="Close composer"
        collapsedTapLabel="Open composer"
      >
        <div data-composer-input-anchor="">
          <div
            role="textbox"
            aria-label="Composer input"
            contentEditable
            suppressContentEditableWarning
          >
            <span className="poracode-selection-chip" contentEditable={false}>
              <button type="button" onClick={onPress}>
                Selection
              </button>
            </span>
          </div>
        </div>
        {createPortal(
          <div data-selection-preview-dialog="">
            <button type="button">Preview content</button>
          </div>,
          document.body,
        )}
      </FloatingComposerDock>,
    );

    const trigger = screen.getByRole("button", { name: "Selection" });
    const pointerDown = createEvent.pointerDown(trigger, {
      cancelable: true,
      pointerType: "touch",
    });
    fireEvent.touchStart(trigger);
    fireEvent(trigger, pointerDown);
    act(() => trigger.focus());
    fireEvent.click(trigger);

    expect(pointerDown.defaultPrevented).toBe(false);
    expect(onPress).toHaveBeenCalledOnce();
    expect(document.querySelector(".m-compose-dock")).not.toHaveAttribute("data-expanded");
    expect(scrollLockMock.focusWithoutScroll).not.toHaveBeenCalled();
    expect(scrollLockMock.lockComposeScroll).not.toHaveBeenCalled();

    const preview = screen.getByRole("button", { name: "Preview content" });
    const previewPointerDown = createEvent.pointerDown(preview, {
      cancelable: true,
      pointerType: "touch",
    });
    fireEvent(preview, previewPointerDown);
    act(() => preview.focus());
    expect(previewPointerDown.defaultPrevented).toBe(false);
    expect(document.querySelector(".m-compose-dock")).not.toHaveAttribute("data-expanded");
  });

  it("keeps the collapsed dock closed while using the add menu and its portaled sheet", () => {
    const onAdd = vi.fn<() => void>();
    const onPick = vi.fn<() => void>();
    render(
      <FloatingComposerDock
        keyboardKey="thread-1"
        scrimLabel="Close composer"
        collapsedTapLabel="Open composer"
      >
        <div data-composer-input-anchor="">
          <div
            role="textbox"
            aria-label="Composer input"
            contentEditable
            suppressContentEditableWarning
          />
        </div>
        <div className="poracode-composer-collapsed-add">
          <button type="button" className="poracode-composer-add-menu" onClick={onAdd}>
            Add
          </button>
        </div>
        {createPortal(
          <div className="m-sheet" role="dialog" aria-label="Add to composer">
            <button type="button" onClick={onPick}>
              Choose file
            </button>
          </div>,
          document.body,
        )}
      </FloatingComposerDock>,
    );

    const dock = document.querySelector(".m-compose-dock");
    const add = screen.getByRole("button", { name: "Add" });
    const addPointerDown = createEvent.pointerDown(add, {
      cancelable: true,
      pointerType: "touch",
    });
    fireEvent(add, addPointerDown);
    act(() => add.focus());
    fireEvent.click(add);

    expect(addPointerDown.defaultPrevented).toBe(false);
    expect(onAdd).toHaveBeenCalledOnce();
    expect(dock).not.toHaveAttribute("data-expanded");
    expect(scrollLockMock.focusWithoutScroll).not.toHaveBeenCalled();

    const pick = screen.getByRole("button", { name: "Choose file" });
    const pickPointerDown = createEvent.pointerDown(pick, {
      cancelable: true,
      pointerType: "touch",
    });
    fireEvent(pick, pickPointerDown);
    act(() => pick.focus());
    fireEvent.click(pick);

    expect(pickPointerDown.defaultPrevented).toBe(false);
    expect(onPick).toHaveBeenCalledOnce();
    expect(document.querySelector(".m-compose-dock")).not.toHaveAttribute("data-expanded");
    expect(scrollLockMock.focusWithoutScroll).not.toHaveBeenCalled();
  });

  it("reports composer focus before focusing the editor on guarded first focus", () => {
    // React Aria 3.53 installs a test-only window.visualViewport polyfill
    // on module load. Its presence is the hook's "real mobile browser"
    // signal and would route this tap through the async cold-keyboard
    // probe; remove it so the warm synchronous path stays under test.
    const visualViewportDescriptor = Object.getOwnPropertyDescriptor(window, "visualViewport");
    Reflect.deleteProperty(window, "visualViewport");
    const order: string[] = [];
    scrollLockMock.focusWithoutScroll.mockImplementation((element) => {
      order.push(element?.hasAttribute("data-composer-focus-sentinel") ? "sentinel" : "input");
      element?.focus();
    });

    render(
      <FloatingComposerDock
        keyboardKey="thread-1"
        scrimLabel="Close composer"
        onComposerFocusChange={(focused) => order.push(`focus:${String(focused)}`)}
      >
        <div data-composer-input-anchor="">
          <div
            role="textbox"
            tabIndex={0}
            contentEditable
            suppressContentEditableWarning
            aria-label="Composer input"
          />
        </div>
      </FloatingComposerDock>,
    );
    order.length = 0;

    const input = screen.getByRole("textbox");
    const pointerDown = createEvent.pointerDown(input, {
      cancelable: true,
      pointerType: "touch",
    });
    fireEvent(input, pointerDown);

    expect(order.indexOf("focus:true")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("focus:true")).toBeLessThan(order.indexOf("sentinel"));
    expect(order.indexOf("sentinel")).toBeLessThan(order.indexOf("input"));
    if (visualViewportDescriptor) {
      Object.defineProperty(window, "visualViewport", visualViewportDescriptor);
    }
  });

  it("uses the keyboard primer before expanding from the compact composer on cold first focus", async () => {
    const restoreVisualViewport = installVisualViewport();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const onExpandedChange = vi.fn<(expanded: boolean) => void>();

    try {
      const { rerender } = render(
        <FloatingComposerDock
          keyboardKey="thread-1"
          scrimLabel="Close composer"
          collapsedTapLabel="Open composer"
          onExpandedChange={onExpandedChange}
        >
          <div data-composer-input-anchor="">
            <div
              role="textbox"
              tabIndex={0}
              contentEditable
              suppressContentEditableWarning
              aria-label="Composer input"
            />
          </div>
        </FloatingComposerDock>,
      );
      const input = screen.getByRole("textbox");
      const compactTapTarget = screen.getByLabelText("Open composer");

      const pointerDown = createEvent.pointerDown(compactTapTarget, {
        cancelable: true,
        pointerType: "touch",
      });
      fireEvent(compactTapTarget, pointerDown);

      expect(pointerDown.defaultPrevented).toBe(true);
      expect(onExpandedChange).not.toHaveBeenCalled();
      expect(document.activeElement).toHaveAttribute("data-composer-keyboard-primer");
      expect(scrollLockMock.focusWithoutScroll).toHaveBeenLastCalledWith(
        expect.objectContaining({
          dataset: expect.objectContaining({ composerKeyboardPrimer: "" }),
        }),
      );

      keyboardMock.offset = 320;
      rerender(
        <FloatingComposerDock
          keyboardKey="thread-1"
          scrimLabel="Close composer"
          collapsedTapLabel="Open composer"
          onExpandedChange={onExpandedChange}
        >
          <div data-composer-input-anchor="">
            <div
              role="textbox"
              tabIndex={0}
              contentEditable
              suppressContentEditableWarning
              aria-label="Composer input"
            />
          </div>
        </FloatingComposerDock>,
      );

      act(() => {
        vi.runOnlyPendingTimers();
      });
      const dock = document.querySelector(".m-compose-dock");
      // The measured dock is committed at final geometry now, but the real
      // editor is intentionally focused two frames later. Keep transitions
      // disabled across that entire handoff so iOS cannot pan to an in-between
      // layout on the first tap after mount.
      expect(dock).toHaveAttribute("data-instant-expand");
      await act(async () => {
        await waitForTwoFrames();
      });

      expect(onExpandedChange).toHaveBeenCalledWith(true);
      expect(scrollLockMock.focusWithoutScroll).toHaveBeenNthCalledWith(
        scrollLockMock.focusWithoutScroll.mock.calls.length - 1,
        expect.objectContaining({
          dataset: expect.objectContaining({ composerFocusSentinel: "" }),
        }),
      );
      expect(scrollLockMock.focusWithoutScroll).toHaveBeenLastCalledWith(input);
      expect(document.activeElement).toBe(input);
      expect(dock).toHaveAttribute("data-instant-expand");

      await act(async () => {
        await waitForOneFrame();
      });
      expect(dock).not.toHaveAttribute("data-instant-expand");
    } finally {
      vi.useRealTimers();
      restoreVisualViewport();
    }
  });

  it("snaps the dock with data-instant-expand on the warm guarded-focus path", () => {
    keyboardMock.offset = 320;

    render(
      <FloatingComposerDock keyboardKey="thread-1" scrimLabel="Close composer">
        <div data-composer-input-anchor="">
          <div
            role="textbox"
            tabIndex={0}
            contentEditable
            suppressContentEditableWarning
            aria-label="Composer input"
          />
        </div>
      </FloatingComposerDock>,
    );

    const input = screen.getByRole("textbox");
    const pointerDown = createEvent.pointerDown(input, { cancelable: true, pointerType: "touch" });
    fireEvent(input, pointerDown);

    const dock = document.querySelector(".m-compose-dock");
    expect(dock).toHaveAttribute("data-expanded");
    // Warm path (keyboard already up, focus inside the gesture) must sit at
    // final geometry before focus() — the expansion snaps, no transitions.
    expect(dock).toHaveAttribute("data-instant-expand");
  });

  it("places a remembered-keyboard probe expansion instantly at its lifted position", () => {
    const restoreVisualViewport = installVisualViewport();
    // A remembered per-device height lets the dock expand at probe start. It
    // must already occupy its final lifted geometry while the primer raises
    // the keyboard, rather than visibly riding up from the page edge.
    window.localStorage.setItem("poracode-mobile-keyboard-height", "320");
    resetComposerKeyboardMemoryForTests();

    try {
      render(
        <FloatingComposerDock
          keyboardKey="thread-1"
          scrimLabel="Close composer"
          collapsedTapLabel="Open composer"
        >
          <div data-composer-input-anchor="">
            <div
              role="textbox"
              tabIndex={0}
              contentEditable
              suppressContentEditableWarning
              aria-label="Composer input"
            />
          </div>
        </FloatingComposerDock>,
      );

      const tapTarget = screen.getByLabelText("Open composer");
      const pointerDown = createEvent.pointerDown(tapTarget, {
        cancelable: true,
        pointerType: "touch",
      });
      fireEvent(tapTarget, pointerDown);

      const dock = document.querySelector(".m-compose-dock");
      expect(dock).toHaveAttribute("data-expanded");
      expect(dock).toHaveAttribute("data-instant-expand");
    } finally {
      restoreVisualViewport();
    }
  });

  it("reports the dock on resize, after its transform settles, and on viewport resize", () => {
    const observed: { callback: ResizeObserverCallback; target: Element }[] = [];
    globalThis.ResizeObserver = class ResizeObserver {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(target: Element) {
        observed.push({ callback: this.callback, target });
      }
      unobserve() {}
      disconnect() {}
    };
    const onDockHeightChange = vi.fn<(height: number, dock: HTMLElement) => void>();
    render(
      <FloatingComposerDock
        keyboardKey="thread-1"
        expanded={false}
        scrimLabel="Close composer"
        collapsedTapLabel="Open composer"
        onExpandedChange={() => {}}
        onDockHeightChange={onDockHeightChange}
      >
        <div />
      </FloatingComposerDock>,
    );
    const dock = document.querySelector<HTMLElement>(".m-compose-dock")!;
    const bubble = dock.querySelector<HTMLElement>(".m-compose-bubble")!;
    const dockObserver = observed.find((entry) => entry.target === dock);
    expect(dockObserver).toBeDefined();

    act(() => {
      dockObserver!.callback(
        [
          {
            borderBoxSize: [{ blockSize: 96, inlineSize: 320 }],
            target: dock,
          } as unknown as ResizeObserverEntry,
        ],
        {} as ResizeObserver,
      );
    });
    expect(onDockHeightChange).toHaveBeenLastCalledWith(96, dock);

    // A keyboard lift moves the dock with a transform and resizes nothing.
    onDockHeightChange.mockClear();
    act(() => {
      bubble.dispatchEvent(new Event("transitionend", { bubbles: true }));
    });
    expect(onDockHeightChange).not.toHaveBeenCalled();
    act(() => {
      dock.dispatchEvent(new Event("transitionend", { bubbles: true }));
    });
    expect(onDockHeightChange).toHaveBeenCalledWith(expect.any(Number), dock);

    onDockHeightChange.mockClear();
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(onDockHeightChange).toHaveBeenCalledWith(expect.any(Number), dock);
  });

  it("expands a controlled dock when the composer gains focus natively (mouse)", () => {
    render(<ControlledDockHarness />);
    const input = screen.getByRole("textbox", { name: "Composer input" });
    const dock = document.querySelector(".m-compose-dock");
    expect(dock).not.toHaveAttribute("data-expanded");

    // A mouse click on a mouse-only device focuses natively (no guarded
    // choreography) — the focus capture alone must expand the dock.
    fireEvent.focusIn(input);

    expect(dock).toHaveAttribute("data-expanded");
  });

  it("lets a desktop outside press collapse without consuming the background interaction", () => {
    const onExpandedChange = vi.fn<(expanded: boolean) => void>();
    const onBackgroundClick = vi.fn<() => void>();

    render(
      <>
        <button type="button" onClick={onBackgroundClick}>
          Background action
        </button>
        <FloatingComposerDock
          expanded
          keyboardKey="thread-1"
          nonBlockingOutsidePress
          scrimLabel="Close composer"
          onExpandedChange={onExpandedChange}
        >
          <div data-composer-input-anchor="">
            <div
              role="textbox"
              tabIndex={0}
              contentEditable
              suppressContentEditableWarning
              aria-label="Composer input"
            />
          </div>
        </FloatingComposerDock>
      </>,
    );

    expect(screen.queryByLabelText("Close composer")).not.toBeInTheDocument();

    // Earlier guarded-touch tests arm the one-shot synthetic-click suppressor.
    // Consume it so this assertion measures the non-blocking outside press.
    fireEvent.click(document.body);
    const backgroundAction = screen.getByRole("button", { name: "Background action" });
    fireEvent.pointerDown(backgroundAction);
    fireEvent.click(backgroundAction);

    expect(onExpandedChange).toHaveBeenCalledWith(false);
    expect(onBackgroundClick).toHaveBeenCalledOnce();
  });

  it("pins a measured max-height while the dock flips, then releases to CSS", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const resizeCallbacks: ResizeObserverCallback[] = [];
    globalThis.ResizeObserver = class ResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        resizeCallbacks.push(callback);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    };

    const { rerender } = render(<ControlledDockHarness />);
    const input = screen.getByRole("textbox", { name: "Composer input" });
    const bubble = document.querySelector<HTMLElement>(".m-compose-bubble");
    const dock = document.querySelector<HTMLElement>(".m-compose-dock");
    expect(bubble).not.toBeNull();
    expect(dock).not.toBeNull();
    if (!bubble || !dock) return;

    // jsdom reports zero boxes; stub the two measurements the animation reads,
    // then re-render so the idle cache picks up the collapsed rest height.
    let rectHeight = 34;
    vi.spyOn(bubble, "getBoundingClientRect").mockImplementation(
      () => ({ height: rectHeight }) as unknown as DOMRect,
    );
    Object.defineProperty(bubble, "scrollHeight", { configurable: true, value: 90 });
    rerender(<ControlledDockHarness />);

    const fireHeightEnd = () => {
      const event = new Event("transitionend");
      Object.defineProperty(event, "propertyName", { value: "height" });
      fireEvent(bubble, event);
    };

    // Expand: pin at the collapsed height, then grow to the measured content
    // height, then release back to the CSS cap.
    fireEvent.focusIn(input);
    expect(bubble.style.height).toBe("34px");
    await act(async () => {
      await waitForTwoFrames();
    });
    expect(bubble.style.height).toBe("90px");
    fireHeightEnd();
    expect(bubble.style.height).toBe("");

    // The expanded rest height is cached once the pin clears. A subsequent
    // descendant-only resize (such as typing a newline in the contenteditable)
    // must refresh it even though FloatingComposerDock itself does not render.
    rectHeight = 90;
    rerender(<ControlledDockHarness />);
    rectHeight = 132;
    input.scrollTop = 56;
    input.scrollLeft = 12;
    act(() => {
      resizeCallbacks[0]?.(
        [
          {
            borderBoxSize: [{ blockSize: 132, inlineSize: 320 }],
            target: bubble,
          } as unknown as ResizeObserverEntry,
        ],
        {} as ResizeObserver,
      );
    });

    // Earlier touch-tap tests arm the one-shot ghost-tap guard
    // (suppressGhostTap.ts), which swallows the next document click — consume
    // it with a dummy click so the scrim click below lands.
    fireEvent.click(document.body);

    // Collapse: pin at the expanded height (the collapsed max-height cap is
    // lifted so it can't clamp the pin), shrink to the collapsed line, then
    // release.
    fireEvent.click(screen.getByLabelText("Close composer"));
    expect(input.scrollTop).toBe(0);
    expect(input.scrollLeft).toBe(0);
    expect(dock).toHaveAttribute("data-expanded");
    expect(bubble.style.height).toBe("132px");
    expect(bubble.style.maxHeight).toBe("132px");
    await act(async () => {
      await waitForTwoFrames();
    });
    expect(bubble.style.height).toBe("34px");
    expect(dock).toHaveAttribute("data-collapsing");
    expect(dock).not.toHaveAttribute("data-compact-content");
    await act(async () => vi.advanceTimersByTime(99));
    expect(dock).not.toHaveAttribute("data-compact-content");
    await act(async () => vi.advanceTimersByTime(1));
    expect(dock).toHaveAttribute("data-compact-content");
    fireHeightEnd();
    expect(dock).not.toHaveAttribute("data-expanded");
    expect(dock).not.toHaveAttribute("data-collapsing");
    expect(dock).not.toHaveAttribute("data-compact-content");
    expect(bubble.style.height).toBe("");
    expect(bubble.style.maxHeight).toBe("");
  });

  it("honors a host-provided earlier compact-content swap", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const resizeCallbacks: ResizeObserverCallback[] = [];
    globalThis.ResizeObserver = class ResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        resizeCallbacks.push(callback);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    };

    const { rerender } = render(<ControlledDockHarness collapseContentSwapMs={60} />);
    const input = screen.getByRole("textbox", { name: "Composer input" });
    const bubble = document.querySelector<HTMLElement>(".m-compose-bubble");
    const dock = document.querySelector<HTMLElement>(".m-compose-dock");
    expect(bubble).not.toBeNull();
    expect(dock).not.toBeNull();
    if (!bubble || !dock) return;

    let rectHeight = 34;
    vi.spyOn(bubble, "getBoundingClientRect").mockImplementation(
      () => ({ height: rectHeight }) as unknown as DOMRect,
    );
    Object.defineProperty(bubble, "scrollHeight", { configurable: true, value: 90 });
    rerender(<ControlledDockHarness collapseContentSwapMs={60} />);

    fireEvent.focusIn(input);
    await act(async () => {
      await waitForTwoFrames();
    });
    rectHeight = 90;

    fireEvent.click(document.body);
    fireEvent.click(screen.getByLabelText("Close composer"));
    expect(dock).toHaveAttribute("data-collapsing");
    expect(dock).not.toHaveAttribute("data-compact-content");
    await act(async () => vi.advanceTimersByTime(59));
    expect(dock).not.toHaveAttribute("data-compact-content");
    await act(async () => vi.advanceTimersByTime(1));
    expect(dock).toHaveAttribute("data-compact-content");
  });

  it("keeps a remembered-keyboard probe expansion unpinned through focus handoff", async () => {
    const restoreVisualViewport = installVisualViewport();
    const resizeCallbacks: ResizeObserverCallback[] = [];
    globalThis.ResizeObserver = class ResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        resizeCallbacks.push(callback);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    window.localStorage.setItem("poracode-mobile-keyboard-height", "320");
    resetComposerKeyboardMemoryForTests();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    try {
      const { rerender } = render(<ControlledDockHarness />);
      const bubble = document.querySelector<HTMLElement>(".m-compose-bubble");
      expect(bubble).not.toBeNull();
      if (!bubble) return;

      let rectHeight = 34;
      vi.spyOn(bubble, "getBoundingClientRect").mockImplementation(
        () => ({ height: rectHeight }) as unknown as DOMRect,
      );
      Object.defineProperty(bubble, "scrollHeight", { configurable: true, value: 132 });
      rerender(<ControlledDockHarness />);

      const tapTarget = screen.getByLabelText("Open composer");
      const pointerDown = createEvent.pointerDown(tapTarget, {
        cancelable: true,
        pointerType: "touch",
      });
      fireEvent(tapTarget, pointerDown);

      expect(bubble.style.height).toBe("");
      await act(async () => {
        await waitForTwoFrames();
      });
      expect(bubble.style.height).toBe("");

      // The keyboard measurement completes the probe and reasserts the same
      // already-expanded dock at its freshly measured guarded-focus geometry.
      keyboardMock.offset = 320;
      rectHeight = 132;
      rerender(<ControlledDockHarness />);
      act(() => {
        vi.runOnlyPendingTimers();
      });

      expect(bubble.style.height).toBe("");
      expect(bubble.style.maxHeight).toBe("");

      // Once CSS owns the height again, descendant shrink measurements are
      // accepted instead of being ignored as an in-flight animation.
      rectHeight = 90;
      act(() => {
        resizeCallbacks[0]?.(
          [
            {
              borderBoxSize: [{ blockSize: 90, inlineSize: 320 }],
              target: bubble,
            } as unknown as ResizeObserverEntry,
          ],
          {} as ResizeObserver,
        );
      });
      expect(bubble.style.height).toBe("");
    } finally {
      vi.useRealTimers();
      restoreVisualViewport();
    }
  });

  it("collapses on input focus loss when collapseOnFocusLoss is set", async () => {
    render(<FocusLossHarness collapseOnFocusLoss />);
    const input = screen.getByRole("textbox");
    const dock = document.querySelector(".m-compose-dock");
    expect(dock).toHaveAttribute("data-expanded");

    fireEvent.focusIn(input);
    fireEvent.focusOut(input);

    await waitFor(() => expect(dock).not.toHaveAttribute("data-expanded"));
  });

  it("stays expanded on input focus loss without collapseOnFocusLoss", async () => {
    render(<FocusLossHarness />);
    const input = screen.getByRole("textbox");
    const dock = document.querySelector(".m-compose-dock");
    expect(dock).toHaveAttribute("data-expanded");

    fireEvent.focusIn(input);
    fireEvent.focusOut(input);

    await waitFor(() => expect(dock).toHaveAttribute("data-expanded"));
  });

  it("does not run focusOnExpand again after compact tap expands a controlled dock", async () => {
    const restoreVisualViewport = installVisualViewport();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      const { rerender } = render(<ControlledDockHarness />);
      const input = screen.getByRole("textbox");

      const pointerDown = createEvent.pointerDown(screen.getByLabelText("Open composer"), {
        cancelable: true,
        pointerType: "touch",
      });
      fireEvent(screen.getByLabelText("Open composer"), pointerDown);

      expect(document.activeElement).toHaveAttribute("data-composer-keyboard-primer");

      keyboardMock.offset = 320;
      rerender(<ControlledDockHarness />);

      act(() => {
        vi.runOnlyPendingTimers();
      });
      await act(async () => {
        await waitForTwoFrames();
      });

      expect(document.activeElement).toBe(input);
      expect(scrollLockMock.focusWithoutScroll).toHaveBeenCalledTimes(3);
      expect(scrollLockMock.focusWithoutScroll).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          dataset: expect.objectContaining({ composerKeyboardPrimer: "" }),
        }),
      );
      expect(scrollLockMock.focusWithoutScroll).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          dataset: expect.objectContaining({ composerFocusSentinel: "" }),
        }),
      );
      expect(scrollLockMock.focusWithoutScroll).toHaveBeenNthCalledWith(3, input);
      expect(
        logSpy.mock.calls.some(
          ([, event, data]) =>
            event === "programmatic-focus-request" &&
            typeof data === "object" &&
            data !== null &&
            "source" in data &&
            data.source === "focus-on-expand",
        ),
      ).toBe(false);
    } finally {
      logSpy.mockRestore();
      vi.useRealTimers();
      restoreVisualViewport();
    }
  });

  it("stays expanded when the keyboard closes after focus moves to a composer control", () => {
    keyboardMock.offset = 320;
    const { rerender } = render(<FocusLossHarness />);
    const input = screen.getByRole("textbox");
    const toggle = screen.getByRole("button", { name: "Worktree mode" });
    act(() => input.focus());
    act(() => toggle.focus());

    keyboardMock.offset = 0;
    rerender(<FocusLossHarness />);

    expect(screen.getByLabelText("Close composer")).toBeInTheDocument();
    expect(toggle).toHaveFocus();
  });

  it("allows a quick toolbar tap to blur the editor while touch focus settles", async () => {
    keyboardMock.offset = 320;
    const { rerender } = render(<FocusLossHarness />);
    const input = screen.getByRole("textbox");
    fireEvent.pointerDown(input, { pointerType: "touch" });
    expect(input).toHaveFocus();

    fireEvent.pointerDown(screen.getByRole("button", { name: "Worktree mode" }), {
      pointerType: "touch",
    });
    // Safari can blur the editor without focusing the button.
    act(() => input.blur());
    await act(waitForOneFrame);
    expect(input).not.toHaveFocus();

    keyboardMock.offset = 0;
    rerender(<FocusLossHarness />);
    expect(screen.getByLabelText("Close composer")).toBeInTheDocument();
  });

  it("collapses when the software keyboard dismisses without an open composer overlay", async () => {
    const restoreVisualViewport = installVisualViewport();
    try {
      const { rerender } = render(<ControlledDockHarness />);
      const input = screen.getByRole("textbox");
      const dock = document.querySelector(".m-compose-dock");

      keyboardMock.offset = 320;
      rerender(<ControlledDockHarness />);
      fireEvent.focusIn(input);
      await waitFor(() => expect(dock).toHaveAttribute("data-expanded"));

      keyboardMock.offset = 0;
      rerender(<ControlledDockHarness />);
      await waitFor(() => expect(dock).not.toHaveAttribute("data-expanded"));
    } finally {
      restoreVisualViewport();
    }
  });

  it("stays expanded on keyboard dismiss while a composer bottom sheet is open", async () => {
    const restoreVisualViewport = installVisualViewport();
    const sheet = document.createElement("div");
    sheet.className = "m-sheet-backdrop";
    document.body.append(sheet);
    try {
      const { rerender } = render(<ControlledDockHarness />);
      const input = screen.getByRole("textbox");
      const dock = document.querySelector(".m-compose-dock");

      keyboardMock.offset = 320;
      rerender(<ControlledDockHarness />);
      fireEvent.focusIn(input);
      await waitFor(() => expect(dock).toHaveAttribute("data-expanded"));

      keyboardMock.offset = 0;
      rerender(<ControlledDockHarness />);
      await act(async () => {
        await waitForTwoFrames();
      });
      expect(dock).toHaveAttribute("data-expanded");
    } finally {
      sheet.remove();
      restoreVisualViewport();
    }
  });

  it("cancels inner rAF when expanded flips back during double-rAF collapse", () => {
    const queuedFrames: FrameRequestCallback[] = [];
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      queuedFrames.push(cb);
      return queuedFrames.length;
    });
    const cancelSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      queuedFrames[id - 1] = () => {};
    });

    try {
      const { rerender } = render(
        <FloatingComposerDock
          keyboardKey="thread-1"
          scrimLabel="Collapse"
          expanded={false}
          onExpandedChange={() => {}}
        >
          <div>Composer</div>
        </FloatingComposerDock>,
      );
      const bubble = document.querySelector(".m-compose-bubble") as HTMLDivElement;
      vi.spyOn(bubble, "getBoundingClientRect").mockReturnValue({
        height: 44,
        width: 320,
        top: 0,
        left: 0,
        right: 320,
        bottom: 44,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });
      Object.defineProperty(bubble, "scrollHeight", { configurable: true, value: 140 });

      // Seed collapsed rest height with mocked geometry before flipping to expanded.
      rerender(
        <FloatingComposerDock
          keyboardKey="thread-1"
          scrimLabel="Collapse"
          expanded={false}
          onExpandedChange={() => {}}
        >
          <div>Composer</div>
        </FloatingComposerDock>,
      );
      rerender(
        <FloatingComposerDock
          keyboardKey="thread-1"
          scrimLabel="Collapse"
          expanded={true}
          onExpandedChange={() => {}}
        >
          <div>Composer</div>
        </FloatingComposerDock>,
      );

      const firstBatch = queuedFrames.splice(0);
      act(() => {
        for (const cb of firstBatch) cb(16);
      });
      rerender(
        <FloatingComposerDock
          keyboardKey="thread-1"
          scrimLabel="Collapse"
          expanded={false}
          onExpandedChange={() => {}}
        >
          <div>Composer</div>
        </FloatingComposerDock>,
      );

      const rest = queuedFrames.splice(0);
      act(() => {
        for (const cb of rest) cb(32);
      });
      expect(cancelSpy).toHaveBeenCalled();
    } finally {
      rafSpy.mockRestore();
      cancelSpy.mockRestore();
    }
  });
});
