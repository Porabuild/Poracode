import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import { useAppStore } from "@/renderer/state/appStore";
import { runtimeHistoryBoundary } from "@/renderer/state/runtimeHistoryBoundary";
import {
  createUnderfilledHistoryTrigger,
  HISTORY_START_EDGE_PX,
  type HistoryGroupBoundary,
  type HistoryStartReached,
} from "./underfilledHistory";

export const HISTORY_START_REACHED_THRESHOLD = 0.75;
const TOUCH_PULL_THRESHOLD_PX = 12;

/** Hidden child pages must advance the reader even before a visible parent arrives. */
export function useUnderfilledHistory({
  threadId,
  oldestVisibleEntryId,
  oldestVisibleGroup,
  scrollElementRef,
  touchScrollElement,
  onStartReached,
  onContentHeightChange,
}: {
  threadId: string;
  oldestVisibleEntryId: string | undefined;
  oldestVisibleGroup?: HistoryGroupBoundary;
  scrollElementRef: RefObject<HTMLDivElement | null>;
  touchScrollElement?: HTMLDivElement | null;
  onStartReached: HistoryStartReached | undefined;
  onContentHeightChange: (() => void) | undefined;
}) {
  const canonicalBoundaryId = useAppStore((state) => {
    if (!onStartReached) return undefined;
    const controls = runtimeHistoryBoundary(threadId).sparseControlIds;
    return state.runtimeItemIdsByThread[threadId]?.find((id) => !controls.has(id));
  });
  const hydrationStatus = useAppStore((state) => state.runtimeHydrationStatus[threadId]);
  // Rows can commit before their cursor and hydration admission are installed.
  // An early read would report no progress and latch this boundary as failed.
  const oldestEntryId =
    hydrationStatus === "pending" || hydrationStatus === "failed"
      ? undefined
      : (canonicalBoundaryId ?? oldestVisibleEntryId);
  const [trigger] = useState(createUnderfilledHistoryTrigger);
  const scheduleMeasurementRef = useRef(() => {});
  const pendingStartReachedRef = useRef<string | null>(null);
  // LegendList announces the start again whenever rows are added, even at the
  // tail. Ask once per boundary until the reader scrolls up again, so a failed
  // page is not requested for every row of a live turn.
  const requestedStartRef = useRef<{ threadId: string; oldestEntryId: string | undefined } | null>(
    null,
  );
  const resetUnderfilledHistory = trigger.reset;
  useLayoutEffect(() => resetUnderfilledHistory, [resetUnderfilledHistory]);
  useLayoutEffect(
    () => () => {
      if (pendingStartReachedRef.current === threadId) pendingStartReachedRef.current = null;
    },
    [threadId],
  );
  // Hidden-only prepends change no virtual rows or content size. Measure their
  // canonical boundary at commit rather than waiting for a scroll/resize event.
  useLayoutEffect(() => {
    const measure = () => {
      const scroller = scrollElementRef.current;
      trigger.measure({
        threadId,
        oldestEntryId,
        ...(oldestVisibleGroup ? { oldestGroup: oldestVisibleGroup } : {}),
        scroller,
        onStartReached,
      });
      if (pendingStartReachedRef.current !== threadId) return;
      if (hydrationStatus === "failed") {
        pendingStartReachedRef.current = null;
        return;
      }
      if (
        hydrationStatus === "pending" ||
        oldestEntryId === undefined ||
        !onStartReached ||
        !scroller ||
        scroller.clientHeight <= 0
      )
        return;
      pendingStartReachedRef.current = null;
      if (
        scroller.scrollHeight > scroller.clientHeight &&
        scroller.scrollTop <= scroller.clientHeight * HISTORY_START_REACHED_THRESHOLD
      )
        void onStartReached();
    };
    measure();
    const scroller = scrollElementRef.current;
    if (!scroller || !onStartReached) return;
    let frame: number | null = null;
    const scheduleMeasurement = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        measure();
      });
    };
    scheduleMeasurementRef.current = scheduleMeasurement;
    // A group can finish collapsing after the virtualizer's content callback.
    // Recheck the committed layout, including a pane revealed or made taller
    // without any change to its rows or canonical history boundary.
    scheduleMeasurement();
    const observer = new ResizeObserver(scheduleMeasurement);
    observer.observe(scroller);
    let lastScrollTop = scroller.scrollTop;
    const allowRequestOnScrollUp = () => {
      if (scroller.scrollTop < lastScrollTop) requestedStartRef.current = null;
      lastScrollTop = scroller.scrollTop;
    };
    // Capture runs before LegendList's own listener, which asks for the page.
    const scrollListener = { capture: true, passive: true };
    scroller.addEventListener("scroll", allowRequestOnScrollUp, scrollListener);
    return () => {
      observer.disconnect();
      scroller.removeEventListener("scroll", allowRequestOnScrollUp, scrollListener);
      if (frame !== null) cancelAnimationFrame(frame);
      scheduleMeasurementRef.current = () => {};
    };
  }, [
    threadId,
    oldestEntryId,
    oldestVisibleGroup,
    hydrationStatus,
    scrollElementRef,
    onStartReached,
    trigger,
  ]);

  function notifyContentHeight() {
    onContentHeightChange?.();
    trigger.measure({
      threadId,
      oldestEntryId,
      ...(oldestVisibleGroup ? { oldestGroup: oldestVisibleGroup } : {}),
      scroller: scrollElementRef.current,
      onStartReached,
    });
    scheduleMeasurementRef.current();
  }
  function retryUnderfilledHistory(event: {
    defaultPrevented: boolean;
    target: EventTarget | null;
  }) {
    if (
      event.defaultPrevented ||
      (event.target instanceof Element &&
        event.target.closest(
          "button, input, textarea, select, [role='button'], [contenteditable]:not([contenteditable='false'])",
        ))
    )
      return;
    retryAtStart();
  }

  function retryAtStart() {
    if (!onStartReached) return;
    const scroller = scrollElementRef.current;
    if (
      hydrationStatus === "pending" &&
      scroller &&
      scroller.clientHeight > 0 &&
      scroller.scrollHeight > scroller.clientHeight &&
      scroller.scrollTop <= HISTORY_START_EDGE_PX
    ) {
      pendingStartReachedRef.current = threadId;
      return;
    }
    if (
      (oldestEntryId !== undefined || hydrationStatus === "failed") &&
      scroller &&
      scroller.clientHeight > 0 &&
      scroller.scrollHeight > scroller.clientHeight &&
      scroller.scrollTop <= HISTORY_START_EDGE_PX
    ) {
      // At the top another upward gesture produces no scroll event, so a failed
      // virtualizer edge request would otherwise stay latched. The pager shares
      // its pending request across repeated gestures.
      void onStartReached();
      return;
    }
    trigger.retry({
      threadId,
      oldestEntryId,
      ...(oldestVisibleGroup ? { oldestGroup: oldestVisibleGroup } : {}),
      scroller: scrollElementRef.current,
      onStartReached,
    });
  }
  const retryFromTouch = useEffectEvent(retryAtStart);
  useEffect(() => {
    if (!touchScrollElement) return;
    let pullStart: Touch | undefined;
    const onTouchStart = (event: TouchEvent) => {
      pullStart =
        event.touches.length === 1 && touchScrollElement.scrollTop <= HISTORY_START_EDGE_PX
          ? event.touches[0]
          : undefined;
    };
    const onTouchMove = (event: TouchEvent) => {
      const touch = event.touches[0];
      if (!pullStart || !touch || event.touches.length !== 1 || event.defaultPrevented) return;
      const dx = Math.abs(touch.clientX - pullStart.clientX);
      const dy = touch.clientY - pullStart.clientY;
      if (Math.max(dx, Math.abs(dy)) < TOUCH_PULL_THRESHOLD_PX) return;
      pullStart = undefined;
      if (dy > dx) retryFromTouch();
    };
    // WebKit may stay at zero across an entire pull, so the virtualizer's
    // edge callback cannot rearm itself after an unsuccessful read.
    touchScrollElement.addEventListener("touchstart", onTouchStart, { passive: true });
    touchScrollElement.addEventListener("touchmove", onTouchMove, { passive: true });
    return () => {
      touchScrollElement.removeEventListener("touchstart", onTouchStart);
      touchScrollElement.removeEventListener("touchmove", onTouchMove);
    };
  }, [touchScrollElement]);

  function handleStartReached() {
    if (hydrationStatus === "pending") pendingStartReachedRef.current = threadId;
    else {
      const scroller = scrollElementRef.current;
      if (scroller && scroller.scrollHeight <= scroller.clientHeight) {
        trigger.measure({
          threadId,
          oldestEntryId,
          scroller,
          onStartReached,
          ...(oldestVisibleGroup ? { oldestGroup: oldestVisibleGroup } : {}),
        });
      } else if (onStartReached) {
        const requested = requestedStartRef.current;
        if (requested?.threadId === threadId && requested.oldestEntryId === oldestEntryId) return;
        requestedStartRef.current = { threadId, oldestEntryId };
        void onStartReached();
      }
    }
  }
  return {
    handleStartReached,
    notifyContentHeight,
    retryUnderfilledHistory,
    resetUnderfilledHistory,
  };
}
