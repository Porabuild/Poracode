import { useLayoutEffect } from "react";
import { act, render, renderHook } from "@testing-library/react";
import { createRequire } from "node:module";
import { flushSync } from "react-dom";
import { describe, expect, it, vi } from "vitest";
import { LegendList, type AnchoredEndSpaceConfig } from "@legendapp/list/react";
import { ContentSizeCommitSignal } from "./ContentSizeCommitSignal";
import { PROMPT_FLOOR_CSS_VAR, usePromptReserveFloor } from "./usePromptReserveFloor";
import type { Row } from "./legendListMeasurementFixtures";
import {
  useCaptureContext,
  ProbeRow,
  ObservedProbeRow,
  rows,
  context,
  state,
  settle,
  snapshotEntry,
  queuedDelivery,
  elementFor,
  measure,
  assertOnlyCurrent,
  mount,
  setViewportWidth,
  setViewportHeight,
  fixture,
  contentSizer,
  committedContentSize,
  deliverFirstObservations,
} from "./legendListMeasurementFixtures";

describe("actual LegendList measurement retirement", () => {
  it("shrinks prompt trailing space as the reply grows without moving the prompt", () => {
    const onSizeChanged = vi.fn<(size: number) => void>();
    const view = mount(rows(0, 2), {
      anchoredEndSpace: { anchorIndex: 1, anchorOffset: 0, onSizeChanged },
    });
    view.update(rows(0, 2));
    settle();
    expect(onSizeChanged).toHaveBeenLastCalledWith(200);
    view.scroll(40);
    view.update(rows(0, 3));
    settle();
    measure("row-2", 180);
    settle();
    expect(onSizeChanged).toHaveBeenLastCalledWith(20);
    expect(view.offset("row-1")).toBe(0);
    measure("row-2", 250);
    settle();
    expect(onSizeChanged).toHaveBeenLastCalledWith(0);
    expect(view.offset("row-1")).toBe(0);
  });

  it("recomputes prompt trailing space when only the list footer resizes", () => {
    const onSizeChanged = vi.fn<(size: number) => void>();
    fixture.heights.set("footer", 30);
    const view = mount(rows(0, 2), {
      anchoredEndSpace: { anchorIndex: 1, anchorOffset: 0, onSizeChanged },
      ListFooterComponent: () => <div data-row="footer" />,
    });
    // The library wraps ListFooterComponent in its own measured LayoutView.
    const footerContainer =
      document.querySelector<HTMLElement>("[data-row='footer']")!.parentElement!;
    const resizeFooter = (height: number) => {
      fixture.heights.set("footer", height);
      queuedDelivery([snapshotEntry(footerContainer)])();
      settle();
    };
    // A same-data props refresh lands the first ready end-space computation
    // (rows measured at mount, footer measured as 30): 240 - 40 - 30.
    view.update(rows(0, 2));
    settle();
    expect(onSizeChanged).toHaveBeenLastCalledWith(170);
    resizeFooter(70);
    expect(onSizeChanged).toHaveBeenLastCalledWith(130);
    resizeFooter(10);
    expect(onSizeChanged).toHaveBeenLastCalledWith(190);
  });

  it("shrinks prompt trailing space when an appended reply row measures exactly at its estimate", () => {
    const onSizeChanged = vi.fn<(size: number) => void>();
    const view = mount(rows(0, 2), {
      anchoredEndSpace: { anchorIndex: 1, anchorOffset: 0, onSizeChanged },
    });
    view.update(rows(0, 2));
    settle();
    expect(onSizeChanged).toHaveBeenLastCalledWith(200);
    view.update(rows(0, 3));
    settle();
    measure("row-2", 40);
    settle();
    expect(onSizeChanged).toHaveBeenLastCalledWith(160);
  });

  it("reports a new prompt's trailing space when its first measurement matches the estimate", () => {
    const onSizeChanged = vi.fn<(size: number) => void>();
    const onReady = vi.fn<NonNullable<AnchoredEndSpaceConfig["onReady"]>>();
    const view = mount(rows(0, 2), {
      anchoredEndSpace: { anchorIndex: 2, anchorOffset: 0, onSizeChanged, onReady },
    });
    view.update(rows(0, 2));
    settle();
    view.update(rows(0, 3));
    settle();
    measure("row-2", 40);
    settle();
    expect(onSizeChanged).toHaveBeenLastCalledWith(200);
    expect(onReady).toHaveBeenLastCalledWith({ anchorIndex: 2, anchorKey: "row-2", size: 200 });
  });

  it("applies the prompt floor and follows the anchored row's position", () => {
    mount(rows(0, 3), {});
    settle();
    const content = document.querySelector<HTMLElement>(".legend-list-content-container")!;
    const contentElementRef = { current: content };
    const { unmount } = renderHook(() =>
      usePromptReserveFloor({
        anchorKey: "row-1",
        listRef: fixture.listRef,
        contentElementRef,
      }),
    );
    expect(content.style.getPropertyValue(PROMPT_FLOOR_CSS_VAR)).toBe("40px");
    measure("row-0", 90);
    settle();
    expect(content.style.getPropertyValue(PROMPT_FLOOR_CSS_VAR)).toBe("90px");
    unmount();
    expect(content.style.getPropertyValue(PROMPT_FLOOR_CSS_VAR)).toBe("");
  });

  it.each([false, true])(
    "honors explicit parent width over a measured bootstrap width, explicit=%s",
    (explicit) => {
      const view = mount(rows(), explicit ? { style: { width: "100%" } } : {});
      setViewportWidth(0);
      queuedDelivery([snapshotEntry(view.scrollElement)])();
      settle();
      act(() => fixture.listRef.current!.setItemSize("row-1", { height: 40, width: 46 }));
      settle();

      expect(view.scrollElement.style.width).toBe(explicit ? "100%" : "46px");

      setViewportWidth(920);
      queuedDelivery([snapshotEntry(view.scrollElement)])();
      settle();
      expect(view.scrollElement.style.width).toBe(explicit ? "100%" : "46px");
    },
  );

  it("prunes both maps after a prefix revision and preserves an old reader's anchor, offscreen measurements, averages and list identity", () => {
    const data = rows();
    const view = mount(data);
    measure("row-1", 63);
    settle();
    view.scroll(1223);
    const anchor = state().data[state().start]!.id;
    const beforeOffset = view.offset(anchor);
    const originalContext = context();
    // Measure an offscreen survivor through the existing public setter.
    act(() => fixture.listRef.current!.setItemSize("row-70", { height: 73, width: 600 }));
    const known = new Map(context().state.sizesKnown);
    const estimates = new Map(context().state.sizes);
    const averages = structuredClone(context().state.averageSizes);
    for (const prefix of [15, 23, 26]) {
      const next = data.slice(prefix);
      view.update(next);
      settle();
      assertOnlyCurrent(next);
      expect(context()).toBe(originalContext);
      expect(view.offset(anchor)).toBeCloseTo(beforeOffset, 1);
      expect(state().scroll).toBeCloseTo(view.scrollElement.scrollTop, 1);
      const currentIds = new Set(next.map((item) => item.id));
      for (const [id, size] of [...known].filter(([key]) => currentIds.has(key))) {
        expect(context().state.sizesKnown.get(id)).toBe(size);
      }
      for (const [id, size] of [...estimates].filter(([key]) => currentIds.has(key))) {
        expect(context().state.sizes.get(id)).toBe(size);
      }
      expect(context().state.averageSizes).toEqual(averages);
    }
  });

  it("retains current bottom position across repeated prefix retirement and append", () => {
    let data = rows();
    const view = mount(data, {
      initialScrollAtEnd: true,
      maintainScrollAtEnd: {
        on: { dataChange: true, itemLayout: true, layout: true },
        animated: false,
      },
      maintainScrollAtEndThreshold: 0,
    });
    for (let iteration = 0; iteration < 5; iteration += 1) {
      expect(state().contentLength - state().scroll - state().scrollLength).toBeCloseTo(0, 1);
      data = data.slice(8);
      view.update(data);
      settle();
      assertOnlyCurrent(data);
      expect(state().contentLength - view.scrollElement.scrollTop - fixture.height).toBeCloseTo(
        0,
        1,
      );
      data = [...data, ...rows(80 + iteration * 8, 88 + iteration * 8)];
      view.update(data);
      settle();
      assertOnlyCurrent(data);
      expect(state().contentLength - view.scrollElement.scrollTop - fixture.height).toBeCloseTo(
        0,
        1,
      );
    }
    const tail = data.at(-1)!.id;
    for (const height of [90, 25]) {
      measure(tail, height);
      settle();
      expect(context().state.sizesKnown.get(tail)).toBe(height);
      expect(state().contentLength - view.scrollElement.scrollTop - fixture.height).toBeCloseTo(
        0,
        1,
      );
    }
  });

  it("remeasures reinserted IDs after a prepend without disturbing the surviving anchor", () => {
    const data = rows();
    const view = mount(data);
    measure("row-1", 90);
    settle();
    view.scroll(900);
    const anchor = state().data[state().start]!.id;
    const offset = view.offset(anchor);
    const retained = data.slice(12);
    view.update(retained);
    settle();
    assertOnlyCurrent(retained);
    expect(view.offset(anchor)).toBeCloseTo(offset, 1);
    fixture.heights.set("row-1", 25);
    const prepended = [data[1]!, ...retained];
    view.update(prepended);
    settle();
    expect(view.offset(anchor)).toBeCloseTo(offset, 1);
    expect(context().state.sizesKnown.has("row-1")).toBe(false);
    assertOnlyCurrent(prepended);
    view.scroll(0);
    settle();
    expect(context().state.sizesKnown.get("row-1")).toBe(25);
    assertOnlyCurrent(prepended);
  });

  it("uses a surviving visible anchor when the old anchor itself is removed", () => {
    const data = rows();
    const view = mount(data);
    view.scroll(805);
    view.update(data.slice(2));
    settle();
    const visible = [...context().state.idsInView];
    expect(visible.length).toBeGreaterThan(2);
    const removed = context().state.mvcpAnchorLock!.id;
    expect(visible).toContain(removed);
    const survivor = visible.find((id) => id !== removed)!;
    const before = view.offset(survivor);
    const next = data.filter((item) => item.id !== removed && Number(item.id.slice(4)) >= 8);
    view.update(next);
    settle();
    assertOnlyCurrent(next);
    expect(view.offset(survivor)).toBeCloseTo(before, 1);
  });

  it.each([false, true])(
    "preserves growth, confirmed shrink and width/font remeasurement with reversed observer order=%s",
    (reverse) => {
      const data = rows();
      const view = mount(data);
      view.scroll(800);
      const anchor = state().data[state().start]!.id;
      const before = view.offset(anchor);
      const preceding = `row-${Number(anchor.slice(4)) - 1}`;
      const rowElement = elementFor(preceding);
      fixture.heights.set(preceding, 95);
      setViewportWidth(420);
      queuedDelivery([snapshotEntry(view.scrollElement), snapshotEntry(rowElement)], reverse)();
      settle();
      expect(context().state.sizesKnown.get(preceding)).toBe(95);
      expect(view.offset(anchor)).toBeCloseTo(before, 1);
      fixture.heights.set(preceding, 28);
      queuedDelivery([snapshotEntry(rowElement), snapshotEntry(view.scrollElement)], reverse)();
      settle();
      expect(context().state.sizesKnown.get(preceding)).toBe(28);
      expect(view.offset(anchor)).toBeCloseTo(before, 1);
      assertOnlyCurrent(data);
    },
  );

  it("reports a removed row as unlisted as soon as its revision commits", () => {
    // setItemSize accepts any key and adds it to the total. MessageList checks
    // this lookup first, so a late row measurement cannot stretch the scroll range.
    const data = rows();
    const view = mount(data);
    expect(state().indexByKey("row-1")).toBe(1);
    const next = data.slice(10);
    view.update(next);
    expect(state().indexByKey("row-1")).toBeUndefined();
    expect(state().indexByKey("row-10")).toBe(0);
    settle();
    assertOnlyCurrent(next);
  });

  it("uses valid border-box resizes of a mounted row without any geometry read", () => {
    const view = mount(rows(), { maintainVisibleContentPosition: false });
    const element = elementFor("row-1");
    const geometry = vi.mocked(HTMLElement.prototype.getBoundingClientRect);
    geometry.mockClear();
    for (const height of [60, 75]) {
      fixture.heights.set("row-1", height);
      queuedDelivery([{ target: element, height, width: fixture.width }])();
      settle();
      expect(context().state.sizesKnown.get("row-1")).toBe(height);
      expect(elementFor("row-1")).toBe(element);
      expect(geometry).not.toHaveBeenCalled();
    }
    view.unmount();
  });

  it("reads geometry only at the existing deferred shrink confirmation", () => {
    const view = mount(rows(), { maintainVisibleContentPosition: false });
    view.scroll(0);
    const element = elementFor("row-1");
    measure("row-1", 95);
    settle();
    const geometry = vi.mocked(HTMLElement.prototype.getBoundingClientRect);
    geometry.mockClear();
    fixture.heights.set("row-1", 32);
    queuedDelivery([{ target: element, height: 32, width: fixture.width }])();
    expect(geometry).not.toHaveBeenCalled();
    expect(context().state.sizesKnown.get("row-1")).toBe(95);
    settle();
    expect(context().state.sizesKnown.get("row-1")).toBe(32);
    expect(geometry).toHaveBeenCalledTimes(1);
  });

  it("ignores a late resize of a removed row's element and keeps the border-box fast path", () => {
    const data = rows();
    const view = mount(data, { maintainVisibleContentPosition: false });
    const oldElement = elementFor("row-1");
    const late = queuedDelivery([{ target: oldElement, height: 999, width: fixture.width }]);
    view.update(data.slice(12));
    settle();
    expect(oldElement.isConnected).toBe(false);
    const geometry = vi.mocked(HTMLElement.prototype.getBoundingClientRect);
    geometry.mockClear();
    late();
    settle();
    assertOnlyCurrent(data.slice(12));
    const currentId = "row-13";
    expect(state().sizes.get(currentId)).toBe(40);
    expect(geometry).not.toHaveBeenCalled();
    fixture.heights.set(currentId, 65);
    queuedDelivery([{ target: elementFor(currentId), height: 65, width: fixture.width }])();
    settle();
    expect(state().sizes.get(currentId)).toBe(65);
    expect(geometry).not.toHaveBeenCalled();
    assertOnlyCurrent(data.slice(12));
  });

  it.each(["before", "after"])(
    "handles old-node ResizeObserver delivery %s prefix reconciliation",
    (order) => {
      const data = rows();
      const view = mount(data, { maintainVisibleContentPosition: false });
      const oldElement = elementFor("row-1");
      const late = queuedDelivery([snapshotEntry(oldElement, 999)]);
      const next = data.slice(12);
      if (order === "before") late();
      view.update(next);
      if (order === "after") late();
      settle();
      expect(oldElement.isConnected).toBe(false);
      expect(next.map((_, index) => state().sizeAtIndex(index))).not.toContain(999);
      assertOnlyCurrent(next);
    },
  );

  it("drops deferred shrink ownership after removal/reinsert and still accepts a later current shrink", () => {
    const data = rows();
    const view = mount(data, { maintainVisibleContentPosition: false });
    const original = elementFor("row-1");
    view.scroll(0);
    measure("row-1", 95);
    settle();
    measure("row-1", 20);
    expect(context().state.sizesKnown.get("row-1")).toBe(95); // waiting for its RAF
    view.update(data.slice(12));
    // Reuse the same ID before the queued shrink's confirmation frame.
    fixture.heights.set("row-1", 65);
    view.update([data[1]!, ...data.slice(12)]);
    settle();
    expect(context().state.sizesKnown.get("row-1")).toBe(65);
    expect(original.isConnected).toBe(false);
    expect(elementFor("row-1").isConnected).toBe(true);
    view.scroll(0);
    measure("row-1", 32);
    expect(context().state.sizesKnown.get("row-1")).toBe(65);
    settle();
    expect(context().state.sizesKnown.get("row-1")).toBe(32);
    assertOnlyCurrent([data[1]!, ...data.slice(12)]);
  });

  it("rejects a queued batch measurement if an earlier size callback removes its row", () => {
    let onChange: (() => void) | undefined;
    const data = rows();
    const view = mount(data, {
      onItemSizeChanged: () => onChange?.(),
      maintainVisibleContentPosition: false,
    });
    const first = elementFor("row-0");
    const second = elementFor("row-1");
    fixture.heights.set("row-0", 80);
    fixture.heights.set("row-1", 900);
    onChange = () => {
      onChange = undefined;
      flushSync(() => view.update(data.slice(12)));
    };
    queuedDelivery([snapshotEntry(first), snapshotEntry(second)])();
    settle();
    const next = data.slice(12);
    expect(next.map((_, index) => state().sizeAtIndex(index))).not.toContain(900);
    assertOnlyCurrent(next);
  });

  it("retires the final rows on an empty revision and measures subsequent data afresh", () => {
    const data = rows(0, 10);
    const view = mount(data);
    measure("row-1", 90);
    settle();
    view.update([]);
    settle();
    assertOnlyCurrent([]);
    expect(state().contentLength).toBe(0);
    fixture.heights.set("row-1", 25);
    view.update([data[1]!]);
    settle();
    expect(context().state.sizesKnown.get("row-1")).toBe(25);
  });

  it.each(["grow", "shrink"])(
    "settles on the new element's height after a queued %s, remove/replace/reinsert of the same ID",
    (mode) => {
      let onChange: (() => void) | undefined;
      const data = rows();
      const view = mount(data, {
        maintainVisibleContentPosition: false,
        onItemSizeChanged: () => onChange?.(),
      });
      view.scroll(0);
      if (mode === "shrink") {
        measure("row-0", 95);
        measure("row-1", 95);
        settle();
      }
      const first = elementFor("row-0");
      const second = elementFor("row-1");
      fixture.heights.set("row-0", mode === "grow" ? 80 : 20);
      fixture.heights.set("row-1", mode === "grow" ? 900 : 21);
      let didReassign = false;
      onChange = () => {
        onChange = undefined;
        flushSync(() =>
          view.update(data.map((item) => (item.id === "row-1" ? { id: "replacement" } : item))),
        );
        fixture.heights.set("row-1", 65);
        flushSync(() => view.update([...data]));
        didReassign = true;
        expect(second.isConnected).toBe(false);
      };
      queuedDelivery([snapshotEntry(first), snapshotEntry(second)])();
      // A shrink waits for its confirmation frame, so nothing has changed yet.
      const shrinkIsHeld = !didReassign && context().state.sizesKnown.get("row-1") === 95;
      expect(shrinkIsHeld).toBe(mode === "shrink");
      settle(mode === "shrink" ? 1 : 0);
      expect(didReassign).toBe(true);
      // The queued height can land on the reinserted row first, because only a
      // synchronous onItemSizeChanged (which MessageList never passes) can swap
      // rows inside a batch. The new element's first delivery must replace it.
      deliverFirstObservations(["row-1"]);
      settle();
      expect(context().state.sizesKnown.get("row-1")).toBe(65);
      assertOnlyCurrent(data);
    },
  );

  it("keeps measurements and elements through nonstructural renders", () => {
    const data = rows();
    const view = mount(data, { itemsAreEqual: (a, b) => a.id === b.id });
    measure("row-1", 60);
    settle();
    const element = elementFor("row-1");
    const refreshed = data.map((item) => ({ ...item }));
    view.update(refreshed);
    settle();
    expect(elementFor("row-1")).toBe(element);
    expect(state().sizes.get("row-1")).toBe(60);
    assertOnlyCurrent(refreshed);
    const next = refreshed.slice(3);
    view.update(next);
    settle();
    assertOnlyCurrent(next);
  });

  it("retires estimates at an accepted zero-viewport revision before initial container allocation", () => {
    setViewportHeight(0);
    const data = rows();
    function ProbeHeader() {
      useCaptureContext();
      return null;
    }
    const props = {
      ref: fixture.listRef,
      keyExtractor: (item: Row) => item.id,
      renderItem: ({ item }: { item: Row }) => <ProbeRow item={item} />,
      estimatedItemSize: 40,
      estimatedListSize: { width: 600, height: 0 },
      recycleItems: false,
      ListHeaderComponent: ProbeHeader,
    };
    const view = render(<LegendList {...props} data={data} data-testid="scroller" />);
    expect(context().state.sizes.size).toBe(80);
    expect(context().state.sizesKnown.size).toBe(0);
    const next = data.slice(30);
    view.rerender(<LegendList {...props} data={next} data-testid="scroller" />);
    expect([...context().state.sizes.keys()].filter((id) => Number(id.slice(4)) < 30)).toEqual([]);
    setViewportHeight(240);
    queuedDelivery([snapshotEntry(view.getByTestId("scroller"))])();
    settle();
    assertOnlyCurrent(next);
    expect(state().contentLength).toBe(50 * 40);
    expect(context().state.sizesKnown.size).toBeGreaterThan(0);
  });
});

