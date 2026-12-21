import { useEffect, useLayoutEffect, useRef, useState } from "react";

const MAX_HORIZONTAL_FADE_PX = 20;

export interface EditorTabIndicatorState {
  x: number;
  width: number;
  visible: boolean;
  animate: boolean;
}

const INITIAL_INDICATOR: EditorTabIndicatorState = {
  x: 0,
  width: 0,
  visible: false,
  animate: false,
};

function updateHorizontalFadeVars(el: HTMLElement): boolean {
  const { scrollLeft, scrollWidth, clientWidth } = el;
  const maxScroll = Math.max(0, scrollWidth - clientWidth);
  const leftFade = Math.min(MAX_HORIZONTAL_FADE_PX, Math.max(0, Math.round(scrollLeft)));
  const rightFade = Math.min(
    MAX_HORIZONTAL_FADE_PX,
    Math.max(0, Math.round(maxScroll - scrollLeft)),
  );
  const leftVal = `${leftFade}px`;
  const rightVal = `${rightFade}px`;
  if (el.style.getPropertyValue("--left-fade-size") !== leftVal) {
    el.style.setProperty("--left-fade-size", leftVal);
  }
  if (el.style.getPropertyValue("--right-fade-size") !== rightVal) {
    el.style.setProperty("--right-fade-size", rightVal);
  }
  return scrollWidth > clientWidth + 1;
}

/**
 * Coordinates the scroll-locked Variant 1 sliding active indicator and dynamic
 * left/right overflow fade mask for the editor tab strip.
 *
 * Stability contract:
 * - Animates ONLY on pure active-tab switches within the same tab order.
 * - Snaps without transition on mount, open/close/reorder, resize, preview pin
 *   width changes, and immediately after a drag-to-reorder drop.
 * - Hides the shared track indicator while a drag is active so the active tab
 *   can paint the identical static surface and move seamlessly with dnd-kit.
 */
