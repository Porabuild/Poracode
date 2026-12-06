import { COMMIT_EASING, SNAP_BACK_EASING, SNAP_BACK_MS } from "./lightboxPagerMath";

/** Upward drag moves the image this share of the finger's travel: a stretch, never a dismissal. */
const UP_RESISTANCE = 0.25;
/** Largest upward stretch, in px. */
const UP_MAX_PX = 48;
/** Progress reaches 1 after a downward drag of this share of the viewport height. */
const PROGRESS_HEIGHT_RATIO = 0.5;
/** Image shrink at full progress. */
const MAX_SCALE_LOSS = 0.15;
/** Backdrop opacity lost at full progress. */
const MAX_BACKDROP_LOSS = 0.7;
/** The chrome fades this many times faster than progress, so it is gone a third of the way in. */
const CHROME_FADE_RATE = 3;
/** A release at or past this share of the viewport height closes. */
const COMMIT_DISTANCE_RATIO = 0.15;
/** Minimum downward release speed (px/ms) that closes a short flick. */
const FLICK_MIN_VELOCITY = 0.5;
/** A flick must also have dragged at least this far (px) so a tap-jitter never closes. */
const FLICK_MIN_OFFSET = 24;

export const DISMISS_CLOSE_MS = 200;
export const DISMISS_CLOSE_EASING = COMMIT_EASING;
export const DISMISS_SNAP_BACK_MS = SNAP_BACK_MS;
export const DISMISS_SNAP_BACK_EASING = SNAP_BACK_EASING;

/** Pointer kinds a finger-like swipe down can dismiss with; a mouse never does. */
export function isDismissPointerType(pointerType: string): boolean {
  return pointerType === "touch" || pointerType === "pen";
}

/**
 * Whether a gesture that has just passed the swipe slop is a vertical one. A
 * tie belongs to the horizontal pager, so the dismissal only claims a drag that
 * is clearly more vertical than horizontal.
 */
export function isVerticalDrag(dx: number, dy: number): boolean {
  return Math.abs(dy) > Math.abs(dx);
}

/**
 * Displayed vertical offset for a raw drag of `rawDy`: it follows the finger
 * downward and stretches only a little upward, to a hard cap.
 */
export function dismissOffset(rawDy: number): number {
  if (!Number.isFinite(rawDy)) return 0;
  return rawDy >= 0 ? rawDy : Math.max(rawDy * UP_RESISTANCE, -UP_MAX_PX);
}

/** Share, 0 to 1, of the way to a full dismissal that `offset` represents in a viewport `height` tall. */
export function dismissProgress(offset: number, height: number): number {
  if (!(height > 0) || !Number.isFinite(offset)) return 0;
  return Math.min(1, Math.max(0, offset / (PROGRESS_HEIGHT_RATIO * height)));
}

export interface DismissVisuals {
  /** Scale of the image (or track). */
  scale: number;
  /** Multiplier of the backdrop's opacity. */
  backdropOpacity: number;
  /** Opacity of the chrome: toolbar, counter, buttons, strip and status chip. */
  chromeOpacity: number;
}

/** The look of a drag at `progress` (clamped to 0 to 1). */
export function dismissVisuals(progress: number): DismissVisuals {
  const p = Math.min(1, Math.max(0, progress));
  return {
    scale: 1 - MAX_SCALE_LOSS * p,
    backdropOpacity: 1 - MAX_BACKDROP_LOSS * p,
    chromeOpacity: Math.min(1, Math.max(0, 1 - CHROME_FADE_RATE * p)),
  };
}

/** Whether releasing at `offset` and downward speed `velocityPxPerMs` closes the lightbox. */
export function shouldCommitDismiss(
  offset: number,
  velocityPxPerMs: number,
  height: number,
): boolean {
  if (!(height > 0)) return false;
  if (offset >= COMMIT_DISTANCE_RATIO * height) return true;
  return velocityPxPerMs >= FLICK_MIN_VELOCITY && offset >= FLICK_MIN_OFFSET;
}
