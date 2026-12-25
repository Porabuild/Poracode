import { createRef } from "react";
import { flushSync } from "react-dom";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LegendListProps, LegendListRef } from "@legendapp/list/react";
import {
  VIEWPORT,
  Transcript,
  anchoredEndSpaceFixture,
  distanceFromBottom,
  driftOf,
  frames,
  grownTail,
  layoutProblems,
  makeOlderRows,
  makeRows,
  pinnedScroller,
  readFrom,
  rowById,
  rowOffset,
  scrollReader,
  scroller,
  type Row,
} from "./legendListChromiumFixtures";

// Real-layout tests for rows that change, leave, return or page in. They check
// what a reader sees (row order, height, position) and never list internals, so
// they hold for any LegendList version.

afterEach(() => {
  cleanup();
});

function uniformRows(count: number, height: number, start = 0): Row[] {
  return Array.from({ length: count }, (_, index) => ({ id: `row-${start + index}`, height }));
}

function olderPage(page: number, count = 30): Row[] {
  return makeOlderRows(count).map((row) => ({ ...row, id: `page-${page}-${row.id}` }));
}

describe("rows that resize around a reader", () => {
  it.each([
    ["grow", 90],
    ["shrink", -30],
  ])("does not move the reader when rows just above %s", async (_name, change) => {
    const rows = makeRows(200);
    const { container, rerender } = render(<Transcript rows={rows} />);
    const element = await pinnedScroller(container);
    const reader = await readFrom(container, element, Math.floor(element.scrollHeight / 2));
    const readerIndex = rows.findIndex((row) => row.id === reader.id);

    const next = rows.map((row, index) =>
      index === readerIndex - 1 || index === readerIndex - 2
        ? { ...row, height: Math.max(12, row.height + change) }
        : row,
    );
    rerender(<Transcript rows={next} />);
    await frames(10);

    expect(driftOf(container, element, reader)).toBeLessThanOrEqual(1);
    expect(layoutProblems(container, element, next)).toEqual([]);
  });

  // About 100 ms after a jump LegendList measures the rows above the reader and
  // moves scrollTop to match, so what must hold still is the reader's row.
  it.each([1, 3, 6, 20])(
    "does not move the reader while the tail streams in small steps %i frames after a jump",
    async (wait) => {
      let rows = makeRows(200);
      const { container, rerender } = render(<Transcript rows={rows} />);
      const element = await pinnedScroller(container);
      const middle = Math.floor(element.scrollHeight / 2);
      const reader = await readFrom(container, element, middle, wait);

      for (let step = 0; step < 20; step += 1) {
        rows = grownTail(rows, 24);
        rerender(<Transcript rows={rows} />);
        await frames(1);
        expect(driftOf(container, element, reader)).toBeLessThanOrEqual(1);
      }
    },
  );

  // Scrolling up as soon as the initial end-scroll lands (before the deferred
  // completion frame sets isFollowingEnd) must supersede initial scroll instead
  // of snapping the reader back to the bottom once the tail streams.
  it.each([0, 1])(
    "stays away from the bottom when the reader jumps %i frame(s) after first reaching the end",
    async (extraFrames) => {
      let rows = makeRows(200);
      const { container, rerender } = render(<Transcript rows={rows} />);
      const element = await new Promise<HTMLElement>((resolve) => {
        const poll = () => {
          try {
            const el = scroller(container);
            if (distanceFromBottom(el) <= 1) {
              resolve(el);
              return;
            }
          } catch {
            // Wait until the scroller mounts and lands at the bottom.
          }
          requestAnimationFrame(poll);
        };
        requestAnimationFrame(poll);
      });
      if (extraFrames > 0) await frames(extraFrames);

      const middle = Math.floor(element.scrollHeight / 2);
      const reader = await readFrom(container, element, middle, 20);
      expect(distanceFromBottom(element)).toBeGreaterThan(VIEWPORT * 4);

      for (let step = 0; step < 20; step += 1) {
        rows = grownTail(rows, 24);
        rerender(<Transcript rows={rows} />);
        await frames(1);
        expect(driftOf(container, element, reader)).toBeLessThanOrEqual(1);
      }
    },
  );
});

