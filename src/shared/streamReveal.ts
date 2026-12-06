export const INITIAL_STREAM_REVEAL_RATE = 60;

const MIN_CHARS_PER_SECOND = 25;
const MAX_CHARS_PER_SECOND = 2_500;
const DRAIN_WINDOW_SECONDS = 0.24;
const VELOCITY_LERP = 0.15;
const ARRIVAL_RATE_ALPHA = 0.35;
const MAX_SINGLE_STEP_SECONDS = 0.05;
const VIRTUAL_STEP_SECONDS = 1 / 60;
const MAX_VIRTUAL_STEPS = 600;
const SNAP_THRESHOLD_CHARS = 0.25;
const MIN_DECAY_VELOCITY = 0.01;

export interface StreamRevealState {
  shown: number;
  velocity: number;
  arrivalRate: number;
}

export function streamArrivalRate(previous: number, chars: number, elapsedSeconds: number) {
  if (elapsedSeconds <= 0.005 || elapsedSeconds >= 2) return previous;
  return Math.min(
    MAX_CHARS_PER_SECOND,
    Math.max(
      MIN_CHARS_PER_SECOND,
      previous * (1 - ARRIVAL_RATE_ALPHA) + (chars / elapsedSeconds) * ARRIVAL_RATE_ALPHA,
    ),
  );
}

export function streamRevealVelocity(velocity: number, arrivalRate: number, backlog: number) {
  const next =
    backlog > 0
      ? Math.min(MAX_CHARS_PER_SECOND, Math.max(arrivalRate, backlog / DRAIN_WINDOW_SECONDS))
      : 0;
  return velocity + (next - velocity) * VELOCITY_LERP;
}

export function advanceStreamReveal(
  state: StreamRevealState,
  targetLength: number,
  elapsedSeconds: number,
): StreamRevealState {
  let shown = Math.min(state.shown, targetLength);
  let velocity = state.velocity;
  const arrivalRate = state.arrivalRate;
  if (elapsedSeconds <= 0) {
    return { shown, velocity, arrivalRate };
  }

  if (elapsedSeconds <= MAX_SINGLE_STEP_SECONDS) {
    const backlog = targetLength - shown;
    velocity = streamRevealVelocity(velocity, arrivalRate, backlog);
    if (backlog > 0) {
      shown = Math.min(targetLength, shown + velocity * elapsedSeconds);
      if (targetLength - shown < SNAP_THRESHOLD_CHARS) {
        shown = targetLength;
      }
    }
    return { shown, velocity, arrivalRate };
  }

  let remaining = elapsedSeconds;
  for (let step = 0; step < MAX_VIRTUAL_STEPS && remaining > 0; step += 1) {
    const backlog = targetLength - shown;
    if (backlog <= 0) {
      velocity *= (1 - VELOCITY_LERP) ** (1 + remaining / VIRTUAL_STEP_SECONDS);
      if (velocity < MIN_DECAY_VELOCITY) velocity = 0;
      remaining = 0;
      break;
    }
    const dt = Math.min(remaining, VIRTUAL_STEP_SECONDS);
    velocity = streamRevealVelocity(velocity, arrivalRate, backlog);
    shown = Math.min(targetLength, shown + velocity * dt);
    if (targetLength - shown < SNAP_THRESHOLD_CHARS) {
      shown = targetLength;
    }
    remaining -= dt;
  }

  if (remaining > 0) {
    const backlog = targetLength - shown;
    if (backlog > 0) {
      const rate = Math.min(
        MAX_CHARS_PER_SECOND,
        Math.max(velocity, arrivalRate, backlog / DRAIN_WINDOW_SECONDS),
      );
      shown = Math.min(targetLength, shown + rate * remaining);
      if (targetLength - shown < SNAP_THRESHOLD_CHARS) {
        shown = targetLength;
      }
      velocity = shown >= targetLength ? 0 : rate;
    } else {
      velocity = 0;
    }
  }

  return { shown, velocity, arrivalRate };
}
