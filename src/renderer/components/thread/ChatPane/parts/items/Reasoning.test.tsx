import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { I18nTestWrapper } from "@/renderer/testUtils/i18n";
import type { RuntimeChatItem } from "@/renderer/state/slices/runtimeEventSlice";
import { Reasoning } from "./Reasoning";

const originalResizeObserver = globalThis.ResizeObserver;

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

beforeAll(() => {
  globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
});

afterAll(() => {
  globalThis.ResizeObserver = originalResizeObserver;
});

describe("Reasoning", () => {
  beforeEach(() => {
    MockResizeObserver.reset();
  });

  it("shows the last streamed line as the collapsed Thinking preview", () => {
    const { container } = renderReasoning(
      makeReasoningItem("Inspecting logs\nChecking the tail output now"),
    );

    const toggle = container.querySelector("button");
    if (!toggle) throw new Error("missing Thinking toggle");
    expect(toggle.textContent).toContain("Thinking");
    expect(toggle.textContent).toContain("Checking the tail output now");
    // Collapsed: no live viewport mounted until the row is expanded.
    expect(container.querySelector(".overflow-y-auto")).toBeNull();
  });

  it("stops animating an unfinished saved thought when it leaves the live tail", () => {
    const item = makeReasoningItem("Inspecting logs\nChecking the result");
    const view = renderReasoning(item);
    expect(view.container.querySelector(".poracode-brain-thinking")).not.toBeNull();

    view.rerender(
      <I18nTestWrapper>
        <Reasoning item={item} isLive={false} />
      </I18nTestWrapper>,
    );

    expect(view.container).toHaveTextContent("Thought");
    expect(view.container.querySelector(".poracode-brain-thinking")).toBeNull();
    expect(view.container.querySelector(".poracode-thinking-text")).toBeNull();
    expandReasoning(view.container);
    expect(view.container).toHaveTextContent("Checking the result");
    expect(item.state).toBe("updated");
  });

  it("keeps live reasoning pinned to the bottom while new content streams in", async () => {
    const { container, rerender } = renderReasoning(makeReasoningItem("Inspecting logs"));
    expandReasoning(container);
    const viewport = getReasoningViewport(container);
    const content = getReasoningContent(viewport);
    const metrics = installScrollMetrics(viewport, {
      scrollHeight: 200,
      clientHeight: 100,
      scrollTop: 0,
    });

    act(() => {
      metrics.setScrollTop(200);
      fireEvent.scroll(viewport);
    });

    act(() => {
      rerenderReasoning(rerender, makeReasoningItem("Inspecting logs\nChecking tail output"));
      metrics.setScrollHeight(320);
      MockResizeObserver.notify(content);
    });

    await waitFor(() => expect(metrics.getScrollTop()).toBe(320));
  });

  it("shows a one-line preview on the collapsed Thought row and hides it when expanded", () => {
    const { container } = renderReasoning({
      ...makeReasoningItem("Weighing the tradeoffs.\nThen deciding."),
      state: "completed",
    });

    const toggle = container.querySelector("button");
    if (!toggle) throw new Error("missing Thought toggle");
    expect(toggle.textContent).toContain("Thought");
    expect(toggle.textContent).toContain("Weighing the tradeoffs. Then deciding.");
    expect(toggle.querySelector(".lucide-chevron-down")).toHaveClass(
      "[@media(hover:hover)]:opacity-0",
      "[@media(hover:hover)]:group-hover:opacity-100",
    );

    fireEvent.click(toggle);

    expect(toggle.textContent).not.toContain("Weighing the tradeoffs. Then deciding.");
    expect(container.textContent).toContain("Weighing the tradeoffs.");
  });

  it("renders a row-length Thought preview whole inside the CSS-truncated span", () => {
    const thought = "Checking the registry before the next release step. ".repeat(5).trimEnd();
    const { container } = renderReasoning({ ...makeReasoningItem(thought), state: "completed" });

    expect(container.querySelector("button span.truncate")?.textContent).toBe(thought);
  });

  it("stops auto-scrolling once the user scrolls up inside the live reasoning block", async () => {
    const { container, rerender } = renderReasoning(makeReasoningItem("Inspecting logs"));
    expandReasoning(container);
    const viewport = getReasoningViewport(container);
    const content = getReasoningContent(viewport);
    const metrics = installScrollMetrics(viewport, {
      scrollHeight: 200,
      clientHeight: 100,
      scrollTop: 0,
    });

    act(() => {
      metrics.setScrollTop(200);
      fireEvent.scroll(viewport);
    });

    act(() => {
      metrics.setScrollTop(60);
      fireEvent.scroll(viewport);
    });

    act(() => {
      rerenderReasoning(rerender, makeReasoningItem("Inspecting logs\nChecking tail output"));
      metrics.setScrollHeight(320);
      MockResizeObserver.notify(content);
    });

    await waitFor(() => expect(metrics.getScrollTop()).toBe(60));
  });
});

function renderReasoning(item: RuntimeChatItem) {
  return render(
    <I18nTestWrapper>
      <Reasoning item={item} isLive />
    </I18nTestWrapper>,
  );
}

function rerenderReasoning(
  rerender: ReturnType<typeof renderReasoning>["rerender"],
  item: RuntimeChatItem,
) {
  rerender(
    <I18nTestWrapper>
      <Reasoning item={item} isLive />
    </I18nTestWrapper>,
  );
}

function makeReasoningItem(text: string): RuntimeChatItem {
  return {
    id: "reasoning-1",
    type: "reasoning",
    state: "updated",
    streams: { reasoning_text: text },
  };
}

function expandReasoning(container: HTMLElement) {
  const toggle = container.querySelector("button");
  if (!toggle) throw new Error("missing reasoning toggle");
  fireEvent.click(toggle);
}

function getReasoningViewport(container: HTMLElement): HTMLDivElement {
  const element = container.querySelector(".overflow-y-auto");
  if (!(element instanceof HTMLDivElement)) {
    throw new Error("missing reasoning viewport");
  }
  return element;
}

function getReasoningContent(viewport: HTMLDivElement): HTMLDivElement {
  const element = viewport.firstElementChild;
  if (!(element instanceof HTMLDivElement)) {
    throw new Error("missing reasoning content");
  }
  return element;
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
    setScrollHeight: (value: number) => {
      scrollHeight = value;
    },
    setScrollTop: (value: number) => {
      scrollTop = value;
    },
  };
}