describe("rows that leave and return", () => {
  it("keeps the reader's row when the oldest rows are dropped", async () => {
    const rows = makeRows(200);
    const { container, rerender } = render(<Transcript rows={rows} />);
    const element = await pinnedScroller(container);
    const reader = await readFrom(container, element, Math.floor(element.scrollHeight / 2));

    const next = rows.slice(40);
    rerender(<Transcript rows={next} />);
    await frames(10);

    expect(driftOf(container, element, reader)).toBeLessThanOrEqual(1);
    expect(layoutProblems(container, element, next)).toEqual([]);
  });

  it("stays at the bottom while old rows are dropped and new ones arrive", async () => {
    let rows = makeRows(80);
    const { container, rerender } = render(<Transcript rows={rows} />);
    const element = await pinnedScroller(container);
    for (let round = 0; round < 5; round += 1) {
      for (const next of [rows.slice(8), [...rows.slice(8), ...makeRows(8, 80 + round * 8)]]) {
        rows = next;
        rerender(<Transcript rows={rows} />);
        await frames(6);
        expect(distanceFromBottom(element)).toBeLessThanOrEqual(1);
        expect(layoutProblems(container, element, rows)).toEqual([]);
      }
    }
  });

  it("lays out returning rows at their new height", async () => {
    const rows = makeRows(120);
    const { container, rerender } = render(<Transcript rows={rows} />);
    const element = await pinnedScroller(container);
    // Visit the oldest rows so the list has measured them once.
    await scrollReader(element, 0);
    await frames(10);
    expect(layoutProblems(container, element, rows)).toEqual([]);
    const reader = await readFrom(container, element, Math.floor(element.scrollHeight / 2));

    rerender(<Transcript rows={rows.slice(20)} />);
    await frames(6);
    expect(driftOf(container, element, reader)).toBeLessThanOrEqual(1);

    const returned = rows.map((row, index) =>
      index < 20 ? { ...row, height: 200 - row.height } : row,
    );
    rerender(<Transcript rows={returned} />);
    await frames(6);
    expect(driftOf(container, element, reader)).toBeLessThanOrEqual(1);

    await scrollReader(element, 0);
    await frames(10);
    expect(layoutProblems(container, element, returned)).toEqual([]);
  });

  it("replaces the measured height of a row that left the transcript when it returns", async () => {
    const listRef = createRef<LegendListRef>();
    const rows = makeRows(60);
    const { container, rerender } = render(<Transcript rows={rows} listRef={listRef} />);
    const element = await pinnedScroller(container);
    const removed = rows.at(-1)!;
    await vi.waitFor(() =>
      expect(listRef.current!.getState().sizes.get(removed.id)).toBe(removed.height),
    );

    const kept = rows.slice(0, -1);
    rerender(<Transcript rows={kept} listRef={listRef} />);
    await frames(6);
    expect(listRef.current!.getState().indexByKey(removed.id)).toBeUndefined();
    expect(layoutProblems(container, element, kept)).toEqual([]);

    // MessageList and the snapshot cache read this public map by row ID.
    const returned = { ...removed, height: removed.height + 75 };
    rerender(<Transcript rows={[...kept, returned]} listRef={listRef} />);
    await frames(6);
    expect(listRef.current!.getState().sizes.get(removed.id)).toBe(returned.height);
    expect(layoutProblems(container, element, [...kept, returned])).toEqual([]);
    expect(distanceFromBottom(element)).toBeLessThanOrEqual(1);
  });

  it("ignores a late measurement for a row that already left", async () => {
    const listRef = createRef<LegendListRef>();
    const rows = makeRows(60);
    const { container, rerender } = render(<Transcript rows={rows} listRef={listRef} />);
    const element = await pinnedScroller(container);
    const kept = rows.slice(0, -1);
    rerender(<Transcript rows={kept} listRef={listRef} />);
    await frames(6);
    const range = element.scrollHeight;

    // A row's own observer can report through MessageList after the row is gone.
    act(() => listRef.current!.setItemSize(rows.at(-1)!.id, { height: 999, width: 600 }));
    await frames(6);

    expect(element.scrollHeight).toBe(range);
    expect(distanceFromBottom(element)).toBeLessThanOrEqual(1);
    expect(layoutProblems(container, element, kept)).toEqual([]);
  });

  it.each([3, 0])("survives a revert from the bottom that leaves %i rows", async (count) => {
    const rows = makeRows(200);
    const { container, rerender } = render(<Transcript rows={rows} />);
    const element = await pinnedScroller(container);

    const kept = rows.slice(0, count);
    rerender(<Transcript rows={kept} />);
    await frames(10);
    expect(container.querySelectorAll("[data-row]")).toHaveLength(count);
    expect(layoutProblems(container, element, kept)).toEqual(count > 0 ? [] : ["no visible rows"]);

    const restarted = [...kept, ...makeRows(80, 300)];
    rerender(<Transcript rows={restarted} />);
    await vi.waitFor(() => expect(distanceFromBottom(scroller(container))).toBeLessThanOrEqual(1));
    expect(layoutProblems(container, element, restarted)).toEqual([]);
  });

  it("measures the row that replaces a shrinking one before the shrink settles", async () => {
    const rows = makeRows(120);
    const { container, rerender } = render(<Transcript rows={rows} />);
    const element = await pinnedScroller(container);
    const reader = await readFrom(container, element, Math.floor(element.scrollHeight / 2));
    const index = rows.findIndex((row) => row.id === reader.id) + 1;

    const shrunk = rows.map((row, at) => (at === index ? { ...row, height: 14 } : row));
    rerender(<Transcript rows={shrunk} />);
    // Deliver the resize, then swap the row before a second frame confirms it.
    await frames(1);
    const swapped = rows.map((row, at) => (at === index ? { id: "swapped", height: 170 } : row));
    rerender(<Transcript rows={swapped} />);
    await frames(1);
    const restored = rows.map((row, at) => (at === index ? { ...row, height: 88 } : row));
    rerender(<Transcript rows={restored} />);
    await frames(10);

    expect(driftOf(container, element, reader)).toBeLessThanOrEqual(1);
    expect(layoutProblems(container, element, restored)).toEqual([]);
  });

  it.each([
    ["replaces a row", false],
    ["replaces a row and puts it back at another height", true],
  ])("keeps rows stacked when a measurement callback %s in the same frame", async (_, putBack) => {
    const rows = makeRows(120);
    let next: Row[] = rows;
    let replaceOnMeasure: (() => void) | undefined;
    const onItemSizeChanged: NonNullable<LegendListProps<Row>["onItemSizeChanged"]> = () =>
      replaceOnMeasure?.();
    const tree = () => <Transcript rows={next} onItemSizeChanged={onItemSizeChanged} />;
    const { container, rerender } = render(tree());
    const element = await pinnedScroller(container);
    const reader = await readFrom(container, element, Math.floor(element.scrollHeight / 2));
    const index = rows.findIndex((row) => row.id === reader.id) + 1;

    let replaced = false;
    replaceOnMeasure = () => {
      replaceOnMeasure = undefined;
      replaced = true;
      const swapIn = (id: string) => {
        next = next.map((row, at) => (at === index + 1 ? { id, height: 52 } : row));
        flushSync(() => rerender(tree()));
      };
      swapIn("replacement");
      if (putBack) swapIn(rows[index + 1]!.id);
    };
    // Both rows resize together, so the second size belongs to a row that the
    // first row's callback has just replaced.
    next = rows.map((row, at) =>
      at === index || at === index + 1 ? { ...row, height: 190 } : row,
    );
    rerender(tree());
    for (let frame = 0; frame < 8; frame += 1) {
      await frames(1);
      // Each frame reads what the previous one painted: no flash of the old size.
      expect(layoutProblems(container, element, next)).toEqual([]);
      expect(driftOf(container, element, reader)).toBeLessThanOrEqual(1);
    }
    expect(replaced).toBe(true);
  });
});

