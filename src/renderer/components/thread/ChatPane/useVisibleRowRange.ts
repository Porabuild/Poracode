import { useEffect, useEffectEvent, useState } from "react";
import type { ChatTimelineEntry } from "./chatPaneSelectors";
import {
  findVisibleRowRange,
  type RenderedRowBounds,
  type VisibleRowRange,
} from "./stickyPromptTarget";

const EDGE_TOLERANCE_PX = 2;

interface VisibleRowIds {
  firstPrimaryId: string;
  firstSecondaryId: string | null;
  lastPrimaryId: string;
  lastSecondaryId: string | null;
  first: number;
  last: number;
}

function entryAnchorIds(entry: ChatTimelineEntry): { primary: string; secondary: string | null } {
  if (entry.kind === "item") return { primary: entry.id, secondary: null };
  const primary = entry.itemIds[0] ?? entry.id;
  const tail = entry.itemIds.at(-1);
  return { primary, secondary: tail && tail !== primary ? tail : null };
}

function entryMatchesAnchor(
  entry: ChatTimelineEntry | undefined,
  primaryId: string,
  secondaryId: string | null,
): boolean {
  if (!entry) return false;
  if (entry.kind === "item") {
    return entry.id === primaryId || (secondaryId !== null && entry.id === secondaryId);
  }
  return (
    entry.id === primaryId ||
    entry.itemIds.includes(primaryId) ||
    (secondaryId !== null && entry.itemIds.includes(secondaryId))
  );
}

function resolveVisibleIndex(
  entries: readonly ChatTimelineEntry[],
  cachedIndex: number,
  primaryId: string,
  secondaryId: string | null,
): number {
  if (entryMatchesAnchor(entries[cachedIndex], primaryId, secondaryId)) {
    return cachedIndex;
  }
  return entries.findIndex((entry) => entryMatchesAnchor(entry, primaryId, secondaryId));
}

/**
 * Timeline indexes of the first and last rows that overlap the transcript
 * viewport, or null before the first measurement. Rows mount, move and resize
 * as the user scrolls, older pages load, or the tail streams. Each of those
 * either fires a scroll event or changes `entries`, so the range is
 * re-resolved on both, at most once per frame.
 *
 * The measured range is remembered by entry id and turned into indexes against
 * the `entries` of the current render. Prepending an older page shifts every
 * index at once; resolving by id keeps the range on the same rows instead of
 * pointing at their new neighbours until the next measurement.
 */
export function useVisibleRowRange(
  scrollElement: HTMLDivElement | null,
  entries: readonly ChatTimelineEntry[],
  isEnabled = true,
): VisibleRowRange | null {
  const [visibleIds, setVisibleIds] = useState<VisibleRowIds | null>(null);
  if (!isEnabled && visibleIds !== null) {
    setVisibleIds(null);
  }

  const syncRange = useEffectEvent((currentEntries: readonly ChatTimelineEntry[]) => {
    if (!scrollElement) return;
    const viewport = scrollElement.getBoundingClientRect();
    const rows: RenderedRowBounds[] = [];
    for (const row of scrollElement.querySelectorAll<HTMLElement>("[data-chat-virtual-row]")) {
      // A row can outlive its entry for a frame after the timeline changes.
      const index = Number(row.dataset.index);
      if (currentEntries[index]?.id !== row.dataset.itemId) continue;
      const rect = row.getBoundingClientRect();
      rows.push({ index, top: rect.top, bottom: rect.bottom });
    }
    // A row that only grazes the viewport edge is not on screen: after a jump
    // lands on a row, the previous row's bottom edge can overlap by a sub-pixel.
    const range = findVisibleRowRange(
      rows,
      viewport.top + EDGE_TOLERANCE_PX,
      viewport.bottom - EDGE_TOLERANCE_PX,
    );
    const firstEntry = range ? currentEntries[range.first] : undefined;
    const lastEntry = range ? currentEntries[range.last] : undefined;
    const firstAnchor = firstEntry ? entryAnchorIds(firstEntry) : null;
    const lastAnchor = lastEntry ? entryAnchorIds(lastEntry) : null;
    const next =
      range && firstAnchor && lastAnchor
        ? {
            firstPrimaryId: firstAnchor.primary,
            firstSecondaryId: firstAnchor.secondary,
            lastPrimaryId: lastAnchor.primary,
            lastSecondaryId: lastAnchor.secondary,
            first: range.first,
            last: range.last,
          }
        : null;
    setVisibleIds((previous) =>
      previous?.firstPrimaryId === next?.firstPrimaryId &&
      previous?.firstSecondaryId === next?.firstSecondaryId &&
      previous?.lastPrimaryId === next?.lastPrimaryId &&
      previous?.lastSecondaryId === next?.lastSecondaryId &&
      previous?.first === next?.first &&
      previous?.last === next?.last
        ? previous
        : next,
    );
  });

  useEffect(() => {
    if (!scrollElement || !isEnabled) return;
    let frame: number | null = null;
    const schedule = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        syncRange(entries);
      });
    };
    schedule();
    scrollElement.addEventListener("scroll", schedule, { passive: true });
    return () => {
      scrollElement.removeEventListener("scroll", schedule);
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [scrollElement, entries, isEnabled]);

  if (!isEnabled || visibleIds === null) return null;
  const first = resolveVisibleIndex(
    entries,
    visibleIds.first,
    visibleIds.firstPrimaryId,
    visibleIds.firstSecondaryId,
  );
  if (first < 0) return null;
  const last = resolveVisibleIndex(
    entries,
    visibleIds.last,
    visibleIds.lastPrimaryId,
    visibleIds.lastSecondaryId,
  );
  return last >= first ? { first, last } : null;
}
