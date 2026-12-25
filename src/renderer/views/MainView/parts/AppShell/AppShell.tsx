import {
  createContext,
  memo,
  type ReactNode,
  type RefObject,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useShallow } from "zustand/shallow";
import { useLingui } from "@lingui/react/macro";
import { isMac } from "@/renderer/bridge";
import {
  hasMacWindowChrome,
  hasNativeWindowChrome,
  hasRightWindowChrome,
} from "@/renderer/components/layout/windowChrome";
import { useTwoRafReady } from "@/renderer/hooks/useTwoRafReady";
import { useGlassOverlaySidebar } from "@/renderer/hooks/useGlassOverlaySidebar";
import { useSidebarGlassActive } from "@/renderer/hooks/useGlassState";
import { useAppStore } from "@/renderer/state/appStore";
import { selectPanelFocusKey } from "@/renderer/state/panelFocusScope";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { useCompactLayout } from "@/renderer/adaptiveLayout";
import {
  macosTrafficLightPadClass,
  nativeTitlebarHeight,
  overlayHeaderStyle,
} from "@/renderer/components/layout/sidebarChrome";
import {
  collapseSidebar,
  expandSidebar,
  selectIsOverlay,
  useSidebarOverlayStore,
} from "@/renderer/state/sidebarOverlayStore";
import {
  CONTENT_MIN_WIDTH,
  type ResizeLimits,
  type ResizeTarget,
  SIDEBAR_MIN_WIDTH,
  useResizablePanels,
} from "./parts/useResizablePanels";
import { SIDEBAR_COLLAPSED_WIDTH, useSidebarOverlayEffects } from "./parts/useSidebarOverlay";
import { AsideSlot } from "./parts/AsideSlot";
import { usePanelVisibility } from "./parts/usePanelVisibility";

const RIGHT_OVERLAY_MIN_GUTTER = 80;
const RIGHT_OVERLAY_EXIT_MS = 300;

type RightOverlaySlot = "right" | "git";

interface SidebarContextValue {
  isCollapsed: boolean;
  isOverlay: boolean;
  closingOverlay: boolean;
  collapse: () => void;
  expand: () => void;
}

/**
 * Override slot for nested surfaces (e.g. `GitReviewPanel`) that want their
 * descendants to see a fixed "always expanded" sidebar state regardless of
 * the global one. AppShell itself does *not* mount a Provider — the global
 * path reads directly from the zustand store, so AppShell's render is not
 * coupled to collapse state.
 */
export const SidebarContext = createContext<SidebarContextValue | null>(null);

/**
 * Reads the sidebar state. Default path: subscribe to `sidebarOverlayStore`.
 * If a `SidebarContext.Provider` is mounted above, that override wins. Shape
 * preserved for backwards compatibility with the prior context-only API.
 */
export function useSidebar(): SidebarContextValue {
  const override = useContext(SidebarContext);
  const fromStore = useSidebarOverlayStore(
    useShallow((s) => ({
      isCollapsed: s.isCollapsed,
      isOverlay: selectIsOverlay(s),
      closingOverlay: s.closingOverlay,
      collapse: collapseSidebar,
      expand: expandSidebar,
    })),
  );
  return override ?? fromStore;
}

/**
 * Writes `data-mac-collapsed` to the shell root whenever the sidebar collapse
 * state changes — purely a side effect, renders nothing. Non-Mac is a no-op
 * (the attribute is never set), so the matching CSS rule never matches.
 */
function MacCollapsedTracker({
  shellRef,
  forceSidebarExpanded,
}: {
  shellRef: RefObject<HTMLDivElement | null>;
  forceSidebarExpanded: boolean;
}) {
  const isCollapsed = useSidebarOverlayStore((s) => s.isCollapsed);
  useEffect(() => {
    if (!isMac()) return;
    const el = shellRef.current;
    if (!el) return;
    if (isCollapsed && !forceSidebarExpanded) {
      el.dataset.macCollapsed = "";
    } else {
      delete el.dataset.macCollapsed;
    }
  }, [isCollapsed, forceSidebarExpanded, shellRef]);
  return null;
}