describe("loading older history", () => {
  it("asks for one page per visit to the start and keeps the reader's place", async () => {
    const onStartReached = vi.fn<() => void>();
    let rows = makeRows(80);
    const { container, rerender } = render(
      <Transcript rows={rows} onStartReached={onStartReached} />,
    );
    const element = await pinnedScroller(container);
    await frames();
    onStartReached.mockClear();

    for (let page = 1; page <= 3; page += 1) {
      const reader = await readFrom(container, element, 0);
      expect(onStartReached).toHaveBeenCalledTimes(page);
      rows = [...olderPage(page), ...rows];
      rerender(<Transcript rows={rows} onStartReached={onStartReached} />);
      await frames(10);
      expect(driftOf(container, element, reader)).toBeLessThanOrEqual(1);
      expect(layoutProblems(container, element, rows)).toEqual([]);
      // The prepend itself must not read as another visit to the start.
      expect(onStartReached).toHaveBeenCalledTimes(page);
    }
  });

  it("asks for older history from a transcript barely taller than the pane", async () => {
    const onStartReached = vi.fn<() => void>();
    // Start and end thresholds overlap here, so the pane is always near both.
    const rows = uniformRows(9, 60);
    const { container } = render(<Transcript rows={rows} onStartReached={onStartReached} />);
    const element = await pinnedScroller(container);
    await frames();
    await scrollReader(element, 40);
    await frames();
    await scrollReader(element, 0);
    await frames();
    expect(onStartReached).toHaveBeenCalled();
  });

  it("asks again when the reader returns to the start before a prepend's scroll event", async () => {
    const onStartReached = vi.fn<() => void>();
    const rows = makeRows(80);
    const { container, rerender } = render(
      <Transcript rows={rows} onStartReached={onStartReached} />,
    );
    const element = await pinnedScroller(container);
    await frames();
    onStartReached.mockClear();
    await scrollReader(element, 0);
    await frames();
    expect(onStartReached).toHaveBeenCalledTimes(1);

    // The list corrects scrollTop for the new page. The reader's own movement
    // lands before the browser reports that correction, so both arrive as one
    // native scroll event. The page is short, so the reader never leaves the
    // start region, and at offset 0 no later scroll event can ask again.
    const shortPage = olderPage(1, 3);
    act(() => {
      flushSync(() =>
        rerender(<Transcript rows={[...shortPage, ...rows]} onStartReached={onStartReached} />),
      );
      expect(element.scrollTop).toBeGreaterThan(100);
      expect(element.scrollTop).toBeLessThan(VIEWPORT * 0.75);
      element.scrollTop = 0;
    });
    await frames(10);
    expect(onStartReached).toHaveBeenCalledTimes(2);
  });
});

