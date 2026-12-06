import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type TransitionEvent as ReactTransitionEvent,
} from "react";
import {
  COMMIT_EASING,
  PAGER_GAP_PX,
  SNAP_BACK_EASING,
  SNAP_BACK_MS,
  commitDurationMs,
  dragOffset,
  inverseRubberBandOffset,
  parseTranslateX,
  shouldCommitSwipe,
} from "./lightboxPagerMath";

/** `transitionend` is the normal finish; this covers a transition the browser never runs. */
const SETTLE_FALLBACK_MS = 400;
/** Below this many pixels of travel there is nothing to animate. */
const SETTLE_MIN_TRAVEL_PX = 1;

type SettleDirection = -1 | 0 | 1;

/**
 * The pager's discrete phases. The offset itself is never React state: it is
 * written straight to the track element, so a drag renders nothing.
 */
type TrackState =
  | { readonly phase: "idle" }
  | { readonly phase: "dragging" }
  /** A fresh object per settle, so the fallback timer restarts with each one. */
  | { readonly phase: "settling"; readonly token: number };

const IDLE_TRACK: TrackState = { phase: "idle" };
const DRAGGING_TRACK: TrackState = { phase: "dragging" };

/** What the zoom hook's touch handling drives; the pager owns the track and the index. */
export interface LightboxSwipeController {
  /**
   * A finger went down. When it lands on a settle in flight, that settle is
   * cancelled (it will not navigate), the track holds still at the offset it
   * had reached, and this returns true: the pager owns the gesture from there,
   * continuing with `drag`, `release` or `cancel`.
   */
  begin: () => boolean;
  /** The horizontal lock holds; `dx` is the drag since the touch started. */
  drag: (dx: number, stageWidth: number) => void;
  /** The finger lifted. Returns whether the release navigates to a neighbor. */
  release: (dx: number, velocity: number, stageWidth: number) => boolean;
  /** The gesture was abandoned (cancel, lost capture): settle back in place. */
  cancel: () => void;
}

export function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/**
 * Track state for the lightbox's swipe pager: follows the finger, settles to a
 * neighbor or back with a CSS transition, and hands the index change to
 * `onIndexChange` in the same render that resets the track to rest. The
 * transform and transition are written to the track element directly (a drag
 * moves at pointer rate without rendering); React state holds only the phase.
 * Any other change of the open page (keys, buttons, thumbnails, a live gallery
 * update) ends a drag or settle at once, so those paths never animate. A finger
 * that lands on a settle takes the track over from where it is.
 */