export function useHorizontalTabStrip(options: {
  activePath: string | null;
  tabOrderKey: string;
  isAnyTabDragging: boolean;
}) {
  const { activePath, tabOrderKey, isAnyTabDragging } = options;
  const scrollerRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const hasMeasuredRef = useRef(false);
  const wasDraggingRef = useRef(false);
  const prevActivePathRef = useRef<string | null>(null);
  const prevTabOrderKeyRef = useRef<string | null>(null);
  const lastMeasuredRectRef = useRef<{ x: number; width: number } | null>(null);

  const [indicator, setIndicator] = useState<EditorTabIndicatorState>(INITIAL_INDICATOR);
  const [isOverflowing, setIsOverflowing] = useState(false);

  const layoutKey = `${activePath ?? ""}\0${tabOrderKey}\0${isAnyTabDragging ? "1" : "0"}`;

  // Measure and position the active-tab indicator before paint.
  useLayoutEffect(() => {
    const syncIndicator = (_key: string) => {
      if (isAnyTabDragging) {
        wasDraggingRef.current = true;
        lastMeasuredRectRef.current = null;
        setIndicator((prev) =>
          prev.visible || prev.animate ? { ...prev, visible: false, animate: false } : prev,
        );
        return;
      }

      const track = trackRef.current;
      const activeEl = track?.querySelector<HTMLElement>('[data-tab-active="true"]') ?? null;
      if (!activeEl || activeEl.offsetWidth === 0) {
        hasMeasuredRef.current = false;
        lastMeasuredRectRef.current = null;
        prevActivePathRef.current = activePath;
        prevTabOrderKeyRef.current = tabOrderKey;
        wasDraggingRef.current = false;
        setIndicator((prev) =>
          prev.visible || prev.animate ? { ...prev, visible: false, animate: false } : prev,
        );
        return;
      }

      const nextX = activeEl.offsetLeft;
      const nextWidth = activeEl.offsetWidth;
      const shouldAnimate =
        hasMeasuredRef.current &&
        !wasDraggingRef.current &&
        prevActivePathRef.current !== null &&
        prevActivePathRef.current !== activePath &&
        prevTabOrderKeyRef.current === tabOrderKey;

      hasMeasuredRef.current = true;
      wasDraggingRef.current = false;
      prevActivePathRef.current = activePath;
      prevTabOrderKeyRef.current = tabOrderKey;
      lastMeasuredRectRef.current = { x: nextX, width: nextWidth };

      setIndicator((prev) =>
        prev.visible &&
        prev.x === nextX &&
        prev.width === nextWidth &&
        prev.animate === shouldAnimate
          ? prev
          : { x: nextX, width: nextWidth, visible: true, animate: shouldAnimate },
      );
    };
    syncIndicator(layoutKey);
  }, [activePath, isAnyTabDragging, layoutKey, tabOrderKey]);

  // Snap the indicator (no transition) whenever the track or active tab changes
  // size due to window resize, sidebar drag, font load, or pinning a preview tab.
  useEffect(() => {
    const observe = (_key: string) => {
      if (isAnyTabDragging) return;
      const track = trackRef.current;
      if (!track || typeof ResizeObserver === "undefined") return;

      const snap = () => {
        const activeEl = track.querySelector<HTMLElement>('[data-tab-active="true"]');
        if (!activeEl || activeEl.offsetWidth === 0) return;
        const nextX = activeEl.offsetLeft;
        const nextWidth = activeEl.offsetWidth;
        const last = lastMeasuredRectRef.current;
        // Ignore the initial notification ResizeObserver fires upon .observe()
        // when geometry matches useLayoutEffect, so active-tab slides finish smoothly.
        if (last && last.x === nextX && last.width === nextWidth) return;
        hasMeasuredRef.current = true;
        lastMeasuredRectRef.current = { x: nextX, width: nextWidth };
        setIndicator((prev) =>
          prev.visible && prev.x === nextX && prev.width === nextWidth && !prev.animate
            ? prev
            : { x: nextX, width: nextWidth, visible: true, animate: false },
        );
      };

      const observer = new ResizeObserver(snap);
      observer.observe(track);
      const activeEl = track.querySelector<HTMLElement>('[data-tab-active="true"]');
      if (activeEl) observer.observe(activeEl);

      let cancelled = false;
      const fontsReady = typeof document !== "undefined" ? document.fonts?.ready : undefined;
      if (fontsReady) {
        void fontsReady.then(() => {
          if (!cancelled) snap();
        });
      }

      return () => {
        cancelled = true;
        observer.disconnect();
      };
    };
    return observe(layoutKey);
  }, [isAnyTabDragging, layoutKey]);

  // Maintain horizontal edge-fade mask vars and overflow flag.
  useEffect(() => {
    const watchOverflow = (_orderKey: string) => {
      const scroller = scrollerRef.current;
      const track = trackRef.current;
      if (!scroller) return;

      let frameId: number | null = null;
      const update = () => {
        const overflowing = updateHorizontalFadeVars(scroller);
        setIsOverflowing((prev) => (prev === overflowing ? prev : overflowing));
      };
      const scheduleUpdate = () => {
        if (frameId !== null) return;
        frameId = requestAnimationFrame(() => {
          frameId = null;
          update();
        });
      };

      update();
      scroller.addEventListener("scroll", scheduleUpdate, { passive: true });

      const observer =
        typeof ResizeObserver === "undefined" ? null : new ResizeObserver(scheduleUpdate);
      observer?.observe(scroller);
      if (track) observer?.observe(track);

      return () => {
        scroller.removeEventListener("scroll", scheduleUpdate);
        observer?.disconnect();
        if (frameId !== null) {
          cancelAnimationFrame(frameId);
        }
      };
    };
    return watchOverflow(tabOrderKey);
  }, [tabOrderKey]);

  return {
    scrollerRef,
    trackRef,
    indicator,
    isOverflowing,
  };
}