/**
 * Drives the sidebar's `width` / `min-width` imperatively, matching the drag
 * path. Renders nothing. Subscribes to the overlay store and on every change
 * to (collapsed × overlay × sidebarWidth × skipTransition) computes the new
 * target and either snaps (initial mount, skipTransition, or already at
 * target) or runs a raf-interpolated animation.
 *
 * Invariant: this driver and `useResizablePanels.applySidebarWidth` are the
 * only two places that write `style.width` / `style.minWidth` on the aside.
 * `ShellSidebarAside` intentionally has no `width` in its inline style and no
 * width transition class — if you re-introduce either, the imperative writes
 * here will fight React's commit and the animation will jump.
 */
const SIDEBAR_WIDTH_TRANSITION_MS = 200;

function easeOutCubic(t: number): number {
  return 1 - (1 - t) * (1 - t) * (1 - t);
}

function SidebarWidthDriver(props: {
  sidebarRef: RefObject<HTMLDivElement | null>;
  sidebarWidth: number;
  forceSidebarExpanded: boolean;
  collapsedWidth: number;
}) {
  const { sidebarRef, sidebarWidth, forceSidebarExpanded, collapsedWidth } = props;
  const isCollapsed = useSidebarOverlayStore((s) => s.isCollapsed);
  const skipTransition = useSidebarOverlayStore((s) => s.skipTransition);
  const isOverlay = useSidebarOverlayStore(selectIsOverlay);
  const effectiveIsCollapsed = forceSidebarExpanded ? false : isCollapsed;
  const effectiveIsOverlay = forceSidebarExpanded ? false : isOverlay;

  // In overlay mode the aside is `position: fixed` and slides via transform —
  // its width stays at the full sidebarWidth. In normal mode we either show
  // sidebarWidth (expanded) or SIDEBAR_COLLAPSED_WIDTH (collapsed).
  const targetWidth = effectiveIsCollapsed && !effectiveIsOverlay ? collapsedWidth : sidebarWidth;

  const prevTargetRef = useRef<number | null>(null);
  const rafIdRef = useRef<number | null>(null);

  useEffect(() => {
    const el = sidebarRef.current;
    if (!el) return;

    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }

    const isInitial = prevTargetRef.current === null;
    prevTargetRef.current = targetWidth;

    // Snap to target without animation:
    //   - initial mount (no prior width to interpolate from)
    //   - skipTransition (the closing-overlay → collapsed snap)
    //   - already at target (e.g. drag end syncing React state with the DOM)
    const fromWidth = el.getBoundingClientRect().width;
    if (isInitial || skipTransition || Math.abs(fromWidth - targetWidth) < 0.5) {
      el.style.width = `${targetWidth}px`;
      el.style.minWidth = `${targetWidth}px`;
      return;
    }

    const start = performance.now();
    const tick = (now: number) => {
      const t = Math.min(1, (now - start) / SIDEBAR_WIDTH_TRANSITION_MS);
      const eased = easeOutCubic(t);
      const w = fromWidth + (targetWidth - fromWidth) * eased;
      el.style.width = `${w}px`;
      el.style.minWidth = `${w}px`;
      if (t < 1) {
        rafIdRef.current = requestAnimationFrame(tick);
      } else {
        el.style.width = `${targetWidth}px`;
        el.style.minWidth = `${targetWidth}px`;
        rafIdRef.current = null;
      }
    };
    rafIdRef.current = requestAnimationFrame(tick);

    return () => {
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
    };
  }, [targetWidth, skipTransition, sidebarRef]);

  return null;
}

function ShellSidebarBackdrop(props: { forceSidebarExpanded: boolean }) {
  const closingOverlay = useSidebarOverlayStore((s) => s.closingOverlay);
  const isOverlay = useSidebarOverlayStore(selectIsOverlay);
  if (props.forceSidebarExpanded) return null;
  if (!isOverlay) return null;
  return (
    <div
      className={`fixed inset-0 z-30 bg-black/50 transition-opacity duration-200 ${
        closingOverlay ? "opacity-0" : "opacity-100"
      }`}
      onClick={collapseSidebar}
      aria-hidden="true"
    />
  );
}