export function useImageLightboxPager(options: {
  index: number;
  count: number;
  /** Identity of the open page; a drag or settle never outlives it. */
  pageKey: string;
  onIndexChange: (index: number) => void;
}) {
  const { index, count, pageKey, onIndexChange } = options;
  const trackRef = useRef<HTMLDivElement>(null);
  const [track, setTrack] = useState<TrackState>(IDLE_TRACK);
  const [trackPageKey, setTrackPageKey] = useState(pageKey);
  if (trackPageKey !== pageKey) {
    setTrackPageKey(pageKey);
    if (track.phase !== "idle") setTrack(IDLE_TRACK);
  }
  // Mirrors `track.phase` for the event handlers, so a drag move that changes
  // nothing never calls a setter. Written by `commitTrack` and the rest layout effect.
  const phaseRef = useRef<TrackState["phase"]>("idle");
  // Displayed offset at the latest drag sample; a cancel settles back from here.
  const dragXRef = useRef(0);
  // Uncompressed drag coordinate the current gesture started from: 0, or where
  // it caught a settle (a rubber-banded offset is inverted back to its raw drag).
  const baseXRef = useRef(0);
  // Stage width at the latest drag or release, for inverting a caught rubber band.
  const stageWidthRef = useRef(0);
  // Source of settle tokens. Every settle takes the next one, so a late
  // `transitionend` or timer of an earlier settle can never finish a later one.
  const settleTokenRef = useRef(0);
  // The navigation a running settle performs when it ends; null once cancelled or
  // finished. Its token names the one settle whose completion callbacks count.
  const pendingRef = useRef<{
    token: number;
    direction: SettleDirection;
    fromIndex: number;
  } | null>(null);

  function commitTrack(next: TrackState) {
    phaseRef.current = next.phase;
    setTrack(next);
  }

  // At rest the track carries no inline transform or transition. Runs in the
  // commit that applies the new index, so the reset and the navigation paint
  // together. A new index resets the track whatever the phase: a drag and its
  // release can batch into one commit that leaves the phase `idle` throughout,
  // so the phase alone never notices the offset the drag left behind.
  const restIndexRef = useRef(index);
  useLayoutEffect(() => {
    const indexChanged = restIndexRef.current !== index;
    restIndexRef.current = index;
    if (track.phase !== "idle" && !indexChanged) return;
    if (track.phase === "idle") {
      phaseRef.current = "idle";
      dragXRef.current = 0;
      baseXRef.current = 0;
      pendingRef.current = null;
    }
    const element = trackRef.current;
    if (!element) return;
    // Both clear in the same task, so nothing animates the return to rest.
    element.style.transform = "";
    element.style.transition = "";
  }, [track, index]);

  /** Ends the settle `token` names; a callback from any other settle does nothing. */
  function finishSettle(token: number) {
    const pending = pendingRef.current;
    if (!pending || pending.token !== token) return;
    pendingRef.current = null;
    commitTrack(IDLE_TRACK);
    if (pending.direction !== 0) onIndexChange(pending.fromIndex + pending.direction);
  }

  const finishSettleFromTimer = useEffectEvent(finishSettle);
  useEffect(() => {
    if (track.phase !== "settling") return;
    const { token } = track;
    const timer = setTimeout(() => finishSettleFromTimer(token), SETTLE_FALLBACK_MS);
    return () => clearTimeout(timer);
  }, [track]);

  function writeTrack(x: number, transition: string) {
    const element = trackRef.current;
    if (!element) return;
    element.style.transform = `translate3d(${x}px, 0, 0)`;
    element.style.transition = transition;
  }

  function settle(fromX: number, direction: SettleDirection, stageWidth: number, vx: number) {
    const targetX = direction === 0 ? 0 : -direction * (stageWidth + PAGER_GAP_PX);
    const travel = Math.abs(targetX - fromX);
    dragXRef.current = 0;
    baseXRef.current = 0;
    if (prefersReducedMotion() || travel < SETTLE_MIN_TRAVEL_PX) {
      pendingRef.current = null;
      commitTrack(IDLE_TRACK);
      if (direction !== 0) onIndexChange(index + direction);
      return;
    }
    const durationMs = direction === 0 ? SNAP_BACK_MS : commitDurationMs(travel, vx);
    const easing = direction === 0 ? SNAP_BACK_EASING : COMMIT_EASING;
    writeTrack(targetX, `transform ${durationMs}ms ${easing}`);
    const token = settleTokenRef.current + 1;
    settleTokenRef.current = token;
    pendingRef.current = { token, direction, fromIndex: index };
    commitTrack({ phase: "settling", token });
  }

  const controller: LightboxSwipeController = {
    begin() {
      const element = trackRef.current;
      const pending = pendingRef.current;
      if (!pending || !element) {
        baseXRef.current = 0;
        return false;
      }
      // Where the transition is right now; the pending navigation is dropped,
      // and neither its transitionend nor its fallback timer can fire it later.
      const x = parseTranslateX(getComputedStyle(element).transform);
      pendingRef.current = null;
      // Without a neighbor the track shows a rubber-banded offset, and `drag`
      // compresses its coordinate again: continue from the raw drag behind it.
      baseXRef.current = hasNeighbor(index, count, x)
        ? x
        : inverseRubberBandOffset(x, stageWidthRef.current);
      dragXRef.current = x;
      writeTrack(x, "none");
      commitTrack(DRAGGING_TRACK);
      return true;
    },
    drag(dx, stageWidth) {
      if (!(stageWidth > 0)) return;
      stageWidthRef.current = stageWidth;
      const total = baseXRef.current + dx;
      const x = dragOffset(total, stageWidth, hasNeighbor(index, count, total));
      dragXRef.current = x;
      const element = trackRef.current;
      if (element) element.style.transform = `translate3d(${x}px, 0, 0)`;
      if (phaseRef.current !== "dragging") commitTrack(DRAGGING_TRACK);
    },
    release(dx, velocity, stageWidth) {
      if (!(stageWidth > 0)) {
        settle(dragXRef.current, 0, 0, 0);
        return false;
      }
      stageWidthRef.current = stageWidth;
      // The displayed offset relative to the open page decides, so a drag that
      // began on a caught settle counts the distance the track had already travelled.
      const total = baseXRef.current + dx;
      const neighbor = hasNeighbor(index, count, total);
      const commit = neighbor && shouldCommitSwipe(total, velocity, stageWidth);
      const fromX = dragOffset(total, stageWidth, neighbor);
      settle(fromX, commit ? (total < 0 ? 1 : -1) : 0, stageWidth, velocity);
      return commit;
    },
    cancel() {
      settle(dragXRef.current, 0, 0, 0);
    },
  };

  return {
    controller,
    /** Ref of the track element; its transform and transition belong to this hook. */
    trackRef,
    /** True while the track is dragged or settling; it promotes its layer only then. */
    trackActive: track.phase !== "idle",
    onTransitionEnd(event: ReactTransitionEvent<HTMLDivElement>) {
      // Transitions of the slides' own images bubble up, and the track animates
      // only its transform: nothing else ends a settle. The rendered phase names
      // the settle this handler belongs to; an older one's token no longer matches.
      if (event.target !== event.currentTarget || event.propertyName !== "transform") return;
      if (track.phase === "settling") finishSettle(track.token);
    },
  };
}

/** A drag to the left reveals the next slide, to the right the previous one. */
function hasNeighbor(index: number, count: number, dx: number): boolean {
  const target = index + (dx < 0 ? 1 : -1);
  return target >= 0 && target < count;
}
