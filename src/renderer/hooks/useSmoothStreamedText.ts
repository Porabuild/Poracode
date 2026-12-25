import { useContext, useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  INITIAL_STREAM_REVEAL_RATE,
  advanceStreamReveal,
  streamArrivalRate,
} from "@/shared/streamReveal";
import { PaneVisibility } from "@/renderer/paneVisibility";
import {
  SuppressInitialStreamReveal,
  nowMs,
  readStreamRevealProgress,
  syncStreamRevealProgress,
} from "./streamRevealProgress";

const IDLE_GRACE_MS = 200;
const FRAME_TIME_TOLERANCE_MS = 0.5;
const STALLED_FRAME_THRESHOLD_MS = 120;
const WAKE_LEAD_MS = 3;
const TIMER_SLEEP_THRESHOLD_MS = 6;

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";
let reducedMotionMedia: MediaQueryList | null = null;
let reducedMotionSubscribers = 0;

function getReducedMotionMedia(): MediaQueryList | null {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return null;
  reducedMotionMedia ??= window.matchMedia(REDUCED_MOTION_QUERY);
  return reducedMotionMedia;
}

function subscribeToReducedMotion(onChange: () => void): () => void {
  const media = getReducedMotionMedia();
  if (!media) return () => {};
  reducedMotionSubscribers += 1;
  media.addEventListener("change", onChange);
  return () => {
    media.removeEventListener("change", onChange);
    reducedMotionSubscribers -= 1;
    if (reducedMotionSubscribers === 0) reducedMotionMedia = null;
  };
}

function getReducedMotionSnapshot(): boolean {
  return getReducedMotionMedia()?.matches ?? false;
}

function subscribeToDocumentHidden(onChange: () => void): () => void {
  if (typeof document === "undefined") return () => {};
  document.addEventListener("visibilitychange", onChange);
  return () => {
    document.removeEventListener("visibilitychange", onChange);
  };
}

