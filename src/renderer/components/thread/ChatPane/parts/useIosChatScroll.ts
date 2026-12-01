import { useEffect, useEffectEvent, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { isIosTouchScroll } from "@/renderer/utils/iosScroll";
import type { BeforeHistoryPrepend } from "@/renderer/state/chatRuntimePersister";
import type { HistoryStartReached } from "./underfilledHistory";
import { useIosHistoryPaging } from "./useIosHistoryPaging";

const IOS_MOMENTUM_SETTLE_MS = 240;
const HISTORY_PREFETCH_VIEWPORTS = 3;

export function useIosChatScroll(
  threadId: string,
  onStartReached: HistoryStartReached | undefined,
) {
  const iosTouchScroll = isIosTouchScroll();
  const [scrollNode, setScrollNode] = useState<HTMLDivElement | null>(null);
  const [scrolling, setScrolling] = useState(false);
  const waitForIdleRef = useRef<BeforeHistoryPrepend | null>(null);
  const history = useIosHistoryPaging(
    threadId,
    iosTouchScroll ? onStartReached : undefined,
    (signal) => waitForIdleRef.current?.(signal),
  );
  const prefetch = useEffectEvent(history.prefetch);

  useEffect(() => {
    if (!iosTouchScroll || !scrollNode) return;
    let touchActive = false;
    let gestureScrolled = false;
    let momentumTimer: number | null = null;
    let previousTop = scrollNode.scrollTop;
    const waiting = new Set<() => void>();

    waitForIdleRef.current = (signal) => {
      if (signal.aborted || (!touchActive && momentumTimer === null)) return;
      return new Promise<void>((resolve) => {
        const finish = () => {
          waiting.delete(finish);
          signal.removeEventListener("abort", finish);
          resolve();
        };
        waiting.add(finish);
        signal.addEventListener("abort", finish, { once: true });
      });
    };

    const finishWaiting = () => {
      for (const finish of waiting) finish();
    };
    const clearMomentumTimer = () => {
      if (momentumTimer !== null) window.clearTimeout(momentumTimer);
      momentumTimer = null;
    };
    const settleScroll = () => {
      clearMomentumTimer();
      if (waiting.size === 0) {
        setScrolling(false);
        return;
      }
      // Restore size anchoring before the page is published. Its first
      // measurements can correct estimates made by the data prepend.
      flushSync(() => setScrolling(false));
      finishWaiting();
    };
    const armMomentumSettle = () => {
      clearMomentumTimer();
      momentumTimer = window.setTimeout(settleScroll, IOS_MOMENTUM_SETTLE_MS);
    };
    const onTouchStart = () => {
      if (!touchActive) gestureScrolled = false;
      previousTop = scrollNode.scrollTop;
      touchActive = true;
      clearMomentumTimer();
      setScrolling(true);
    };
    const onTouchEnd = (event: TouchEvent) => {
      if (event.touches.length > 0) return;
      touchActive = false;
      armMomentumSettle();
    };
    const onScroll = () => {
      if (!touchActive && momentumTimer === null) return;
      const top = scrollNode.scrollTop;
      const towardHistory = top < previousTop;
      previousTop = top;
      gestureScrolled = true;
      // Start the read while the reader has history left to scroll through.
      // The existing idle gate still protects the eventual prepend.
      if (towardHistory && top > 0 && top <= scrollNode.clientHeight * HISTORY_PREFETCH_VIEWPORTS)
        prefetch();
      if (momentumTimer !== null) armMomentumSettle();
    };
    const onScrollEnd = (event: Event) => {
      // Taps and stationary drags may have no scrollend. The fallback also
      // covers WebKit versions without the event.
      if (event.target === scrollNode && !touchActive && gestureScrolled && momentumTimer !== null)
        settleScroll();
    };
    const onVisibilityChange = () => {
      if (!document.hidden || !touchActive) return;
      touchActive = false;
      armMomentumSettle();
    };
    scrollNode.addEventListener("touchstart", onTouchStart, { passive: true });
    scrollNode.addEventListener("touchend", onTouchEnd, { passive: true });
    scrollNode.addEventListener("touchcancel", onTouchEnd, { passive: true });
    scrollNode.addEventListener("scroll", onScroll, { passive: true });
    scrollNode.addEventListener("scrollend", onScrollEnd, { passive: true });
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      clearMomentumTimer();
      scrollNode.removeEventListener("touchstart", onTouchStart);
      scrollNode.removeEventListener("touchend", onTouchEnd);
      scrollNode.removeEventListener("touchcancel", onTouchEnd);
      scrollNode.removeEventListener("scroll", onScroll);
      scrollNode.removeEventListener("scrollend", onScrollEnd);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      waitForIdleRef.current = null;
      finishWaiting();
      setScrolling(false);
    };
  }, [iosTouchScroll, scrollNode]);

  return {
    iosTouchScroll,
    iosTouchScrolling: scrolling,
    iosScrollElement: scrollNode,
    setScrollNodeForIos: setScrollNode,
    requestOlderHistory: iosTouchScroll && onStartReached ? history.request : onStartReached,
    historyPhase: history.phase,
  };
}