describe("reply space under a sent prompt", () => {
  it("gives back exactly the reply's height when rows match their estimate", async () => {
    // Uniform rows measure at the list's own estimate, so no size "changes".
    const rows = uniformRows(101, 60);
    const { anchoredEndSpace, onReady } = anchoredEndSpaceFixture(100);
    const tree = (data: Row[]) => (
      <Transcript rows={data} anchoredEndSpace={anchoredEndSpace} estimatedItemSize={60} />
    );
    const { container, rerender } = render(tree(rows));
    const element = await vi.waitFor(() => scroller(container));
    await vi.waitFor(() => expect(onReady).toHaveBeenCalled());

    for (let replies = 0; replies <= 4; replies += 1) {
      if (replies > 0) rerender(tree([...rows, ...uniformRows(replies, 60, 101)]));
      await frames(6);
      await scrollReader(element, element.scrollHeight);
      await frames(4);
      const offset = rowOffset(rowById(container, "row-100"), element);
      expect(Math.abs(offset)).toBeLessThanOrEqual(1);
    }
  });

  it("reserves space for a prompt appended at its estimated height", async () => {
    const rows = uniformRows(100, 60);
    const { anchoredEndSpace, onReady } = anchoredEndSpaceFixture(100);
    const tree = (data: Row[]) => (
      <Transcript rows={data} anchoredEndSpace={anchoredEndSpace} estimatedItemSize={60} />
    );
    const { container, rerender } = render(tree(rows));
    const element = await vi.waitFor(() => scroller(container));
    await frames();
    rerender(tree([...rows, ...uniformRows(1, 60, 100)]));
    await vi.waitFor(() =>
      expect(onReady).toHaveBeenLastCalledWith(
        expect.objectContaining({ anchorKey: "row-100", size: VIEWPORT - 60 }),
      ),
    );
    await frames();
    await scrollReader(element, element.scrollHeight);
    await frames();
    expect(Math.abs(rowOffset(rowById(container, "row-100"), element))).toBeLessThanOrEqual(1);
  });

  it("keeps the prompt flush after the pane is resized", async () => {
    const rows = uniformRows(103, 60);
    const { anchoredEndSpace, onReady } = anchoredEndSpaceFixture(100);
    const tree = (height: number) => (
      <Transcript rows={rows} anchoredEndSpace={anchoredEndSpace} height={height} />
    );
    const { container, rerender } = render(tree(VIEWPORT));
    const element = await vi.waitFor(() => scroller(container));
    await vi.waitFor(() => expect(onReady).toHaveBeenCalled());
    for (const height of [VIEWPORT, 300, 520]) {
      rerender(tree(height));
      await frames(6);
      await scrollReader(element, element.scrollHeight);
      await frames(4);
      const offset = rowOffset(rowById(container, "row-100"), element);
      expect(Math.abs(offset)).toBeLessThanOrEqual(1);
    }
  });
});