describe("actual LegendList content-size commits", () => {
  it.each([false, true])(
    "signals the committed DOM axis size after an earlier model publication: horizontal=%s",
    (horizontal) => {
      fixture.contentGeometryFromDom = true;
      const committed: { model: number; dom: number }[] = [];
      const onCommit = vi.fn<() => void>(() => {
        expect(contentSizer().isConnected).toBe(true);
        committed.push({ model: state().contentLength, dom: committedContentSize(horizontal) });
      });
      mount(rows(0, 4), { horizontal }, onCommit);
      onCommit.mockClear();
      committed.length = 0;
      const before = committedContentSize(horizontal);
      const publications: { model: number; dom: number }[] = [];
      const unsubscribe = state().listen("totalSize", () => {
        publications.push({ model: state().contentLength, dom: committedContentSize(horizontal) });
        expect(onCommit).not.toHaveBeenCalled();
      });

      act(() => {
        fixture.listRef.current!.setItemSize("row-0", {
          height: 100,
          width: fixture.width + 100,
        });
        // React has scheduled the external-store render; its DOM mutation has
        // not committed merely because the model setter finished.
        expect(committedContentSize(horizontal)).toBe(before);
        expect(onCommit).not.toHaveBeenCalled();
      });
      unsubscribe();

      expect(publications.length).toBeGreaterThan(0);
      expect(publications.every(({ model, dom }) => model > before && dom === before)).toBe(true);
      expect(onCommit).toHaveBeenCalled();
      expect(committed.every(({ model, dom }) => model === dom)).toBe(true);
      expect(committed.at(-1)!.dom).toBeGreaterThan(before);
    },
  );

  it.each(["library-first", "app-first"] as const)(
    "commits current DOM after connected row observation in %s order",
    (order) => {
      fixture.contentGeometryFromDom = true;
      const data = rows(0, 4);
      const onCommit = vi.fn<() => number>(() => committedContentSize());
      mount(
        data,
        {
          renderItem: ({ item, index }) => (
            <ObservedProbeRow item={item} isLastEntry={index === data.length - 1} />
          ),
        },
        onCommit,
      );
      const libraryElement = elementFor("row-3");
      const appElement = libraryElement.querySelector<HTMLElement>("[data-row='row-3']")!;
      expect(appElement).not.toBe(libraryElement);
      const before = committedContentSize();
      onCommit.mockClear();
      const publications: number[] = [];
      const unsubscribe = state().listen("totalSize", () => {
        publications.push(committedContentSize());
        expect(onCommit).not.toHaveBeenCalled();
      });
      fixture.heights.set("row-3", 120);

      queuedDelivery(
        [snapshotEntry(libraryElement), snapshotEntry(appElement)],
        false,
        order === "library-first" ? libraryElement : appElement,
      )();
      unsubscribe();

      expect(publications).toEqual([before]);
      expect(state().sizes.get("row-3")).toBe(120);
      expect(onCommit).toHaveLastReturnedWith(before + 80);
      expect(committedContentSize()).toBe(before + 80);
    },
  );

  it("reports a height restored before the signal subscribes", () => {
    fixture.contentGeometryFromDom = true;
    for (const { id } of rows(0, 4)) fixture.heights.set(id, 90);
    const onCommit = vi.fn<() => number>(() => committedContentSize());
    function RestoreHeights() {
      // MessageList restores cached row heights in a layout effect on reopen.
      useLayoutEffect(() => {
        for (const { id } of rows(0, 4))
          fixture.listRef.current!.setItemSize(id, { height: 90, width: fixture.width });
      }, []);
      return null;
    }
    render(
      <>
        <LegendList
          ref={fixture.listRef}
          data={rows(0, 4)}
          keyExtractor={(item) => item.id}
          renderItem={({ item }) => <div data-row={item.id} />}
          estimatedItemSize={40}
          estimatedListSize={{ height: fixture.height, width: fixture.width }}
          data-testid="scroller"
        />
        <ContentSizeCommitSignal listRef={fixture.listRef} onCommit={onCommit} />
        <RestoreHeights />
      </>,
    );
    settle();
    expect(committedContentSize()).toBe(4 * 90);
    expect(onCommit).toHaveLastReturnedWith(4 * 90);
  });

  it("reports the current layout to a replaced callback at an unchanged size", () => {
    fixture.contentGeometryFromDom = true;
    const original = vi.fn<() => void>();
    const view = mount(rows(0, 4), {}, original);
    const size = committedContentSize();
    const sizer = contentSizer();
    original.mockClear();
    const replacement = vi.fn<() => void>(() => {
      expect(contentSizer()).toBe(sizer);
      expect(committedContentSize()).toBe(size);
    });

    view.replaceCommitCallback(replacement);

    expect(replacement).toHaveBeenCalledOnce();
    expect(original).not.toHaveBeenCalled();
    view.replaceCommitCallback(undefined);
    act(() => fixture.listRef.current!.setItemSize("row-0", { height: 100, width: fixture.width }));
    expect(replacement).toHaveBeenCalledOnce();
    expect(original).not.toHaveBeenCalled();
  });

  it("keeps the legacy caller's sizing and positions without a commit callback", () => {
    fixture.contentGeometryFromDom = true;
    mount(rows(0, 4));
    const before = committedContentSize();

    act(() => fixture.listRef.current!.setItemSize("row-0", { height: 95, width: fixture.width }));
    settle();

    expect(committedContentSize()).toBe(before + 55);
    expect(state().contentLength).toBe(committedContentSize());
    expect(state().positionByKey("row-1")).toBe(95);
    expect(state().sizes.get("row-0")).toBe(95);
  });

  it("emits from the actual CommonJS React build's committed DOM sizer", () => {
    const { LegendList: CommonJsLegendList } = createRequire(import.meta.url)(
      "@legendapp/list/react",
    ) as { LegendList: typeof LegendList };
    fixture.contentGeometryFromDom = true;
    const onCommit = vi.fn<() => number>(() => committedContentSize());
    render(
      <>
        <CommonJsLegendList
          ref={fixture.listRef}
          data={rows(0, 4)}
          keyExtractor={(item) => item.id}
          renderItem={({ item }) => <div data-row={item.id} />}
          estimatedItemSize={40}
          estimatedListSize={{ height: fixture.height, width: fixture.width }}
          maintainVisibleContentPosition={false}
          data-testid="scroller"
        />
        <ContentSizeCommitSignal listRef={fixture.listRef} onCommit={onCommit} />
      </>,
    );
    settle();
    const before = committedContentSize();
    onCommit.mockClear();

    act(() => fixture.listRef.current!.setItemSize("row-0", { height: 90, width: fixture.width }));

    expect(onCommit).toHaveLastReturnedWith(before + 50);
  });
});
