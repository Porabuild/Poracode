import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LegendListProps } from "@legendapp/list/react";
import {
  VIEWPORT,
  Transcript,
  anchoredEndSpaceFixture,
  distanceFromBottom,
  driftOf,
  firstVisibleRow,
  frames,
  grownTail,
  makeOlderRows,
  makeRows,
  pinnedScroller,
  rowById,
  rowOffset,
  scrollReader,
  scroller,
  type Row,
} from "./legendListChromiumFixtures";

// Real-layout regression tests for the transcript's scroll contract, run in
// Chromium (vitest.browser.config.ts) because jsdom has no layout engine.

afterEach(() => {
  cleanup();
});

describe("transcript scroll contract (real layout)", () => {
  it("opens a long transcript at the bottom", async () => {
    const { container } = render(<Transcript rows={makeRows(200)} />);
    await vi.waitFor(() => expect(distanceFromBottom(scroller(container))).toBeLessThanOrEqual(1));
  });

  it("stays pinned to the bottom while rows arrive", async () => {
    const rows = makeRows(200);
    const { container, rerender } = render(<Transcript rows={rows} />);
    await vi.waitFor(() => expect(distanceFromBottom(scroller(container))).toBeLessThanOrEqual(1));

    rerender(<Transcript rows={[...rows, ...makeRows(5, 200)]} />);
    await frames();
    await vi.waitFor(() => expect(distanceFromBottom(scroller(container))).toBeLessThanOrEqual(1));
  });

  it("stays pinned to the bottom while the live tail grows", async () => {
    const rows = makeRows(200);
    const { container, rerender } = render(<Transcript rows={rows} />);
    await vi.waitFor(() => expect(distanceFromBottom(scroller(container))).toBeLessThanOrEqual(1));

    rerender(<Transcript rows={grownTail(rows, 600)} />);
    await frames(10);
    await vi.waitFor(() => expect(distanceFromBottom(scroller(container))).toBeLessThanOrEqual(1));
  });

  // LegendList 3.3 kept the tail's top anchored here and ended `growth` px above
  // the bottom (the "long replies detach from the bottom" class, #1089).
  it("stays pinned when the tail grows right after an append", async () => {
    const rows = makeRows(200);
    const { container, rerender } = render(<Transcript rows={rows} estimatedItemSize={72} />);
    await vi.waitFor(() => expect(distanceFromBottom(scroller(container))).toBeLessThanOrEqual(1));

    const appended = [...rows, ...makeRows(5, 200)];
    rerender(<Transcript rows={appended} estimatedItemSize={72} />);
    await frames();
    await vi.waitFor(() => expect(distanceFromBottom(scroller(container))).toBeLessThanOrEqual(1));

    const growth = 600;
    rerender(<Transcript rows={grownTail(appended, growth)} estimatedItemSize={72} />);
    await frames(10);
    expect(distanceFromBottom(scroller(container))).toBeLessThanOrEqual(1);
  });

  // LegendList keeps measuring rows above the reader for a while after a jump
  // and moves scrollTop to match, so what must hold still is the reader's row.
  it.each([1, 3, 6, 20])(
    "does not move a reader who scrolled up when new rows arrive %i frames later",
    async (wait) => {
      const rows = makeRows(200);
      const { container, rerender } = render(<Transcript rows={rows} />);
      const element = await pinnedScroller(container);
      await scrollReader(element, Math.floor(element.scrollHeight / 3));
      await frames(wait);
      const anchor = firstVisibleRow(container, element);
      const reader = { id: anchor.dataset.row!, offset: rowOffset(anchor, element) };

      rerender(<Transcript rows={[...rows, ...makeRows(10, 200)]} />);
      for (let frame = 0; frame < 20; frame += 1) {
        await frames(1);
        expect(driftOf(container, element, reader)).toBeLessThanOrEqual(1);
      }
      expect(distanceFromBottom(element)).toBeGreaterThan(VIEWPORT);
    },
  );

  // The browser has moved the content, but its scroll event is still queued.
  it.each(["new rows arrive", "the last row grows"])(
    "lets a reader leave the bottom in the same frame that %s",
    async (change) => {
      const rows = makeRows(200);
      const { container, rerender } = render(<Transcript rows={rows} />);
      const element = await pinnedScroller(container);
      await frames(20);
      element.scrollTop -= 60;
      const anchor = firstVisibleRow(container, element);
      const reader = { id: anchor.dataset.row!, offset: rowOffset(anchor, element) };

      const next =
        change === "new rows arrive" ? [...rows, ...makeRows(10, 200)] : grownTail(rows, 300);
      rerender(<Transcript rows={next} />);
      await frames(20);
      expect(driftOf(container, element, reader)).toBeLessThanOrEqual(1);
      expect(distanceFromBottom(element)).toBeGreaterThan(300);
    },
  );
});