function getDocumentHiddenSnapshot(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

const subscribeToNothing = () => () => {};
const getFalseSnapshot = () => false;

export interface SmoothStreamedTextOptions {
  progressKey?: string;
  initialVelocity?: number;
  initialArrivalRate?: number;
}

export function useSmoothStreamedText(
  text: string,
  isStreaming: boolean,
  minEmitIntervalMs = 0,
  initialText = text,
  options?: SmoothStreamedTextOptions,
): string {
  const reduceMotion = useSyncExternalStore(
    isStreaming ? subscribeToReducedMotion : subscribeToNothing,
    isStreaming ? getReducedMotionSnapshot : getFalseSnapshot,
    getFalseSnapshot,
  );
  const documentHidden = useSyncExternalStore(
    isStreaming ? subscribeToDocumentHidden : subscribeToNothing,
    isStreaming ? getDocumentHiddenSnapshot : getFalseSnapshot,
    getFalseSnapshot,
  );
  const paneVisible = useContext(PaneVisibility);
  const suppressInitialReveal = useContext(SuppressInitialStreamReveal);
  const animate = isStreaming && !reduceMotion && !suppressInitialReveal;
  const isVisible = paneVisible && !documentHidden;

  const [revealed, setRevealed] = useState(initialText);
  const targetRef = useRef(text);
  const shownRef = useRef(initialText.length);
  const emittedRef = useRef(initialText.length);
  const velocityRef = useRef(options?.initialVelocity ?? 0);
  const arrivalRateRef = useRef(options?.initialArrivalRate ?? INITIAL_STREAM_REVEAL_RATE);
  const lastChunkTimeRef = useRef(0);
  const idleSinceRef = useRef<number | null>(null);
  const frameRef = useRef<number | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const skippedFrameMsRef = useRef(0);
  const lastFrameRef = useRef<number | null>(null);
  const lastClockRef = useRef<number>(nowMs());
  const pendingFrameQueuedAtRef = useRef<number | null>(null);
  const hiddenAtRef = useRef<number | null>(null);
  const nextEmitAtRef = useRef<number | null>(null);
  const minEmitIntervalRef = useRef(minEmitIntervalMs);
  const progressKeyRef = useRef(options?.progressKey);
  const isVisibleRef = useRef(isVisible);
  const tickRef = useRef<(now: number) => void>(() => undefined);

  useEffect(() => {
    minEmitIntervalRef.current = minEmitIntervalMs;
    nextEmitAtRef.current = null;
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
      skippedFrameMsRef.current = 0;
      if (
        isVisibleRef.current &&
        frameRef.current === null &&
        (targetRef.current.length > shownRef.current ||
          Math.floor(shownRef.current) !== emittedRef.current)
      ) {
        pendingFrameQueuedAtRef.current = nowMs();
        frameRef.current = requestAnimationFrame((frameNow) => tickRef.current(frameNow));
      }
    }
  }, [minEmitIntervalMs]);

  useEffect(() => {
    progressKeyRef.current = options?.progressKey;
    isVisibleRef.current = isVisible;
  }, [options?.progressKey, isVisible]);

  // Latest-tick holder: assigned in an effect (never during render). The tick
  // closure only touches refs and the stable setRevealed, so one assignment on
  // mount stays fresh; rAF callbacks always read through the ref.
  useEffect(() => {
    tickRef.current = (now) => {
      frameRef.current = null;
      const skippedFrameMs = skippedFrameMsRef.current;
      skippedFrameMsRef.current = 0;
      if (!isVisibleRef.current) return;

      const previous = lastFrameRef.current;
      let elapsed: number;
      if (previous !== null) {
        elapsed = Math.max(0, (now - previous) / 1_000);
      } else {
        const wallGapMs =
          pendingFrameQueuedAtRef.current !== null ? nowMs() - pendingFrameQueuedAtRef.current : 0;
        elapsed = wallGapMs > STALLED_FRAME_THRESHOLD_MS ? wallGapMs / 1_000 : 0.016;
      }
      lastFrameRef.current = now;
      pendingFrameQueuedAtRef.current = null;

      const wallNow = nowMs();
      lastClockRef.current = wallNow;

      const target = targetRef.current;
      if (shownRef.current > target.length) shownRef.current = target.length;
      const backlog = target.length - shownRef.current;
      const displayStepMs = elapsed > 0 && elapsed < 0.008 ? elapsed * 1_000 : skippedFrameMs;
      // Velocity eases per frame. Integrate the skipped steps without asking
      // Chromium to prepare a frame for each one. Stalls use normal catch-up.
      const steps =
        skippedFrameMs && elapsed <= 0.06
          ? Math.max(1, Math.min(24, Math.round((elapsed * 1_000) / skippedFrameMs)))
          : 1;
      let advanced = {
        shown: shownRef.current,
        velocity: velocityRef.current,
        arrivalRate: arrivalRateRef.current,
      };
      for (let step = 0; step < steps; step++) {
        advanced = advanceStreamReveal(advanced, target.length, elapsed / steps);
      }
      shownRef.current = advanced.shown;
      velocityRef.current = advanced.velocity;

      if (backlog > 0) {
        idleSinceRef.current = null;
      } else if (idleSinceRef.current === null) {
        // Backlog is drained; record when idle began for the grace window
        idleSinceRef.current = now;
      }

      const nextCount = Math.floor(shownRef.current);
      const interval = minEmitIntervalRef.current;
      const nextEmitAt = nextEmitAtRef.current;
      if (
        nextCount !== emittedRef.current &&
        (interval === 0 || nextEmitAt === null || now + FRAME_TIME_TOLERANCE_MS >= nextEmitAt)
      ) {
        emittedRef.current = nextCount;
        if (interval > 0 && nextEmitAt !== null) {
          // Carry frame overshoot forward, skipping missed slots instead of replaying them.
          const elapsedIntervals = Math.max(
            1,
            Math.floor((now - nextEmitAt + FRAME_TIME_TOLERANCE_MS) / interval) + 1,
          );
          nextEmitAtRef.current = nextEmitAt + elapsedIntervals * interval;
        } else {
          nextEmitAtRef.current = interval > 0 ? now + interval : null;
        }
        setRevealed(nextCount >= target.length ? target : target.slice(0, nextCount));
      }

      if (progressKeyRef.current) {
        syncStreamRevealProgress(
          progressKeyRef.current,
          target.length,
          {
            shown: shownRef.current,
            velocity: velocityRef.current,
            arrivalRate: arrivalRateRef.current,
          },
          lastChunkTimeRef.current,
          wallNow,
        );
      }

      if (target.length > shownRef.current || nextCount !== emittedRef.current) {
        const scheduledEmitAt = nextEmitAtRef.current;
        const remainingMs =
          interval > 0 && scheduledEmitAt !== null
            ? scheduledEmitAt - now
            : Number.NEGATIVE_INFINITY;
        // On the first frame of a short cadence (<= 60 ms), wait one frame to
        // measure the display refresh interval so skippedFrameMs stays exact.
        const needsDisplayStep =
          previous === null && displayStepMs === 0 && interval > 0 && remainingMs <= 60;
        if (remainingMs > TIMER_SLEEP_THRESHOLD_MS && !needsDisplayStep) {
          if (displayStepMs > 0 && remainingMs <= 60) {
            skippedFrameMsRef.current = displayStepMs;
          }
          timerRef.current = setTimeout(
            () => {
              timerRef.current = null;
              if (!isVisibleRef.current) return;
              pendingFrameQueuedAtRef.current = nowMs();
              frameRef.current = requestAnimationFrame((nextNow) => tickRef.current(nextNow));
            },
            Math.max(0, Math.floor(remainingMs - WAKE_LEAD_MS)),
          );
        } else {
          frameRef.current = requestAnimationFrame((nextNow) => tickRef.current(nextNow));
        }
      } else {
        // Caught up and emitted — stop immediately instead of spinning empty rAF frames.
        lastFrameRef.current = null;
        idleSinceRef.current = wallNow;
      }
    };
  }, []);

  useEffect(() => {
    const cancelPendingTick = () => {
      if (frameRef.current !== null) {
        cancelAnimationFrame(frameRef.current);
        frameRef.current = null;
      }
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };

    const now = nowMs();
    const previousTarget = targetRef.current;
    const isAppendOnly = text.startsWith(previousTarget);

    if (!animate || !isAppendOnly || !isVisible) {
      skippedFrameMsRef.current = 0;
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    }

    if (!animate || !isAppendOnly) {
      cancelPendingTick();
      shownRef.current = text.length;
      emittedRef.current = text.length;
      velocityRef.current = 0;
      arrivalRateRef.current = INITIAL_STREAM_REVEAL_RATE;
      lastChunkTimeRef.current = 0;
      idleSinceRef.current = null;
      lastFrameRef.current = null;
      pendingFrameQueuedAtRef.current = null;
      nextEmitAtRef.current = null;
      hiddenAtRef.current = null;
      lastClockRef.current = now;
      targetRef.current = text;
      setRevealed(text);
      if (progressKeyRef.current && text.length > 0 && suppressInitialReveal) {
        syncStreamRevealProgress(
          progressKeyRef.current,
          text.length,
          {
            shown: text.length,
            velocity: 0,
            arrivalRate: INITIAL_STREAM_REVEAL_RATE,
          },
          0,
          now,
        );
      }
      return;
    }

    const wasHidden = hiddenAtRef.current !== null;

    const noteChunkArrival = () => {
      const deltaChars = text.length - previousTarget.length;
      const lastChunkTime = lastChunkTimeRef.current;
      if (lastChunkTime > 0) {
        arrivalRateRef.current = streamArrivalRate(
          arrivalRateRef.current,
          deltaChars,
          (now - lastChunkTime) / 1_000,
        );
      }
      lastChunkTimeRef.current = now;
    };

    if (!isVisible) {
      cancelPendingTick();
      lastFrameRef.current = null;
      pendingFrameQueuedAtRef.current = null;
      const justHid = hiddenAtRef.current === null;
      if (justHid) {
        hiddenAtRef.current = now;
      }
      const advanced = advanceStreamReveal(
        {
          shown: shownRef.current,
          velocity: velocityRef.current,
          arrivalRate: arrivalRateRef.current,
        },
        previousTarget.length,
        Math.max(0, (now - lastClockRef.current) / 1_000),
      );
      shownRef.current = advanced.shown;
      velocityRef.current = advanced.velocity;
      if (text.length > previousTarget.length) noteChunkArrival();
      targetRef.current = text;
      lastClockRef.current = now;
      if (justHid && progressKeyRef.current) {
        syncStreamRevealProgress(
          progressKeyRef.current,
          text.length,
          {
            shown: shownRef.current,
            velocity: velocityRef.current,
            arrivalRate: arrivalRateRef.current,
          },
          lastChunkTimeRef.current,
          now,
        );
      }
      return;
    }

    if (wasHidden) {
      hiddenAtRef.current = null;
      if (text.length > previousTarget.length) noteChunkArrival();
      targetRef.current = text;

      const shared = progressKeyRef.current
        ? readStreamRevealProgress(progressKeyRef.current, text.length, now)
        : null;
      if (shared && shared.targetLength === text.length) {
        shownRef.current = Math.max(shownRef.current, shared.shown);
        velocityRef.current = shownRef.current >= text.length ? 0 : shared.velocity;
        arrivalRateRef.current = shared.arrivalRate;
        lastChunkTimeRef.current = shared.lastChunkTime;
      } else {
        const elapsed = Math.max(0, (now - lastClockRef.current) / 1_000);
        const advanced = advanceStreamReveal(
          {
            shown: shownRef.current,
            velocity: velocityRef.current,
            arrivalRate: arrivalRateRef.current,
          },
          text.length,
          elapsed,
        );
        shownRef.current = advanced.shown;
        velocityRef.current = advanced.velocity;
      }

      lastClockRef.current = now;
      lastFrameRef.current = null;
      nextEmitAtRef.current = null;
      idleSinceRef.current = null;

      const nextCount = Math.floor(shownRef.current);
      if (nextCount !== emittedRef.current) {
        emittedRef.current = nextCount;
        setRevealed(nextCount >= text.length ? text : text.slice(0, nextCount));
      }
      if (
        text.length > shownRef.current &&
        frameRef.current === null &&
        timerRef.current === null
      ) {
        pendingFrameQueuedAtRef.current = now;
        frameRef.current = requestAnimationFrame((frameNow) => tickRef.current(frameNow));
      }
      return;
    }

    if (text.length > previousTarget.length) {
      // Settle skipped frames against the old backlog and arrival rate. A
      // chunk may arrive after the timer fires but before the next paint.
      const stepMs = skippedFrameMsRef.current;
      const lastFrame = lastFrameRef.current;
      if (stepMs && lastFrame !== null && now - lastFrame <= 50) {
        const steps = Math.min(
          24,
          Math.floor((now - lastFrame - FRAME_TIME_TOLERANCE_MS) / stepMs),
        );
        for (let step = 0; step < steps; step++) {
          const next = advanceStreamReveal(
            {
              shown: shownRef.current,
              velocity: velocityRef.current,
              arrivalRate: arrivalRateRef.current,
            },
            previousTarget.length,
            stepMs / 1_000,
          );
          shownRef.current = next.shown;
          velocityRef.current = next.velocity;
          lastFrameRef.current = lastFrame + (step + 1) * stepMs;
        }
      }
      if (
        timerRef.current === null &&
        now - lastClockRef.current > STALLED_FRAME_THRESHOLD_MS &&
        shownRef.current < previousTarget.length
      ) {
        const advanced = advanceStreamReveal(
          {
            shown: shownRef.current,
            velocity: velocityRef.current,
            arrivalRate: arrivalRateRef.current,
          },
          previousTarget.length,
          Math.max(0, (now - lastClockRef.current) / 1_000),
        );
        shownRef.current = advanced.shown;
        velocityRef.current = advanced.velocity;
        lastClockRef.current = now;
      }
      noteChunkArrival();
    }

    targetRef.current = text;

    if (text.length > shownRef.current && frameRef.current === null && timerRef.current === null) {
      if (idleSinceRef.current !== null && now - idleSinceRef.current >= IDLE_GRACE_MS) {
        velocityRef.current = 0;
      }
      idleSinceRef.current = null;
      lastClockRef.current = now;
      pendingFrameQueuedAtRef.current = now;
      frameRef.current = requestAnimationFrame((frameNow) => tickRef.current(frameNow));
    }
  }, [animate, text, isVisible, suppressInitialReveal]);

  useEffect(
    () => () => {
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      skippedFrameMsRef.current = 0;
      frameRef.current = null;
      timerRef.current = null;
      lastFrameRef.current = null;
      pendingFrameQueuedAtRef.current = null;
      const now = nowMs();
      hiddenAtRef.current = now;
      lastClockRef.current = now;
      if (progressKeyRef.current) {
        syncStreamRevealProgress(
          progressKeyRef.current,
          targetRef.current.length,
          {
            shown: shownRef.current,
            velocity: velocityRef.current,
            arrivalRate: arrivalRateRef.current,
          },
          lastChunkTimeRef.current,
          now,
        );
      }
    },
    [],
  );

  return animate ? revealed : text;
}
