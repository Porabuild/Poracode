import { Disclosure } from "@heroui/react";
import { Fragment, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useLingui } from "@lingui/react/macro";
import { PixelLoader } from "@/renderer/components/common/PixelLoader";
import { chatRowClass, chatRowHoverClass, chatRowIndicatorClass } from "./chatRow";
import { GroupSummarySection } from "./GroupSummarySection";
import type { GroupSection } from "./toolCallCategorization";

const WIDE_STRIP_CLASS =
  "flex w-max shrink-0 items-center gap-2 whitespace-nowrap text-[color:var(--muted)]";
const WIDE_STRIP_WRAPPER_CLASS =
  "flex min-w-0 items-center gap-2 overflow-hidden whitespace-nowrap text-[color:var(--muted)]";
// Keeps the single live wide strip laid out at its natural width while it is
// out of flow: the zero-size, clipped parent stops it from widening the row.
const HIDDEN_WIDE_STRIP_WRAPPER_CLASS =
  "pointer-events-none absolute left-0 top-0 size-0 select-none overflow-hidden opacity-0";

// Compact pairs keep the wide summary's 12px icons and plain locale digits,
// with a 3px icon-to-digit gap. The flex gap holds the decorative middle dot:
// exactly 5px either side of its 0.25em advance in Geist.
const COMPACT_STRIP_CLASS =
  "flex min-w-0 flex-wrap items-center gap-x-[calc(10px_+_0.25em)] gap-y-0.5 overflow-hidden text-[color:var(--muted)]";
const COMPACT_PAIR_CLASS = "flex shrink-0 items-center gap-[3px]";
// The dot is painted outside the pair, inside the preceding flex gap. When a
// pair wraps to a new line the gap is gone, so the whole dot falls outside the
// strip's inline-start clip instead of leading the line with a separator.
const COMPACT_PAIR_SEPARATOR_CLASS =
  "relative before:absolute before:end-full before:top-1/2 before:me-[5px] before:w-[0.25em] before:-translate-y-1/2 before:text-center before:leading-none before:opacity-45 before:content-['·']";

/**
 * Collapsed header for a mixed tool-call group.
 *
 * There is exactly one live "wide" strip: every category noun, separator, diff
 * label, and rolling number. The strip is intrinsically sized (`w-max`), so its
 * border-box width is always the natural width of the full summary, whether it
 * is visible in the row or clipped inside the zero-size wrapper used by the
 * compact treatment. A ResizeObserver compares that width plus the trigger's
 * real horizontal chrome (padding, gap, disclosure indicator) against the
 * row's width; when it no longer fits, the visible row drops to icons and
 * locale-formatted plain-text counts while the wide strip stays mounted (and
 * accessible) as the only measurement source.
 */