describe("switching, hiding and closing the pane", () => {
  it("opens each thread at its own bottom without rows from the previous one", async () => {
    const first = makeRows(150);
    const second = makeRows(90, 1000);
    const { container, rerender } = render(<Transcript rows={first} threadId="a" />);
    const element = await pinnedScroller(container);
    await scrollReader(element, Math.floor(element.scrollHeight / 2));
    await frames();

    for (const [threadId, rows] of [
      ["b", second],
      ["a", first],
    ] as const) {
      rerender(<Transcript rows={rows} threadId={threadId} />);
      await vi.waitFor(() =>
        expect(distanceFromBottom(scroller(container))).toBeLessThanOrEqual(1),
      );
      await frames(6);
      expect(distanceFromBottom(scroller(container))).toBeLessThanOrEqual(1);
      expect(layoutProblems(container, scroller(container), rows)).toEqual([]);
    }
  });

  it("opens at the bottom when it first mounts hidden", async () => {
    const rows = makeRows(150);
    const { container, rerender } = render(<Transcript rows={rows} hidden />);
    await frames(4);
    rerender(<Transcript rows={rows} />);
    const element = await pinnedScroller(container);
    await frames(6);
    expect(distanceFromBottom(element)).toBeLessThanOrEqual(1);
    expect(layoutProblems(container, element, rows)).toEqual([]);
  });

  it("leaves no frame scheduled after closing mid-update", async () => {
    const rows = makeRows(150);
    const { container, rerender, unmount } = render(<Transcript rows={rows} />);
    const element = await pinnedScroller(container);
    const reader = await readFrom(container, element, Math.floor(element.scrollHeight / 2));
    const readerIndex = rows.findIndex((row) => row.id === reader.id);

    const pending = new Set<number>();
    const request = window.requestAnimationFrame.bind(window);
    const cancel = window.cancelAnimationFrame.bind(window);
    const requestSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      const handle = request((now) => {
        pending.delete(handle);
        callback(now);
      });
      pending.add(handle);
      return handle;
    });
    const cancelSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((handle) => {
      pending.delete(handle);
      cancel(handle);
    });
    try {
      // Dropping old rows sets the reader's anchor; growth above it then queues
      // the list's re-anchoring frame.
      const kept = rows.slice(12);
      rerender(<Transcript rows={kept} />);
      rerender(
        <Transcript
          rows={kept.map((row, index) =>
            index === readerIndex - 13 ? { ...row, height: row.height + 55 } : row,
          )}
        />,
      );
      expect(pending.size).toBeGreaterThan(0);
      unmount();
      expect([...pending]).toEqual([]);
    } finally {
      requestSpy.mockRestore();
      cancelSpy.mockRestore();
    }
  });
});
