import type { Ref } from "react";
import { act } from "@testing-library/react";
import { expect, vi } from "vitest";
import {
  LegendList,
  type AnchoredEndSpaceConfig,
  type LegendListProps,
  type LegendListRef,
} from "@legendapp/list/react";

// Shared by the real-layout LegendList suites. The props mirror MessageList's
// LegendList configuration.

export type Row = { id: string; height: number };

export const VIEWPORT = 400;

export function makeRows(count: number, start = 0): Row[] {
  return Array.from({ length: count }, (_, offset) => {
    const index = start + offset;
    return { id: `row-${index}`, height: 40 + ((index * 37) % 120) };
  });
}

export function makeOlderRows(count: number): Row[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `older-${index}`,
    height: 40 + ((index * 53) % 120),
  }));
}

export function anchoredEndSpaceFixture(anchorIndex = 198) {
  const onReady = vi.fn<NonNullable<AnchoredEndSpaceConfig["onReady"]>>();
  const onSizeChanged = vi.fn<NonNullable<AnchoredEndSpaceConfig["onSizeChanged"]>>();
  const anchoredEndSpace: AnchoredEndSpaceConfig = {
    anchorIndex,
    anchorOffset: 0,
    onReady,
    onSizeChanged,
  };
  const currentSize = (): number | undefined =>
    onSizeChanged.mock.lastCall?.[0] ?? onReady.mock.lastCall?.[0]?.size;
  return { onReady, onSizeChanged, anchoredEndSpace, currentSize };
}

export function Transcript({
  rows,
  onStartReached,
  anchoredEndSpace,
  footerHeight,
  hidden,
  height = VIEWPORT,
  threadId,
  listRef,
  onItemSizeChanged,
  estimatedItemSize = 59,
}: {
  rows: readonly Row[];
  onStartReached?: NonNullable<LegendListProps<Row>["onStartReached"]>;
  anchoredEndSpace?: AnchoredEndSpaceConfig;
  footerHeight?: number;
  hidden?: boolean;
  /** Pane height; 0 models a collapsed pane that still lays out. */
  height?: number;
  /** MessageList keys one mounted list by thread through `dataKey`. */
  threadId?: string;
  listRef?: Ref<LegendListRef>;
  onItemSizeChanged?: NonNullable<LegendListProps<Row>["onItemSizeChanged"]>;
  estimatedItemSize?: number;
}) {
  return (
    <div style={{ display: hidden ? "none" : "block" }}>
      <LegendList
        {...(listRef ? { ref: listRef } : {})}
        data={rows}
        {...(threadId !== undefined ? { dataKey: threadId } : {})}
        {...(onItemSizeChanged ? { onItemSizeChanged } : {})}
        estimatedItemSize={estimatedItemSize}
        initialScrollAtEnd
        keyExtractor={(row) => row.id}
        {...(anchoredEndSpace ? { anchoredEndSpace } : {})}
        maintainScrollAtEnd={
          anchoredEndSpace
            ? false
            : {
                animated: false,
                on: { dataChange: true, footerLayout: true, itemLayout: true, layout: true },
              }
        }
        maintainScrollAtEndThreshold={0}
        maintainVisibleContentPosition={{ data: true, size: true }}
        {...(onStartReached ? { onStartReached, onStartReachedThreshold: 0.75 } : {})}
        recycleItems={false}
        renderItem={({ item }) => (
          <div data-row={item.id} style={{ height: item.height, boxSizing: "border-box" }}>
            {item.id}
          </div>
        )}
        {...(footerHeight !== undefined
          ? { ListFooterComponent: <div data-footer style={{ height: footerHeight }} /> }
          : {})}
        style={{ height, width: 600 }}
      />
    </div>
  );
}

export function scroller(container: HTMLElement): HTMLElement {
  const candidates = [container, ...container.querySelectorAll<HTMLElement>("*")];
  const element = candidates.find((node) => {
    const overflow = getComputedStyle(node).overflowY;
    return (overflow === "auto" || overflow === "scroll") && node.scrollHeight > node.clientHeight;
  });
  if (!element) throw new Error("no scrollable transcript element");
  return element;
}

