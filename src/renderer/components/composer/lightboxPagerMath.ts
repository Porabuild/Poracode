/** Gap between neighboring slides, in CSS pixels. */
export const PAGER_GAP_PX = 16;

/** A drag past this share of the stage width commits to the neighbor. */
const COMMIT_DISTANCE_RATIO = 0.25;
/** Minimum release speed (px/ms) that commits a short flick. */
const FLICK_MIN_VELOCITY = 0.45;
/** A flick must also travel at least this far (px) so a tap-jitter never navigates. */
const FLICK_MIN_DISTANCE = 16;
/** Pointer samples older than this (ms) before release do not count towards velocity. */
const VELOCITY_WINDOW_MS = 100;
const RUBBER_BAND_COEFFICIENT = 0.55;
/** Floor (px/ms) for the commit animation speed, so a slow release still finishes promptly. */
const MIN_SETTLE_VELOCITY = 1.2;
const COMMIT_MIN_MS = 160;
const COMMIT_MAX_MS = 320;

export const SNAP_BACK_MS = 220;
export const COMMIT_EASING = "cubic-bezier(0.22, 0.61, 0.36, 1)";
export const SNAP_BACK_EASING = "cubic-bezier(0.25, 1, 0.5, 1)";

export interface VelocitySample {
  /** Pointer event timestamp, in ms. */
  t: number;
  /** Pointer x, in CSS px. */
  x: number;
}

/** Append a sample and drop the ones that can no longer count towards a release. */
export function recordVelocitySample(samples: VelocitySample[], t: number, x: number): void {
  samples.push({ t, x });
  const oldest = t - VELOCITY_WINDOW_MS;
  let stale = 0;
  while (stale < samples.length - 1 && (samples[stale]?.t ?? t) < oldest) stale += 1;
  if (stale > 0) samples.splice(0, stale);
}

/**
 * Horizontal release velocity in px/ms from the samples in the last
 * {@link VELOCITY_WINDOW_MS} before the release. A finger that rested before
 * lifting, or a single sample, has no velocity.
 */
export function releaseVelocity(
  samples: readonly VelocitySample[],
  releaseTime: number,
  releaseX: number,
): number {
  const recent = [...samples, { t: releaseTime, x: releaseX }].filter(
    (sample) => sample.t >= releaseTime - VELOCITY_WINDOW_MS,
  );
  const first = recent[0];
  const last = recent[recent.length - 1];
  if (!first || !last || recent.length < 2) return 0;
  const elapsed = last.t - first.t;
  return elapsed > 0 ? (last.x - first.x) / elapsed : 0;
}

/** Diminishing-returns offset for a drag with nothing to reveal in that direction. */
export function rubberBandOffset(dx: number, width: number): number {
  if (!(width > 0) || dx === 0) return 0;
  return Math.sign(dx) * width * (1 - 1 / ((Math.abs(dx) * RUBBER_BAND_COEFFICIENT) / width + 1));
}

/**
 * Largest share of the width {@link inverseRubberBandOffset} inverts. The band
 * only approaches the width, so a displayed offset at or past it is unreachable
 * and would otherwise invert to infinity.
 */
const MAX_INVERTIBLE_OFFSET_RATIO = 0.9999;

/**
 * The drag distance whose {@link rubberBandOffset} is `offset`: the exact inverse,
 * used to recover the uncompressed coordinate from an offset already on screen.
 */
export function inverseRubberBandOffset(offset: number, width: number): number {
  if (!(width > 0) || offset === 0) return 0;
  const shown = Math.min(Math.abs(offset), width * MAX_INVERTIBLE_OFFSET_RATIO);
  return (Math.sign(offset) * ((width / RUBBER_BAND_COEFFICIENT) * shown)) / (width - shown);
}

/**
 * Track offset for a drag of `dx`. With a neighbor the track follows the
 * finger, up to the neighbor's resting position; without one it rubber-bands.
 */
export function dragOffset(dx: number, width: number, hasNeighbor: boolean): number {
  if (!hasNeighbor) return rubberBandOffset(dx, width);
  const limit = width + PAGER_GAP_PX;
  return Math.min(limit, Math.max(-limit, dx));
}

/** Whether releasing a drag of `dx` at velocity `vx` moves to the neighbor. */
export function shouldCommitSwipe(dx: number, vx: number, width: number): boolean {
  if (!(width > 0)) return false;
  if (Math.abs(dx) >= COMMIT_DISTANCE_RATIO * width) return true;
  return (
    Math.abs(vx) >= FLICK_MIN_VELOCITY &&
    Math.abs(dx) >= FLICK_MIN_DISTANCE &&
    Math.sign(vx) === Math.sign(dx)
  );
}

/** Duration of the commit animation covering `remaining` px at release speed `vx`. */
export function commitDurationMs(remaining: number, vx: number): number {
  const duration = remaining / Math.max(Math.abs(vx), MIN_SETTLE_VELOCITY);
  return Math.min(COMMIT_MAX_MS, Math.max(COMMIT_MIN_MS, duration));
}

/**
 * Horizontal translation, in px, of a `transform` value: the 5th entry of a
 * computed `matrix(...)`, the 13th of `matrix3d(...)`, or the first length of
 * an authored `translate`/`translate3d`/`translateX`. `none`, empty and
 * unreadable values are 0. Browsers report a mid-transition transform as a
 * matrix, so this is how a settle in flight is read.
 */
export function parseTranslateX(transform: string): number {
  const value = transform.trim();
  if (value === "" || value === "none") return 0;
  const matrix = /^matrix(3d)?\(([^)]*)\)$/u.exec(value);
  if (matrix) {
    const entries = (matrix[2] ?? "").split(",").map((entry) => Number.parseFloat(entry));
    const x = entries[matrix[1] ? 12 : 4];
    return x !== undefined && Number.isFinite(x) ? x : 0;
  }
  const translate = /^translate(?:3d|X)?\(\s*(-?[\d.]+)/u.exec(value);
  const x = translate ? Number(translate[1]) : 0;
  return Number.isFinite(x) ? x : 0;
}