function ShellSidebarSpacer(props: {
  hasHeaders: boolean;
  forceSidebarExpanded: boolean;
  collapsedWidth: number;
}) {
  const isOverlay = useSidebarOverlayStore(selectIsOverlay);
  if (props.forceSidebarExpanded) return null;
  if (!isOverlay) return null;
  return (
    <div
      className={`poracode-sidebar-spacer shrink-0 ${!props.hasHeaders ? "-mt-5 h-[calc(100%+0.75rem)]" : ""}`}
      style={{ width: props.collapsedWidth, minWidth: props.collapsedWidth }}
    />
  );
}

function ShellSidebarAside(props: {
  sidebarRef: RefObject<HTMLDivElement | null>;
  sidebarHeader: ReactNode | undefined;
  sidebar: ReactNode;
  hasHeaders: boolean;
  hasContentHeader: boolean;
  forceSidebarExpanded: boolean;
}) {
  const { sidebarRef, sidebarHeader, sidebar, hasHeaders, hasContentHeader, forceSidebarExpanded } =
    props;
  const isCollapsed = useSidebarOverlayStore((s) => s.isCollapsed);
  const closingOverlay = useSidebarOverlayStore((s) => s.closingOverlay);
  const overlayReady = useSidebarOverlayStore((s) => s.overlayReady);
  const isOverlay = useSidebarOverlayStore(selectIsOverlay);
  const effectiveIsCollapsed = forceSidebarExpanded ? false : isCollapsed;
  const effectiveClosingOverlay = forceSidebarExpanded ? false : closingOverlay;
  const effectiveIsOverlay = forceSidebarExpanded ? false : isOverlay;
  useGlassOverlaySidebar(sidebarRef);

  // A translucent sidebar reads as its own glass edge, so the hard hairline
  // between it and the content looks heavy. Drop it (transparent, keeping the
  // 1px so width doesn't shift) while glass is active.
  const glassActive = useSidebarGlassActive();
  const sidebarDividerColorClass = glassActive
    ? "border-transparent"
    : "border-[color:var(--border)]";
  // Windows/Linux: when an opaque contentHeader spans the center, stop the
  // sidebar divider below the header so it doesn't slice a continuous bar. When
  // contentHeader is reclaimed (or sidebar is translucent), keep the divider full-height
  // to frame the sidebar all the way to y = 0, matching macOS.
  // macOS pushes it below the header only when collapsed so it doesn't bisect traffic lights.
  const sidebarDividerBelowHeader =
    hasHeaders &&
    !effectiveIsOverlay &&
    (hasMacWindowChrome() ? effectiveIsCollapsed : hasContentHeader && !glassActive);

  // `width` and `min-width` are driven imperatively by `SidebarWidthDriver`
  // (raf-interpolated to match the drag path). React just owns the rest of
  // the className/style — keeping the transform transition for overlay
  // slide in/out.
  return (
    <aside
      ref={sidebarRef}
      className={`poracode-sidebar-aside flex min-h-0 flex-col overflow-hidden ${
        effectiveIsOverlay
          ? `poracode-sidebar-aside--overlay fixed inset-y-0 left-0 z-[60] border-r border-[color:var(--border)] bg-background shadow-2xl transition-transform duration-200 ${
              effectiveClosingOverlay || !overlayReady ? "-translate-x-full" : "translate-x-0"
            }`
          : `relative bg-[var(--sidebar-panel-background)] ${
              sidebarDividerBelowHeader ? "" : `border-r ${sidebarDividerColorClass}`
            } ${!hasHeaders ? "-mt-5 h-[calc(100%+0.75rem)]" : ""}`
      }`}
    >
      {/* Collapsed icon rail on Windows/Linux starts at the window top — the
          titlebar-height header row would only be an empty spacer there. macOS
          keeps it so the rail clears the hidden-inset traffic-light controls. */}
      {sidebarHeader && (hasMacWindowChrome() || !effectiveIsCollapsed || effectiveIsOverlay) && (
        <div
          className={`poracode-overlay-header flex shrink-0 items-center gap-3 ${
            hasMacWindowChrome() ? "pl-3 pr-2 pt-0.5" : "px-2"
          } ${
            effectiveIsOverlay
              ? "poracode-overlay-header--no-drag bg-background"
              : "bg-[var(--sidebar-panel-background)]"
          }`}
          style={{
            height: nativeTitlebarHeight(),
            ...(effectiveIsCollapsed && !effectiveClosingOverlay
              ? {}
              : { minWidth: SIDEBAR_MIN_WIDTH }),
          }}
        >
          {sidebarHeader}
        </div>
      )}
      <div
        className={`poracode-sidebar-body min-h-0 flex-1 overflow-hidden ${
          sidebarDividerBelowHeader ? `border-r ${sidebarDividerColorClass}` : ""
        }`}
      >
        {sidebar}
      </div>
    </aside>
  );
}