export function grownTail(rows: readonly Row[], growth: number): Row[] {
  return rows.map((row, index) =>
    index === rows.length - 1 ? { ...row, height: row.height + growth } : row,
  );
}

export function distanceFromBottom(element: HTMLElement): number {
  return element.scrollHeight - element.clientHeight - element.scrollTop;
}

export function firstVisibleRow(container: HTMLElement, element: HTMLElement): HTMLElement {
  const top = element.getBoundingClientRect().top;
  let best: HTMLElement | undefined;
  let bestOffset = Number.POSITIVE_INFINITY;
  for (const node of container.querySelectorAll<HTMLElement>("[data-row]")) {
    const offset = node.getBoundingClientRect().top - top;
    if (offset >= 0 && offset < bestOffset) {
      best = node;
      bestOffset = offset;
    }
  }
  if (!best) throw new Error("no visible row");
  return best;
}

export function rowById(container: HTMLElement, id: string): HTMLElement {
  const row = container.querySelector<HTMLElement>(`[data-row="${id}"]`);
  if (!row) throw new Error(`row ${id} is not rendered`);
  return row;
}

export function rowOffset(row: HTMLElement, element: HTMLElement): number {
  return row.getBoundingClientRect().top - element.getBoundingClientRect().top;
}

export async function scrollReader(element: HTMLElement, top: number) {
  await act(async () => {
    element.scrollTop = top;
    element.dispatchEvent(new Event("scroll"));
  });
}

export async function frames(count = 6) {
  for (let index = 0; index < count; index += 1) {
    await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  }
}

/** Rows intersecting the viewport, top to bottom. */
export function visibleRows(container: HTMLElement, element: HTMLElement): HTMLElement[] {
  const view = element.getBoundingClientRect();
  return [...container.querySelectorAll<HTMLElement>("[data-row]")]
    .filter((row) => {
      const rect = row.getBoundingClientRect();
      return rect.height > 0 && rect.bottom > view.top && rect.top < view.bottom;
    })
    .sort((left, right) => left.getBoundingClientRect().top - right.getBoundingClientRect().top);
}

/**
 * What a reader would see wrong in the viewport: rows out of order or missing,
 * rows at another row's height, gaps and overlaps. Empty when the layout is right.
 */
export function layoutProblems(
  container: HTMLElement,
  element: HTMLElement,
  data: readonly Row[],
): string[] {
  const visible = visibleRows(container, element);
  if (visible.length === 0) return ["no visible rows"];
  const first = data.findIndex((row) => row.id === visible[0]!.dataset.row);
  return visible.flatMap((row, index) => {
    const id = row.dataset.row!;
    const expected = data[first + index];
    if (first < 0 || expected?.id !== id) return [`${id} shown where ${expected?.id} belongs`];
    const rect = row.getBoundingClientRect();
    const next = visible[index + 1];
    const gap = next ? next.getBoundingClientRect().top - rect.bottom : 0;
    return [
      ...(Math.abs(rect.height - expected.height) > 1
        ? [`${id} is ${rect.height}px tall, not ${expected.height}px`]
        : []),
      ...(Math.abs(gap) > 1 ? [`${gap}px between ${id} and ${next!.dataset.row}`] : []),
    ];
  });
}

/** How far the row a reader was looking at has moved in the viewport. */
export function driftOf(
  container: HTMLElement,
  element: HTMLElement,
  reader: { id: string; offset: number },
): number {
  return Math.abs(rowOffset(rowById(container, reader.id), element) - reader.offset);
}

/** Render, wait until pinned, and return the scroller. */
export async function pinnedScroller(container: HTMLElement): Promise<HTMLElement> {
  return vi.waitFor(() => {
    const element = scroller(container);
    expect(distanceFromBottom(element)).toBeLessThanOrEqual(1);
    return element;
  });
}

/** Scroll like a reader, then report the first visible row and its offset `wait` frames later. */
export async function readFrom(
  container: HTMLElement,
  element: HTMLElement,
  top: number,
  wait?: number,
) {
  await scrollReader(element, top);
  await frames(wait);
  const row = firstVisibleRow(container, element);
  return { id: row.dataset.row!, offset: rowOffset(row, element) };
}