export function ToolCallGroupSummary({
  sections,
  showRunning,
  sameFileTitle,
}: {
  sections: readonly GroupSection[];
  showRunning: boolean;
  /** Same-file multi-edit groups keep their dedicated count/path/diff title. */
  sameFileTitle: ReactNode;
}) {
  const { i18n } = useLingui();
  const rowRef = useRef<HTMLDivElement>(null);
  const stripRef = useRef<HTMLSpanElement>(null);
  const [compact, setCompact] = useState(false);
  const measureDisabled = sameFileTitle !== undefined;

  useLayoutEffect(() => {
    if (measureDisabled) return;
    const row = rowRef.current;
    const trigger = row?.querySelector<HTMLElement>("[data-slot='disclosure-trigger']");
    const strip = stripRef.current;
    if (!row || !trigger || !strip) return;

    const update = () => {
      const available = row.getBoundingClientRect().width;
      const needed = strip.getBoundingClientRect().width;
      // Before layout (or without a real browser box) the measurement is
      // meaningless; keep the current treatment rather than thrash.
      if (available <= 0 || needed <= 0) return;
      const triggerStyle = getComputedStyle(trigger);
      const indicator = trigger.querySelector<SVGSVGElement>(
        "[data-tool-call-group-summary-indicator]",
      );
      // The strip has to share the trigger with its padding, the flex gap, and
      // the chevron; those are measured, not assumed.
      const chrome =
        (parseFloat(triggerStyle.paddingLeft) || 0) +
        (parseFloat(triggerStyle.paddingRight) || 0) +
        (parseFloat(triggerStyle.columnGap) || 0) +
        (indicator?.getBoundingClientRect().width ?? 0);
      const next = needed + chrome > available + 0.5;
      setCompact((current) => (current === next ? current : next));
    };

    // The strip and the row are the only boxes that matter, so their observed
    // sizes drive every re-evaluation; the state change itself never feeds
    // back into either width.
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(update);
    observer?.observe(row);
    observer?.observe(strip);
    update();

    // Fonts can swap in after first paint without changing either observed box
    // width by the time the observer fires, so re-evaluate once they settle.
    const fonts = typeof document !== "undefined" ? document.fonts : undefined;
    fonts?.addEventListener("loadingdone", update);
    return () => {
      observer?.disconnect();
      fonts?.removeEventListener("loadingdone", update);
    };
  }, [measureDisabled]);

  return (
    <div ref={rowRef} data-tool-call-group-summary-row="" className="relative w-full min-w-0">
      <Disclosure.Trigger className={`group ${chatRowClass} gap-2 ${chatRowHoverClass}`}>
        {sameFileTitle !== undefined ? (
          <div className="flex min-w-0 items-center gap-2 overflow-hidden whitespace-nowrap text-[color:var(--muted)]">
            {sameFileTitle}
          </div>
        ) : (
          <>
            {compact ? (
              // Visual-only fallback: compact counts are plain locale-formatted
              // text (NumberFlow's shadow digits can collapse to zero width for
              // scripts such as ar-EG), with a decorative middle dot between
              // pairs. The full labels stay in the wide strip, which remains
              // the trigger's accessible name.
              <span
                aria-hidden="true"
                data-tool-call-group-summary-compact=""
                className={COMPACT_STRIP_CLASS}
              >
                {sections.map((section, index) => (
                  <span
                    key={section.category}
                    data-tool-call-group-summary-compact-pair=""
                    {...(index > 0 ? { "data-tool-call-group-summary-compact-separator": "" } : {})}
                    className={`${COMPACT_PAIR_CLASS} ${
                      index > 0 ? COMPACT_PAIR_SEPARATOR_CLASS : ""
                    }`}
                  >
                    <section.Icon className="size-3 shrink-0 text-[color:var(--muted)]" />
                    <span className="font-mono tabular-nums [word-spacing:-0.25em] !text-[color:var(--muted)]">
                      {i18n.number(section.count)}
                    </span>
                    {showRunning && section.hasRunning === true ? (
                      <span aria-hidden="true" className="inline-flex shrink-0 items-center">
                        <PixelLoader size="xxs" className="text-[color:var(--muted)]" />
                      </span>
                    ) : null}
                  </span>
                ))}
              </span>
            ) : null}
            <div
              data-tool-call-group-summary-wide=""
              className={compact ? HIDDEN_WIDE_STRIP_WRAPPER_CLASS : WIDE_STRIP_WRAPPER_CLASS}
            >
              <span
                ref={stripRef}
                data-tool-call-group-summary-strip=""
                className={WIDE_STRIP_CLASS}
              >
                {sections.map((section, index) => (
                  <Fragment key={section.category}>
                    {index > 0 ? (
                      <span aria-hidden="true" className="select-none opacity-40">
                        ·
                      </span>
                    ) : null}
                    <GroupSummarySection section={section} showRunning={showRunning} />
                    {index < sections.length - 1 ? <span className="sr-only">, </span> : null}
                  </Fragment>
                ))}
              </span>
            </div>
          </>
        )}
        <Disclosure.Indicator
          data-tool-call-group-summary-indicator=""
          className={chatRowIndicatorClass}
        />
      </Disclosure.Trigger>
    </div>
  );
}