describe("transcript history paging, reply space and hidden panes", () => {
  it("keeps a reader's row anchored when older history is prepended", async () => {
    const rows = makeRows(200);
    const { container, rerender } = render(<Transcript rows={rows} />);
    const element = await vi.waitFor(() => {
      const found = scroller(container);
      expect(distanceFromBottom(found)).toBeLessThanOrEqual(1);
      return found;
    });

    await frames();
    await scrollReader(element, Math.floor(element.scrollHeight / 3));
    await frames();
    expect(distanceFromBottom(element)).toBeGreaterThan(VIEWPORT);
    const reader = firstVisibleRow(container, element);
    const readerId = reader.dataset.row!;
    const readerOffset = rowOffset(reader, element);

    rerender(<Transcript rows={[...makeOlderRows(50), ...rows]} />);
    await frames(10);

    expect(
      Math.abs(rowOffset(rowById(container, readerId), element) - readerOffset),
    ).toBeLessThanOrEqual(1);
    expect(distanceFromBottom(element)).toBeGreaterThan(VIEWPORT);
  });

  it("stays pinned to the bottom when older history is prepended", async () => {
    const rows = makeRows(200);
    const { container, rerender } = render(<Transcript rows={rows} />);
    const element = await vi.waitFor(() => {
      const found = scroller(container);
      expect(distanceFromBottom(found)).toBeLessThanOrEqual(1);
      return found;
    });

    rerender(<Transcript rows={[...makeOlderRows(50), ...rows]} />);
    await vi.waitFor(() => expect(distanceFromBottom(element)).toBeLessThanOrEqual(1));
  });

  it("does not request older history while pinned, then requests it at the top", async () => {
    const onStartReached = vi.fn<NonNullable<LegendListProps<Row>["onStartReached"]>>();
    const rows = makeRows(200);
    const { container } = render(<Transcript rows={rows} onStartReached={onStartReached} />);
    const element = await vi.waitFor(() => {
      const found = scroller(container);
      expect(distanceFromBottom(found)).toBeLessThanOrEqual(1);
      return found;
    });

    onStartReached.mockClear();
    await frames(6);
    expect(onStartReached).not.toHaveBeenCalled();

    await scrollReader(element, 0);
    await vi.waitFor(() => expect(onStartReached).toHaveBeenCalled());
  });

  it("keeps the reader's row when history prepends after reaching the start", async () => {
    const onStartReached = vi.fn<NonNullable<LegendListProps<Row>["onStartReached"]>>();
    const rows = makeRows(200);
    const { container, rerender } = render(
      <Transcript rows={rows} onStartReached={onStartReached} />,
    );
    const element = await vi.waitFor(() => {
      const found = scroller(container);
      expect(distanceFromBottom(found)).toBeLessThanOrEqual(1);
      return found;
    });

    onStartReached.mockClear();
    await frames(6);
    expect(onStartReached).not.toHaveBeenCalled();
    await scrollReader(element, 0);
    await vi.waitFor(() => expect(onStartReached).toHaveBeenCalled());
    await frames();

    const reader = firstVisibleRow(container, element);
    const readerId = reader.dataset.row!;
    expect(readerId).toBe("row-0");
    const readerOffset = rowOffset(reader, element);

    rerender(<Transcript rows={[...makeOlderRows(50), ...rows]} onStartReached={onStartReached} />);
    await frames(10);

    expect(
      Math.abs(rowOffset(rowById(container, readerId), element) - readerOffset),
    ).toBeLessThanOrEqual(1);
    expect(element.scrollTop).toBeGreaterThan(0);
  });

  it("parks the anchored prompt at the top when scrolled to the end", async () => {
    const { onReady, anchoredEndSpace } = anchoredEndSpaceFixture();
    const rows = makeRows(200);
    const { container } = render(<Transcript rows={rows} anchoredEndSpace={anchoredEndSpace} />);
    const element = await vi.waitFor(() => scroller(container));
    await vi.waitFor(() => expect(onReady).toHaveBeenCalled());
    const ready = onReady.mock.lastCall?.[0];
    expect(ready?.anchorKey).toBe("row-198");
    expect(ready?.size).toBeGreaterThan(0);
    await frames();

    await scrollReader(element, element.scrollHeight);
    await frames();

    expect(Math.abs(rowOffset(rowById(container, "row-198"), element))).toBeLessThanOrEqual(1);
  });

  it("keeps the prompt parked while the reply still fits its reserved space", async () => {
    const { onReady, anchoredEndSpace, currentSize } = anchoredEndSpaceFixture();
    const rows = makeRows(200);
    const { container, rerender } = render(
      <Transcript rows={rows} anchoredEndSpace={anchoredEndSpace} />,
    );
    const element = await vi.waitFor(() => scroller(container));
    await vi.waitFor(() => expect(onReady).toHaveBeenCalled());
    await frames();
    await scrollReader(element, element.scrollHeight);
    await frames();
    const parkedOffset = rowOffset(rowById(container, "row-198"), element);

    rerender(<Transcript rows={grownTail(rows, 100)} anchoredEndSpace={anchoredEndSpace} />);
    await vi.waitFor(() => {
      const size = currentSize();
      expect(size).toBeDefined();
      expect(Math.abs(size! - 171)).toBeLessThanOrEqual(1);
    });
    await frames(10);

    expect(
      Math.abs(rowOffset(rowById(container, "row-198"), element) - parkedOffset),
    ).toBeLessThanOrEqual(1);
  });

  it("follows the reply's tail once it outgrows the reserved space", async () => {
    const { onReady, onSizeChanged, anchoredEndSpace } = anchoredEndSpaceFixture();
    const rows = makeRows(200);
    const { container, rerender } = render(
      <Transcript rows={rows} anchoredEndSpace={anchoredEndSpace} />,
    );
    const element = await vi.waitFor(() => scroller(container));
    await vi.waitFor(() => expect(onReady).toHaveBeenCalled());
    await frames();
    await scrollReader(element, element.scrollHeight);
    await frames();

    rerender(<Transcript rows={grownTail(rows, 600)} anchoredEndSpace={anchoredEndSpace} />);
    await vi.waitFor(() => expect(onSizeChanged).toHaveBeenLastCalledWith(0));
    await frames(10);
    await vi.waitFor(() => expect(distanceFromBottom(element)).toBeLessThanOrEqual(1));
  });

  it("recomputes the anchored end space when the footer resizes", async () => {
    const { onReady, anchoredEndSpace, currentSize } = anchoredEndSpaceFixture();
    const rows = makeRows(200);
    const { container, rerender } = render(
      <Transcript rows={rows} anchoredEndSpace={anchoredEndSpace} footerHeight={20} />,
    );
    await vi.waitFor(() => scroller(container));
    await vi.waitFor(() => expect(onReady).toHaveBeenCalled());
    await frames();
    await vi.waitFor(() => expect(currentSize()).toBeGreaterThan(0));
    const expected = currentSize()! - 100;

    rerender(<Transcript rows={rows} anchoredEndSpace={anchoredEndSpace} footerHeight={120} />);
    await vi.waitFor(() => {
      const sizeAfter = currentSize();
      expect(sizeAfter).toBeDefined();
      expect(Math.abs(sizeAfter! - expected)).toBeLessThanOrEqual(1);
    });
  });

  it("restores a reader's row after the pane is hidden and shown", async () => {
    const rows = makeRows(200);
    const { container, rerender } = render(<Transcript rows={rows} />);
    const element = await vi.waitFor(() => {
      const found = scroller(container);
      expect(distanceFromBottom(found)).toBeLessThanOrEqual(1);
      return found;
    });

    await frames();
    await scrollReader(element, Math.floor(element.scrollHeight / 3));
    await frames();
    expect(distanceFromBottom(element)).toBeGreaterThan(VIEWPORT);
    const reader = firstVisibleRow(container, element);
    const readerId = reader.dataset.row!;
    const readerOffset = rowOffset(reader, element);
    const appended = [...rows, ...makeRows(10, 200)];

    rerender(<Transcript rows={appended} hidden />);
    await frames(4);
    rerender(<Transcript rows={appended} />);
    await frames(10);

    const elementAfter = element.isConnected ? element : scroller(container);
    expect(
      Math.abs(rowOffset(rowById(container, readerId), elementAfter) - readerOffset),
    ).toBeLessThanOrEqual(1);
    expect(distanceFromBottom(elementAfter)).toBeGreaterThan(VIEWPORT);
  });

  it("stays pinned to the bottom across hide and show with appended rows", async () => {
    const rows = makeRows(200);
    const { container, rerender } = render(<Transcript rows={rows} />);
    const element = await vi.waitFor(() => {
      const found = scroller(container);
      expect(distanceFromBottom(found)).toBeLessThanOrEqual(1);
      return found;
    });
    const appended = [...rows, ...makeRows(10, 200)];

    rerender(<Transcript rows={appended} hidden />);
    await frames(4);
    rerender(<Transcript rows={appended} />);
    await vi.waitFor(() => expect(distanceFromBottom(element)).toBeLessThanOrEqual(1));
  });
});
