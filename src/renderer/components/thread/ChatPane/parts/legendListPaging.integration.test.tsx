import { act, fireEvent } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  context,
  fixture,
  measure,
  mount,
  rows,
  settle,
  state,
} from "./legendListMeasurementFixtures";

describe("actual LegendList paging edges", () => {
  it.each([false, true])("uses the actual DOM range for horizontal: %s", (horizontal) => {
    const view = mount(rows(), { horizontal });
    const { refScroller } = context().state as ReturnType<typeof context>["state"] & {
      refScroller: { current: { getMaxScrollOffset(): number } };
    };
    expect(refScroller.current.getMaxScrollOffset()).toBe(
      horizontal
        ? view.scrollElement.scrollWidth - view.scrollElement.clientWidth
        : view.scrollElement.scrollHeight - view.scrollElement.clientHeight,
    );
  });

  it("requests older history after a direct bottom-to-top jump when no end callback exists", () => {
    const onStartReached = vi.fn<() => void>();
    const view = mount(rows(), {
      initialScrollAtEnd: true,
      onStartReached,
      onStartReachedThreshold: 0.75,
    });
    expect(state().scroll).toBeGreaterThan(state().scrollLength);
    expect(onStartReached).not.toHaveBeenCalled();
    view.scroll(0);
    expect(onStartReached).toHaveBeenCalledOnce();
    view.scroll(0);
    expect(onStartReached).toHaveBeenCalledOnce();
  });

  it("requests the end after a direct top-to-bottom jump when no start callback exists", () => {
    const onEndReached = vi.fn<() => void>();
    const view = mount(rows(), { onEndReached });
    expect(onEndReached).not.toHaveBeenCalled();
    view.scroll(state().contentLength - state().scrollLength);
    expect(onEndReached).toHaveBeenCalledOnce();
    view.scroll(state().contentLength - state().scrollLength);
    expect(onEndReached).toHaveBeenCalledOnce();
  });
  it("requests the next older page after a prepend and reader return to the start", () => {
    const onStartReached = vi.fn<() => void>();
    const view = mount(rows(40, 80), {
      initialScrollAtEnd: true,
      onStartReached,
      onStartReachedThreshold: 0.75,
    });
    view.scroll(0);
    expect(onStartReached).toHaveBeenCalledOnce();
    view.update(rows(20, 80));
    settle();
    expect(state().scroll).toBeGreaterThan(state().scrollLength);
    view.scroll(0);
    expect(onStartReached).toHaveBeenCalledTimes(2);
    view.update(rows(0, 80));
    settle();
    view.scroll(0);
    expect(onStartReached).toHaveBeenCalledTimes(3);
    expect(state().data).toHaveLength(80);
  });
});

// A browser reports a layout correction and the reader's next movement as one
// scroll event when both happen before it dispatches.
describe("actual LegendList coalesced paging events", () => {
  function readerAtStartWithNewPage(pageSize: number) {
    const onStartReached = vi.fn<() => void>();
    const view = mount(rows(40, 80), {
      initialScrollAtEnd: true,
      onStartReached,
      onStartReachedThreshold: 0.75,
    });
    view.scroll(0);
    expect(onStartReached).toHaveBeenCalledOnce();
    view.update(rows(40 - pageSize, 80));
    // The list has moved the scroller, but its scroll event is still queued.
    expect(view.scrollElement.scrollTop).toBe(pageSize * 40);
    return { view, onStartReached };
  }

  it.each([false, true])(
    "asks again when the reader returns to the start, correction event delivered: %s",
    (delivered) => {
      const { view, onStartReached } = readerAtStartWithNewPage(20);
      act(() => {
        if (delivered) fireEvent.scroll(view.scrollElement);
        view.scrollElement.scrollTop = 0;
        fireEvent.scroll(view.scrollElement);
      });
      settle();
      expect(state().scroll).toBe(0);
      expect(onStartReached).toHaveBeenCalledTimes(2);
    },
  );

  it("asks again in a short transcript when one event carries the correction and the reader", () => {
    const onStartReached = vi.fn<() => void>();
    const view = mount(rows(8, 16), {
      initialScrollAtEnd: true,
      onStartReached,
      onStartReachedThreshold: 0.75,
    });
    view.scroll(0);
    settle(30); // the list re-arms the edge once the reader's scroll has ended
    onStartReached.mockClear();
    view.update(rows(0, 16));
    expect(view.scrollElement.scrollTop).toBe(8 * 40);
    act(() => {
      view.scrollElement.scrollTop = 0;
      fireEvent.scroll(view.scrollElement);
    });
    settle();
    expect(onStartReached).toHaveBeenCalledOnce();
  });

  it("does not ask again for the correction alone", () => {
    const { view, onStartReached } = readerAtStartWithNewPage(20);
    act(() => void fireEvent.scroll(view.scrollElement));
    settle();
    expect(state().scroll).toBe(20 * 40);
    expect(onStartReached).toHaveBeenCalledOnce();
  });

  it.each([150, 100, 0])(
    "does not ask for a size correction the browser clamped to %s",
    (maximum) => {
      const onStartReached = vi.fn<() => void>();
      const view = mount(rows(), {
        initialScrollAtEnd: true,
        onStartReached,
        onStartReachedThreshold: 0.75,
      });
      const before = view.scrollElement.scrollTop;
      const above = state().data[state().start - 1]!.id;
      measure(above, 140);
      expect(view.scrollElement.scrollTop).toBe(before + 100);
      // The native range is still short, so the browser reports a smaller offset.
      fixture.maximumOffset = maximum;
      act(() => {
        view.scrollElement.scrollTop = maximum;
        fireEvent.scroll(view.scrollElement);
      });
      expect(onStartReached).not.toHaveBeenCalled();
    },
  );

  it("does not ask while the app is still scrolling the list", () => {
    const onStartReached = vi.fn<() => void>();
    const view = mount(rows(), {
      initialScrollAtEnd: true,
      onStartReached,
      onStartReachedThreshold: 0.75,
    });
    act(() => {
      void fixture.listRef.current!.scrollToOffset({ offset: 0, animated: true });
      view.scrollElement.scrollTop = 60;
      fireEvent.scroll(view.scrollElement);
    });
    expect(onStartReached).not.toHaveBeenCalled();
  });
});
