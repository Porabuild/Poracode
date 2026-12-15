import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { ReactNode } from "react";
import { AnimatedNumber } from "@/renderer/components/common/AnimatedNumber";
import { useShimmer } from "@/renderer/thinkingAnimator";
import { formatDiffSummaryLabel } from "./FileChange";
import type { GroupSection } from "./toolCallCategorization";

/** Collapsed category summaries keep signaling work that outlives its turn. */
export function GroupSummarySection({
  section,
  showRunning,
}: {
  section: GroupSection;
  showRunning: boolean;
}) {
  const { i18n, t } = useLingui();
  const isRunning = showRunning && section.hasRunning === true;
  const diffLabel = formatDiffSummaryLabel(section.diffSummary, { animated: true });
  const labelText =
    section.category === "mcp"
      ? t`${plural(section.count, { one: "MCP", other: "MCPs" })}`
      : section.category === "plan"
        ? t`${plural(section.count, { one: "plan", other: "plans" })}`
        : section.label;
  return (
    <span className="flex shrink-0 items-center gap-1">
      <section.Icon className="size-3 shrink-0 text-[color:var(--muted)]" />
      <code className="font-mono tabular-nums [word-spacing:-0.25em] !text-[color:var(--muted)]">
        <AnimatedNumber value={section.count} />{" "}
        {/* A text mask around NumberFlow's shadow DOM can paint the label off
            its baseline. Keep the roll outside the mask, and remount only the
            label when its rendered text changes so Chromium cannot retain old glyphs. */}
        <SummaryLabel key={`${i18n.locale}:${labelText}`} label={labelText} isRunning={isRunning}>
          {labelText}
        </SummaryLabel>
      </code>
      {diffLabel ? <span className="shrink-0 tabular-nums font-medium">{diffLabel}</span> : null}
    </span>
  );
}

function SummaryLabel({
  label,
  isRunning,
  children,
}: {
  label: string;
  isRunning: boolean;
  children: ReactNode;
}) {
  const shimmerRef = useShimmer<HTMLSpanElement>(isRunning);
  return (
    <span
      ref={shimmerRef}
      {...(isRunning
        ? { className: "poracode-thinking-text", "data-poracode-shimmer-text": label }
        : {})}
    >
      {children}
    </span>
  );
}
