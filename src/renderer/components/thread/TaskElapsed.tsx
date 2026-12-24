import { useEffect, useRef } from "react";
import { useLingui } from "@lingui/react/macro";
import { formatElapsed } from "@/renderer/utils/formatTime";

/** Live task timer; ticks by writing text directly so it never re-renders its row. */
export function TaskElapsed({
  startedAt,
  progress = false,
  className = "text-[0.85em]",
}: {
  startedAt: number;
  progress?: boolean;
  className?: string;
}) {
  const { t } = useLingui();
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const update = () => {
      if (!ref.current) return;
      const elapsed = formatElapsed(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
      ref.current.textContent = progress ? t`Last progress ${elapsed} ago` : elapsed;
      ref.current.title = progress ? "" : t`Running for ${elapsed}`;
    };
    update();
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [startedAt, progress, t]);
  return (
    <span
      ref={ref}
      className={`shrink-0 text-muted [font-variant-numeric:tabular-nums] ${className}`}
    />
  );
}