function ShellSidebarResizeHandle(props: {
  hasHeaders: boolean;
  hasContentHeader: boolean;
  forceSidebarExpanded: boolean;
  compactLayout: boolean;
  onResizeStart: (event: React.MouseEvent<HTMLDivElement>) => void;
  onResizeKeyDown: (event: React.KeyboardEvent<HTMLDivElement>) => void;
}) {
  const { t } = useLingui();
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
  const { isCollapsed, isOverlay } = useSidebarOverlayStore(
    useShallow((s) => ({
      isCollapsed: s.isCollapsed,
      isOverlay: selectIsOverlay(s),
    })),
  );
  const effectiveIsCollapsed = props.forceSidebarExpanded ? false : isCollapsed;
  const effectiveIsOverlay = props.forceSidebarExpanded ? false : isOverlay;
  if (props.compactLayout || effectiveIsCollapsed || effectiveIsOverlay) return null;
  return (
    <div
      data-dragging={dragging ? "true" : undefined}
      className={`poracode-resize-handle ${!props.hasHeaders ? "-mt-5 h-[calc(100%+0.75rem)]" : ""}`}
      style={
        props.hasHeaders
          ? {
              // When there is a sidebar header but no center content header, main + right start
              // at the top; align the handle to y=0 so it stays beside the top title row.
              marginTop: props.hasContentHeader ? nativeTitlebarHeight() : 0,
              marginBottom: "0.25rem",
            }
          : undefined
      }
      onMouseDown={(event) => {
        setDragging(true);
        props.onResizeStart(event);
      }}
      onKeyDown={props.onResizeKeyDown}
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-label={t`Resize sidebar`}
    />
  );
}

const MemoShellSidebarResizeHandle = memo(ShellSidebarResizeHandle);

