import { useEffect, useRef, type RefObject } from "react";

/** Relative bar heights, so equal input still reads as a voice shape. */
const BAR_WEIGHTS = [0.55, 1, 0.75, 0.45];
const MIN_SCALE = 0.22;
/** Speech RMS rarely passes ~0.15; scale it so normal speech fills the bars. */
const LEVEL_GAIN = 7;

/**
 * Live microphone level shown as a few vertical bars. Reads the latest RMS
 * from {@link levelRef} each animation frame and writes transforms straight
 * to the DOM, so the meter never re-renders React.
 */
export function VoiceLevelBars({
  levelRef,
  className,
}: {
  levelRef: RefObject<number>;
  className?: string;
}) {
  const barsRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const bars = barsRef.current ? [...barsRef.current.children] : [];
    if (bars.length === 0) return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      // Keep a still waveform glyph instead of a live meter.
      bars.forEach((bar, index) => {
        const scale = MIN_SCALE + (1 - MIN_SCALE) * 0.6 * BAR_WEIGHTS[index]!;
        (bar as HTMLElement).style.transform = `scaleY(${scale.toFixed(3)})`;
      });
      return;
    }
    let smoothed = 0;
    let frame = 0;
    const tick = (now: number) => {
      const target = Math.min(1, Math.sqrt(levelRef.current * LEVEL_GAIN));
      // Rise quickly with the voice, fall back gently between words.
      smoothed = target > smoothed ? smoothed + (target - smoothed) * 0.6 : smoothed * 0.86;
      bars.forEach((bar, index) => {
        const wobble = 0.85 + 0.15 * Math.sin(now / 90 + index * 1.7);
        const scale = MIN_SCALE + (1 - MIN_SCALE) * smoothed * BAR_WEIGHTS[index]! * wobble;
        (bar as HTMLElement).style.transform = `scaleY(${scale.toFixed(3)})`;
      });
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [levelRef]);

  return (
    <span
      ref={barsRef}
      aria-hidden="true"
      className={`poracode-voice-level ${className ?? ""}`}
      data-voice-level=""
    >
      {BAR_WEIGHTS.map((_, index) => (
        <span key={index} className="poracode-voice-level__bar" />
      ))}
    </span>
  );
}
