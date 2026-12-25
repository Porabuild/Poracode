import { useEffect, useRef } from "react";
import { Tooltip } from "@heroui/react";
import { Check, Hourglass, ListChecks, X } from "lucide-react";
import { useLingui } from "@lingui/react/macro";
import type { ThreadDocksPlacement } from "@/shared/settings";
import { ThreadDocksPlacementToggle } from "./ThreadDocksPlacementToggle";
import { AnimatedFraction } from "@/renderer/components/common/AnimatedNumber";
import { PixelLoader } from "@/renderer/components/common/PixelLoader";
import type { ThreadTodoDockState, ThreadTodoStepStatus } from "./threadTodoState";
import {
  ThreadDockCollapseButton,
  ThreadDockHeader,
  ThreadDockIconButton,
  ThreadDockList,
  ThreadDockProgressRing,
  ThreadDockRow,
  ThreadDockSection,
} from "./ThreadDockUI";

interface ThreadTodoDockProps {
  state: ThreadTodoDockState;
  placement: ThreadDocksPlacement;
  collapsed: boolean;
  showPlacementToggle?: boolean;
  onCollapsedChange: (collapsed: boolean) => void;
  onRetire: () => void;
}

export function ThreadTodoDock(props: ThreadTodoDockProps) {
  const {
    state,
    placement,
    collapsed,
    showPlacementToggle = false,
    onCollapsedChange,
    onRetire,
  } = props;
  const { t } = useLingui();
  const activeRowRef = useRef<HTMLLIElement>(null);
  // Identity of the row the ref below attaches to (mirrors the row keys in
  // the list). Scrolling looks the row up by this key, so every identity
  // change re-arms the scroll for the new row.
  const activeRowKey = `${state.sourceItemId}:${state.activeIndex}`;

  useEffect(() => {
    // Only composer placement has an inner scrollable step list; right
    // placement expands inline and must not scroll the outer Thread info panel.
    if (collapsed || placement !== "composer" || state.steps.length === 0) return;
    const list = activeRowRef.current?.parentElement;
    const row = list?.querySelector<HTMLElement>(`[data-row-key="${CSS.escape(activeRowKey)}"]`);
    if (typeof row?.scrollIntoView === "function") {
      row.scrollIntoView({ block: "nearest" });
    }
  }, [collapsed, activeRowKey, state.steps.length, placement]);

  const inProgressStepIndices = state.steps
    .map((s, i) => (s.status === "in_progress" ? i : -1))
    .filter((i) => i !== -1);

  const displayedStepIndices = collapsed
    ? inProgressStepIndices.length > 0
      ? inProgressStepIndices
      : [state.activeIndex]
    : state.steps.map((_, i) => i);

  if (displayedStepIndices.length === 0) return null;

  const completedCount = state.steps.reduce(
    (count, step) => (step.status === "completed" ? count + 1 : count),
    0,
  );
  const progressPercent =
    state.steps.length > 0 ? Math.round((completedCount / state.steps.length) * 100) : 0;
  const countLabel = <AnimatedFraction value={completedCount} total={state.steps.length} />;
  const closeButton = (
    <ThreadDockIconButton label={t`Close plan`} danger onPress={onRetire}>
      <X className="size-3.5" />
    </ThreadDockIconButton>
  );
  const collapseButton = (
    <ThreadDockCollapseButton
      collapsed={collapsed}
      label={collapsed ? t`Expand todo dock` : t`Collapse todo dock`}
      onPress={() => onCollapsedChange(!collapsed)}
    />
  );

  return (
    <ThreadDockSection ariaLabel={t`Thread todo dock`} placement={placement} collapsed={collapsed}>
      <ThreadDockHeader
        icon={ListChecks}
        title={t`Plan`}
        {...(placement === "right"
          ? { collapse: { collapsed, onToggle: () => onCollapsedChange(!collapsed) } }
          : { countLabel })}
        actions={
          placement === "right" ? (
            <>
              {closeButton}
              {collapseButton}
            </>
          ) : (
            <>
              {showPlacementToggle ? <ThreadDocksPlacementToggle placement="composer" /> : null}
              {collapseButton}
              {closeButton}
            </>
          )
        }
      >
        {placement === "right" ? (
          <span className="ml-auto inline-flex shrink-0 items-center gap-1.5 text-[11px] tabular-nums text-muted">
            <ThreadDockProgressRing
              percent={progressPercent}
              size={15}
              radius={5.5}
              progressStroke={progressPercent >= 100 ? "var(--success)" : "var(--foreground)"}
            />
            {countLabel}
          </span>
        ) : null}
      </ThreadDockHeader>

      <ThreadDockList
        placement={placement}
        collapsed={collapsed}
        gap={placement === "right" ? "0.5" : "none"}
      >
        {displayedStepIndices.map((index) => {
          const step = state.steps[index];
          if (!step) return null;
          const isActive = index === state.activeIndex;
          const isDone = step.status === "completed";
          return (
            <ThreadDockRow
              key={`${state.sourceItemId}:${index}`}
              ref={isActive ? activeRowRef : undefined}
              rowKey={`${state.sourceItemId}:${index}`}
              isActive={isActive}
              isDone={isDone}
              {...(placement === "composer" ? { title: step.text } : {})}
            >
              {placement === "right" ? (
                <Tooltip delay={300}>
                  <Tooltip.Trigger className="h-5 w-full min-w-0">
                    <span className="flex h-5 w-full min-w-0 items-center gap-2">
                      <span className="flex h-5 shrink-0 items-center">
                        <StatusIcon status={step.status} />
                      </span>
                      <span
                        className={`min-w-0 flex-1 truncate leading-5 ${isDone ? "text-foreground-muted" : "text-foreground"}`}
                      >
                        {step.text}
                      </span>
                    </span>
                  </Tooltip.Trigger>
                  <Tooltip.Content className="max-w-[min(28rem,90vw)] whitespace-normal break-words text-xs">
                    {step.text}
                  </Tooltip.Content>
                </Tooltip>
              ) : (
                <>
                  <StatusIcon status={step.status} />
                  <span
                    className={`min-w-0 flex-1 truncate leading-5 ${isDone ? "text-foreground-muted" : "text-foreground"}`}
                  >
                    {step.text}
                  </span>
                </>
              )}
            </ThreadDockRow>
          );
        })}
      </ThreadDockList>
    </ThreadDockSection>
  );
}

function StatusIcon({ status }: { status: ThreadTodoStepStatus }) {
  const { t } = useLingui();
  switch (status) {
    case "completed":
      return (
        <Check aria-label={t`completed`} className="size-3.5 shrink-0 text-foreground-muted" />
      );
    case "in_progress":
      return (
        <span className="inline-flex size-3.5 shrink-0 items-center justify-center">
          <PixelLoader size="xxs" className="text-foreground" />
        </span>
      );
    default:
      return (
        <Hourglass aria-label={t`pending`} className="size-3.5 shrink-0 text-foreground-muted/50" />
      );
  }
}