export function AppShell(props: {
  sidebar: ReactNode;
  content: ReactNode;
  sidebarHeader?: ReactNode;
  contentHeader?: ReactNode;
  rightPanel?: ReactNode;
  gitPanel?: ReactNode;
  rightPanelOpen?: boolean;
  rightPanelPlacement?: "right" | "bottom";
  rightPanelResizeLabel?: string;
  forceSidebarExpanded?: boolean;
  onRequestClosePanels?: () => void;
  onDismissRightOverlay?: () => void;
  compactHome?: boolean;
  mobileNavigation?: boolean;
}) {
  const { t } = useLingui();
  const { sidebar, content, sidebarHeader, contentHeader, rightPanel, gitPanel } = props;
  const forceSidebarExpanded = props.forceSidebarExpanded === true;
  const compactLayout = useCompactLayout();
  const collapsedSidebarWidth = compactLayout ? 0 : SIDEBAR_COLLAPSED_WIDTH;
  const terminalPosition = useSharedSettings((s) => s.terminalPosition);

  const mainRef = useRef<HTMLElement>(null);
  const shellRef = useRef<HTMLDivElement>(null);
  const sidebarRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const panelInnerRef = useRef<HTMLDivElement>(null);
  const gitPanelRef = useRef<HTMLDivElement>(null);
  const gitPanelInnerRef = useRef<HTMLDivElement>(null);
  const resizeOverlayRef = useRef<HTMLDivElement>(null);

  const {
    sidebarWidth,
    panelWidth,
    panelHeight,
    gitPanelWidth,
    handleSidebarResizeStart,
    handlePanelResizeStart,
    handlePanelBottomResizeStart,
    handleGitPanelResizeStart,
    handleSidebarResizeKeyDown,
    handlePanelResizeKeyDown,
    handlePanelBottomResizeKeyDown,
    handleGitPanelResizeKeyDown,
  } = useResizablePanels(
    {
      sidebarRef,
      panelRef,
      panelInnerRef,
      gitPanelRef,
      gitPanelInnerRef,
      mainRef,
      overlayRef: resizeOverlayRef,
    },
    // Hoisted so it can read the overlay geometry computed further down; only
    // ever called during a drag/nudge, never while rendering.
    { getResizeLimits },
  );

  const onRequestClosePanels = props.onRequestClosePanels;
  const onDismissRightOverlay = props.onDismissRightOverlay ?? onRequestClosePanels;

  useSidebarOverlayEffects({
    sidebarWidth,
    shellRef,
    disabled: forceSidebarExpanded,
  });

  // `shellWidth` is observed and published by `useSidebarOverlayEffects` so the
  // right-overlay detection here shares the same single ResizeObserver instead
  // of attaching a second one to the shell root.
  const shellWidth = useSidebarOverlayStore((s) => s.shellWidth);
  const [observedSidebarWidth, setObservedSidebarWidth] = useState(0);
  useLayoutEffect(() => {
    const sidebarEl = sidebarRef.current;
    if (!sidebarEl) return;
    const update = () => {
      const next = sidebarEl.getBoundingClientRect().width;
      setObservedSidebarWidth((prev) => (Math.abs(prev - next) < 0.5 ? prev : next));
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(sidebarEl);
    return () => ro.disconnect();
  }, []);
  const layoutMetricsReady = shellWidth > 0;

  const panelVisibility = usePanelVisibility();
  // Panel intent can outlive its desktop content when the viewport becomes
  // compact. Only a panel rendered by this shell may own an overlay/backdrop.
  const rightPanelOpen =
    Boolean(rightPanel) && (props.rightPanelOpen ?? panelVisibility.rightPanelOpen);
  const gitPanelOpen =
    Boolean(gitPanel) && props.rightPanelOpen === undefined && panelVisibility.gitPanelOpen;
  const isBottom =
    props.rightPanelPlacement !== undefined
      ? props.rightPanelPlacement === "bottom"
      : terminalPosition === "bottom";
  const hasHeaders = sidebarHeader != null || contentHeader != null;
  const hasContentHeader = contentHeader != null;

  // When the right-side panel(s) cannot dock without squeezing main below
  // CONTENT_MIN_WIDTH, render them as a fixed overlay anchored to the right
  // edge (mirroring the sidebar's narrow overlay).
  const dockedRightPanelOpen = !isBottom && rightPanelOpen;
  const wantsRightOverlay = dockedRightPanelOpen || gitPanelOpen;
  // The side panel opens and closes without motion when switching threads or
  // drafts caused it, because the content it belongs to changes at once.
  const panelFocusKey = useAppStore(selectPanelFocusKey);
  const [sidePresence, setSidePresence] = useState({
    focusKey: panelFocusKey,
    open: wantsRightOverlay,
    instant: false,
  });
  const sidePanelInstant =
    sidePresence.open === wantsRightOverlay
      ? sidePresence.instant
      : sidePresence.focusKey !== panelFocusKey;
  if (sidePresence.open !== wantsRightOverlay || sidePresence.focusKey !== panelFocusKey) {
    setSidePresence({
      focusKey: panelFocusKey,
      open: wantsRightOverlay,
      instant: sidePanelInstant,
    });
  }
  // Compute the docked main width even when panels are currently overlaid, so
  // the transition between modes is driven by a stable signal.
  const wouldBeMainWidth = layoutMetricsReady
    ? shellWidth -
      observedSidebarWidth -
      (dockedRightPanelOpen ? panelWidth : 0) -
      (gitPanelOpen ? gitPanelWidth : 0)
    : null;
  const computedRightOverlayActive =
    !forceSidebarExpanded &&
    wantsRightOverlay &&
    wouldBeMainWidth !== null &&
    wouldBeMainWidth < CONTENT_MIN_WIDTH;
  const [rightOverlayMounted, setRightOverlayMounted] = useState(false);
  const [rightOverlaySlot, setRightOverlaySlot] = useState<RightOverlaySlot | null>(null);
  const [prevRightOverlay, setPrevRightOverlay] = useState<{
    wantsRightOverlay: boolean;
    rightOverlayActive: boolean;
  } | null>(null);
  const [prevOverlayDisplay, setPrevOverlayDisplay] = useState<{
    active: boolean;
    wants: boolean;
    slot: RightOverlaySlot | null;
  }>({ active: false, wants: false, slot: null });
  const shouldAutoHideRightOverlay =
    layoutMetricsReady &&
    !forceSidebarExpanded &&
    computedRightOverlayActive &&
    prevRightOverlay?.wantsRightOverlay === true &&
    !prevRightOverlay.rightOverlayActive;
  const rightOverlayActive = computedRightOverlayActive && !shouldAutoHideRightOverlay;
  const rightOverlayReady = useTwoRafReady(rightOverlayActive);
  const activeRightOverlaySlot: RightOverlaySlot | null = rightOverlayActive
    ? dockedRightPanelOpen
      ? "right"
      : gitPanelOpen
        ? "git"
        : null
    : null;
  const displayedRightOverlaySlot = activeRightOverlaySlot ?? rightOverlaySlot;
  const displayedOverlayContent =
    displayedRightOverlaySlot === "right"
      ? rightPanel
      : displayedRightOverlaySlot === "git"
        ? gitPanel
        : null;
  const rightOverlayDisplayed =
    Boolean(displayedOverlayContent) && (rightOverlayActive || rightOverlayMounted);
  const rightOverlayReadyForDisplay = rightOverlayActive && (rightOverlayReady || sidePanelInstant);
  // Edge detectors: both derive from render inputs, so adjust during render.
  // `prevRightOverlay` must lag one commit behind (it feeds
  // `shouldAutoHideRightOverlay` above), so it only catches up once metrics
  // are ready — matching the effect it replaces, which also bailed while
  // unready.
  if (
    layoutMetricsReady &&
    (prevRightOverlay?.wantsRightOverlay !== wantsRightOverlay ||
      prevRightOverlay?.rightOverlayActive !== computedRightOverlayActive)
  ) {
    setPrevRightOverlay({ wantsRightOverlay, rightOverlayActive: computedRightOverlayActive });
  }
  // Presence latching: while active (or auto-hidden while still wanted) the
  // mount/slot update immediately during render; the close path keeps its
  // slide-out timer in the effect below.
  if (
    prevOverlayDisplay.active !== rightOverlayActive ||
    prevOverlayDisplay.wants !== wantsRightOverlay ||
    prevOverlayDisplay.slot !== activeRightOverlaySlot
  ) {
    setPrevOverlayDisplay({
      active: rightOverlayActive,
      wants: wantsRightOverlay,
      slot: activeRightOverlaySlot,
    });
    if (rightOverlayActive) {
      setRightOverlayMounted(true);
      setRightOverlaySlot(activeRightOverlaySlot);
    } else if (wantsRightOverlay || sidePanelInstant) {
      // Instant path: switching threads closed it, so it leaves without a slide.
      // Auto-hide path: the overlay was never rendered (still docked when we
      // decided to dismiss). Skip the slide-out timer; there is nothing on
      // screen to animate.
      setRightOverlayMounted(false);
      setRightOverlaySlot(null);
    }
  }
  useEffect(() => {
    if (!layoutMetricsReady) {
      return;
    }
    if (shouldAutoHideRightOverlay) {
      onDismissRightOverlay?.();
    }
  }, [layoutMetricsReady, onDismissRightOverlay, shouldAutoHideRightOverlay]);
  useEffect(() => {
    if (rightOverlayActive || wantsRightOverlay) {
      return;
    }
    const timeout = window.setTimeout(() => {
      setRightOverlayMounted(false);
      setRightOverlaySlot(null);
    }, RIGHT_OVERLAY_EXIT_MS);
    return () => window.clearTimeout(timeout);
  }, [rightOverlayActive, wantsRightOverlay]);

  // Cap the overlay panel width so it does not cover the whole viewport when
  // the window is very narrow — leave room for the user to click main to
  // dismiss via the backdrop and to see the underlying content.
  const overlayMaxWidth = layoutMetricsReady
    ? compactLayout
      ? shellWidth
      : Math.max(CONTENT_MIN_WIDTH, shellWidth - RIGHT_OVERLAY_MIN_GUTTER)
    : undefined;
  const overlayRightPanelWidth =
    overlayMaxWidth !== undefined ? Math.min(panelWidth, overlayMaxWidth) : panelWidth;
  const overlayGitPanelWidth =
    overlayMaxWidth !== undefined ? Math.min(gitPanelWidth, overlayMaxWidth) : gitPanelWidth;
  const titlebarHeight = nativeTitlebarHeight();
  const rightOverlayTop = hasContentHeader
    ? typeof titlebarHeight === "number"
      ? `${titlebarHeight}px`
      : titlebarHeight
    : "0px";
  const rightPanelAsOverlay = rightOverlayDisplayed && displayedRightOverlaySlot === "right";
  const gitPanelAsOverlay = rightOverlayDisplayed && displayedRightOverlaySlot === "git";
  const rightWindowChromeActive = !compactLayout && hasRightWindowChrome() && !hasContentHeader;
  const hasContentDragRegion = hasNativeWindowChrome() && !hasContentHeader;
  const rightChromeOwner = rightWindowChromeActive
    ? (dockedRightPanelOpen || gitPanelOpen) && !rightOverlayActive
      ? "panel"
      : "content"
    : undefined;

  // Overlay panels are resizable too, but with their own bounds: capped by the
  // gutter (above) and floored just above the width at which the panel would
  // dock again. Re-docking mid-drag would swap the docked/overlay <aside> under
  // the cursor and drop the drag, so a resize must never flip the mode. The
  // floor ignores a second open panel's width, which only makes it stricter.
  const overlayDockFloor = shellWidth - observedSidebarWidth - CONTENT_MIN_WIDTH + 1;
  function getResizeLimits(target: ResizeTarget): ResizeLimits | null {
    if (!rightOverlayActive || overlayMaxWidth === undefined) return null;
    const isOverlaySlot =
      (target === "panel" && rightPanelAsOverlay) || (target === "git-panel" && gitPanelAsOverlay);
    if (!isOverlaySlot) return null;
    return { min: overlayDockFloor, max: overlayMaxWidth };
  }

  return (
    <div
      ref={shellRef}
      data-compact-layout={compactLayout || undefined}
      data-mobile-home={(compactLayout && props.compactHome) || undefined}
      data-mobile-navigation={(compactLayout && props.mobileNavigation) || undefined}
      data-right-window-chrome={rightWindowChromeActive || undefined}
      data-right-chrome-owner={rightChromeOwner}
      className="poracode-shell flex h-full min-h-0 overflow-hidden bg-background text-foreground"
      style={hasHeaders ? { paddingTop: 0 } : undefined}
    >
      <MacCollapsedTracker shellRef={shellRef} forceSidebarExpanded={forceSidebarExpanded} />

      {!hasHeaders && <div aria-hidden="true" className="poracode-drag-region" />}

      <ShellSidebarBackdrop forceSidebarExpanded={forceSidebarExpanded} />
      <ShellSidebarSpacer
        hasHeaders={hasHeaders}
        forceSidebarExpanded={forceSidebarExpanded}
        collapsedWidth={collapsedSidebarWidth}
      />

      <ShellSidebarAside
        sidebarRef={sidebarRef}
        sidebarHeader={sidebarHeader}
        sidebar={sidebar}
        hasHeaders={hasHeaders}
        hasContentHeader={hasContentHeader}
        forceSidebarExpanded={forceSidebarExpanded}
      />
      <SidebarWidthDriver
        sidebarRef={sidebarRef}
        sidebarWidth={sidebarWidth}
        forceSidebarExpanded={forceSidebarExpanded}
        collapsedWidth={collapsedSidebarWidth}
      />

      <MemoShellSidebarResizeHandle
        hasHeaders={hasHeaders}
        hasContentHeader={hasContentHeader}
        forceSidebarExpanded={forceSidebarExpanded}
        compactLayout={compactLayout}
        onResizeStart={handleSidebarResizeStart}
        onResizeKeyDown={handleSidebarResizeKeyDown}
      />

      <div
        data-poracode-shell-content=""
        className={`flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden ${
          rightOverlayDisplayed ? "" : "[isolation:isolate]"
        }`}
      >
        {contentHeader && (
          <div
            className={`poracode-overlay-header ${macosTrafficLightPadClass} flex shrink-0 items-center gap-3 bg-[var(--content-background)] px-2`}
            style={overlayHeaderStyle()}
          >
            {contentHeader}
          </div>
        )}

        {/* z-0 keeps main + right panel (resize handles are z-20) below the title row when rows overlap
            (subpixel or env() mismatch on macOS can otherwise paint the panel over the content header). */}
        <div
          className={`relative flex min-h-0 min-w-0 flex-1 overflow-hidden ${
            rightOverlayDisplayed ? "" : "z-0"
          }`}
        >
          {rightOverlayDisplayed && onDismissRightOverlay && (
            <div
              className={`fixed inset-0 z-[45] bg-black/50 transition-opacity duration-200 ${
                rightOverlayReadyForDisplay ? "opacity-100" : "opacity-0"
              }`}
              onClick={onDismissRightOverlay}
              aria-hidden="true"
            />
          )}

          <div
            className={`relative flex min-h-0 min-w-0 flex-1 overflow-hidden ${isBottom && rightPanel ? "flex-col" : ""}`}
          >
            <main
              ref={mainRef}
              data-content-drag-region={hasContentDragRegion ? "" : undefined}
              className="relative h-full min-h-0 min-w-0 flex-1 overflow-hidden"
            >
              {hasContentDragRegion && (
                <div aria-hidden="true" className="poracode-content-drag-region" />
              )}
              <div className={`relative h-full min-h-0${hasContentDragRegion ? " z-[1]" : ""}`}>
                {content}
              </div>
            </main>

            {rightPanel ? (
              <AsideSlot
                orientation={isBottom ? "horizontal" : "vertical"}
                isOpen={rightPanelOpen}
                targetWidth={rightPanelAsOverlay ? overlayRightPanelWidth : panelWidth}
                targetHeight={panelHeight}
                onResizeStart={isBottom ? handlePanelBottomResizeStart : handlePanelResizeStart}
                onResizeKeyDown={
                  isBottom ? handlePanelBottomResizeKeyDown : handlePanelResizeKeyDown
                }
                panelRef={panelRef}
                panelInnerRef={panelInnerRef}
                ariaLabel={props.rightPanelResizeLabel ?? t`Resize terminal panel`}
                overlay={rightPanelAsOverlay}
                overlayReady={rightOverlayReadyForDisplay}
                overlayTop={rightOverlayTop}
                instant={!isBottom && sidePanelInstant}
                contentDragRegion={hasContentDragRegion}
              >
                {rightPanel}
              </AsideSlot>
            ) : null}
          </div>

          {gitPanel ? (
            <AsideSlot
              orientation="vertical"
              isOpen={gitPanelOpen}
              targetWidth={gitPanelAsOverlay ? overlayGitPanelWidth : gitPanelWidth}
              onResizeStart={handleGitPanelResizeStart}
              onResizeKeyDown={handleGitPanelResizeKeyDown}
              panelRef={gitPanelRef}
              panelInnerRef={gitPanelInnerRef}
              ariaLabel={t`Resize git panel`}
              overlay={gitPanelAsOverlay}
              overlayReady={rightOverlayReadyForDisplay}
              overlayTop={rightOverlayTop}
              instant={sidePanelInstant}
              contentDragRegion={hasContentDragRegion}
            >
              {gitPanel}
            </AsideSlot>
          ) : null}
        </div>
      </div>

      <div
        ref={resizeOverlayRef}
        aria-hidden="true"
        className="fixed inset-0 z-50"
        style={{ display: "none" }}
      />
    </div>
  );
}
