import {
  useEffect,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type RefObject,
  type TransitionEvent,
} from "react";
import { PanelContentDeferredContext } from "@/renderer/components/layout/panelMotion";

export type AsideOrientation = "vertical" | "horizontal";

export function AsideSlot(props: {
  children: ReactNode;
  orientation: AsideOrientation;
  isOpen: boolean;
  targetWidth?: number;
  targetHeight?: number;
  onResizeStart: (event: MouseEvent<HTMLDivElement>) => void;
  onResizeKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  panelRef: RefObject<HTMLDivElement | null>;
  panelInnerRef: RefObject<HTMLDivElement | null>;
  ariaLabel: string;
  /** When true, render as a fixed-position overlay from the right edge. */
  overlay?: boolean;
  /** Overlay slide-in state: false = off-screen right, true = on-screen. */
  overlayReady?: boolean;
  overlayTop?: string;
  /** Skip the open/close motion, for changes caused by switching threads. */
  instant?: boolean;
  /** Mount a full-titlebar-height drag strip behind the top of an open vertical panel. */
  contentDragRegion?: boolean;
}) {
  const {
    children,
    orientation,
    isOpen,
    targetWidth,
    targetHeight,
    onResizeStart,
    onResizeKeyDown,
    panelRef,
    panelInnerRef,
    ariaLabel,
    overlay = false,
    overlayReady = false,
    overlayTop = "0px",
    instant = false,
    contentDragRegion = false,
  } = props;

  const isHorizontal = orientation === "horizontal";
  const [lastOpenOverlay, setLastOpenOverlay] = useState(overlay);
  if (isOpen && lastOpenOverlay !== overlay) setLastOpenOverlay(overlay);
  const [dragging, setDragging] = useState(false);
  useEffect(() => {
    if (!dragging) return;
    const stop = () => setDragging(false);
    window.addEventListener("mouseup", stop, { once: true });
    window.addEventListener("blur", stop, { once: true });
    return () => {
      window.removeEventListener("mouseup", stop);
      window.removeEventListener("blur", stop);
    };
  }, [dragging]);
  const handleResizeMouseDown = (event: MouseEvent<HTMLDivElement>) => {
    setDragging(true);
    onResizeStart(event);
  };
  const showHandle = isOpen && !overlay;
  // The overlay panel is `position: fixed` and clips its children, so its handle
  // lives *inside* the aside on the left edge instead of as a flex sibling —
  // that way it slides with the panel and needs no separate positioning.
  const showOverlayHandle = isOpen && overlay && !isHorizontal;
  const showContentDragRegion = contentDragRegion && isOpen && !isHorizontal;

  // Docked path: width/height animates open <-> closed.
  const dockedDisplayWidth = !isHorizontal ? (isOpen ? targetWidth : 0) : undefined;
  const dockedDisplayHeight = isHorizontal ? (isOpen ? targetHeight : 0) : undefined;
  // Show: content fades in (300ms) over the opaque background, fast size (150ms).
  // Hide: fast size (150ms), fast-ish content fade out (200ms).
  // During an active drag, useResizablePanels writes transitionDuration: 0ms directly
  // to the panel element so per-frame width/height updates aren't smoothed.
  const dockedFadeDuration = isOpen ? "300ms" : "200ms";
  const dockedSizeDuration = instant || (!isOpen && lastOpenOverlay) ? "0ms" : "150ms";

  let asideClassName: string;
  let asideStyle: CSSProperties;
  if (overlay) {
    asideClassName = `fixed inset-y-0 right-0 z-50 flex flex-col overflow-hidden border-l border-[var(--hairline-soft)] bg-[var(--content-background)] shadow-2xl transition-transform duration-300 will-change-transform ${
      overlayReady ? "translate-x-0" : "translate-x-full"
    }`;
    asideStyle = {
      // Span the full window height so the opaque panel background reaches the
      // very top — otherwise the strip above it shows the content-header row
      // dimmed by the dialog backdrop, reading as a darker seam. The panel's own
      // content is pushed below the OS titlebar/window-controls row via padding
      // so its header buttons don't collide with the min/max/close controls.
      paddingTop: overlayTop,
      width: targetWidth,
      minWidth: targetWidth,
      transitionDuration: instant || (isOpen && !overlayReady) ? "0ms" : "300ms",
    };
  } else {
    // The background layer (this <aside>) stays fully opaque while the panel
    // animates open, so the OS blur material (Windows acrylic / macOS vibrancy)
    // never shows through. Only the size animates here; the panel *content*
    // cross-fades on the inner layer below.
    //
    // Vertical right panels have no resting divider line to main content; the
    // adjacent resize handle provides a hover-revealed neutral grab affordance.
    const borderClass = isHorizontal
      ? "border-t-0 border-transparent"
      : "border-l-0 border-transparent";
    asideClassName = `relative overflow-hidden bg-[var(--content-background)] ${
      isHorizontal ? "min-w-0" : "min-h-0"
    } ${borderClass}`;
    asideStyle = {
      ...(isHorizontal
        ? { height: dockedDisplayHeight, minHeight: dockedDisplayHeight }
        : { width: dockedDisplayWidth, minWidth: dockedDisplayWidth }),
      transitionProperty: "width, min-width, height, min-height, border-color",
      transitionDuration: `${dockedSizeDuration}, ${dockedSizeDuration}, ${dockedSizeDuration}, ${dockedSizeDuration}, 200ms`,
      transitionTimingFunction: isOpen ? "ease-out" : "ease-in",
      willChange: "width, min-width, height, min-height",
    };
  }

  // Content (header + body) cross-fades on the inner layer so the opaque <aside>
  // background never reveals the OS blur material during the animation. The
  // signal differs by mode: docked tracks isOpen (size animation); overlay
  // tracks overlayReady so the content fades in step with the slide-in/out.
  //
  // Docked uses a keyframe because the layer is clipped to zero by the
  // collapsing panel and a transition's start value is unreliable when revealed
  // from a zero-clipped state (content would pop in at full opacity). The
  // overlay is never clipped (it is a full-size panel that only translates), so
  // a plain opacity transition is reliable there — and unlike the keyframe it
  // fades cleanly on close from its current value instead of snapping to 0.
  const contentVisible = overlay ? overlayReady : isOpen;
  const [openingSettled, setOpeningSettled] = useState(false);
  if (!contentVisible && openingSettled) setOpeningSettled(false);
  const opening = contentVisible && !openingSettled && !instant;
  useEffect(() => {
    if (!opening) return;
    // A panel can mount at its final size or stop receiving transition events
    // when occluded. Keep its body reachable in those cases too.
    const timeout = window.setTimeout(() => setOpeningSettled(true), overlay ? 350 : 200);
    return () => window.clearTimeout(timeout);
  }, [opening, overlay]);

  function onSizeTransitionEnd(event: TransitionEvent<HTMLElement>) {
    if (event.target !== event.currentTarget) return;
    const isSizeTransition = overlay
      ? event.propertyName === "translate" || event.propertyName === "transform"
      : event.propertyName === (isHorizontal ? "height" : "width");
    if (!isSizeTransition) return;
    if (contentVisible) setOpeningSettled(true);
  }
  const contentFadeDuration = overlay ? "300ms" : dockedFadeDuration;
  const contentFadeEase = contentVisible ? "ease-out" : "ease-in";
  const innerStyle: CSSProperties = {
    ...(isHorizontal ? { height: targetHeight } : { width: targetWidth }),
    opacity: contentVisible ? 1 : 0,
    ...(overlay
      ? { transition: instant ? "none" : `opacity ${contentFadeDuration} ${contentFadeEase}` }
      : {
          animation: instant
            ? "none"
            : `${
                contentVisible ? "poracode-panel-content-in" : "poracode-panel-content-out"
              } ${contentFadeDuration} ${contentFadeEase}`,
        }),
    willChange: "opacity",
  };

  return (
    <>
      {showHandle && (
        <div
          key="handle"
          className={
            isHorizontal
              ? "poracode-resize-handle-horizontal"
              : "poracode-resize-handle poracode-resize-handle--right"
          }
          data-dragging={dragging ? "true" : undefined}
          onMouseDown={handleResizeMouseDown}
          onKeyDown={onResizeKeyDown}
          role="separator"
          tabIndex={0}
          aria-orientation={orientation}
          aria-label={ariaLabel}
        />
      )}
      <aside
        key="aside"
        ref={panelRef}
        data-aside-orientation={orientation}
        data-content-drag-region={showContentDragRegion ? "" : undefined}
        className={asideClassName}
        style={asideStyle}
        onTransitionEnd={onSizeTransitionEnd}
        inert={!isOpen}
      >
        {showContentDragRegion ? (
          <div aria-hidden="true" className="poracode-content-drag-region" />
        ) : null}
        {showOverlayHandle && (
          <div
            key="overlay-handle"
            className="poracode-resize-handle-overlay"
            data-dragging={dragging ? "true" : undefined}
            style={{ top: overlayTop }}
            onMouseDown={handleResizeMouseDown}
            onKeyDown={onResizeKeyDown}
            role="separator"
            tabIndex={0}
            aria-orientation={orientation}
            aria-label={ariaLabel}
          />
        )}
        <div
          ref={panelInnerRef}
          className={`h-full w-full${showContentDragRegion ? " relative z-[1]" : ""}`}
          style={innerStyle}
        >
          <PanelContentDeferredContext value={!isOpen || opening || !contentVisible}>
            {children}
          </PanelContentDeferredContext>
        </div>
      </aside>
    </>
  );
}
