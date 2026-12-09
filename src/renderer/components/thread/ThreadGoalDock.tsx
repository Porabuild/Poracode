import { useEffect, useId, useRef, useState } from "react";
import { Tooltip } from "@heroui/react";
import { msg } from "@lingui/core/macro";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { ChevronDown, ChevronUp } from "lucide-react";
import type { ThreadGoalDockState } from "./threadGoalState";
import type { ThreadDocksPlacement } from "@/shared/settings";
import type { TranslateFn } from "@/renderer/i18n/i18n";
import { formatElapsed } from "@/renderer/utils/formatTime";
import { ThreadDocksPlacementToggle } from "./ThreadDocksPlacementToggle";
import {
  ThreadDockBody,
  ThreadDockCollapseButton,
  ThreadDockHeader,
  ThreadDockSection,
} from "./ThreadDockUI";
import { ThreadGoalControls } from "./ThreadGoalControls";
import { ThreadGoalStatusIcon } from "./ThreadGoalStatusIcon";
import { formatTokenCount } from "./formatTokenCount";
import { useGoalElapsedSeconds } from "./threadGoalTiming";

interface ThreadGoalDockProps {
  threadId: string;
  state: ThreadGoalDockState;
  placement: ThreadDocksPlacement;
  showPlacementToggle?: boolean;
  /** Local hide-until-changed fallback when the provider offers no `clear` action. */
  onDismiss?: () => void;
}

export function ThreadGoalDock({
  threadId,
  state,
  placement,
  showPlacementToggle = false,
  onDismiss,
}: ThreadGoalDockProps) {
  const { t, i18n } = useLingui();
  const [collapsed, setCollapsed] = useState(false);
  const elapsedSeconds = useGoalElapsedSeconds(state);
  const meta = goalMeta(state, t);
  const elapsedLabel = elapsedSeconds > 0 ? formatElapsed(elapsedSeconds) : null;
  const evaluationChecks = state.iterations !== undefined && state.iterations > 0;
  const hasMeta = meta.length > 0;
  const placementToggle = showPlacementToggle ? (
    <ThreadDocksPlacementToggle placement="composer" />
  ) : null;
  const controls = (
    <ThreadGoalControls threadId={threadId} state={state} {...(onDismiss ? { onDismiss } : {})} />
  );
  if (placement === "right") {
    const label = t`Goal`;
    return (
      <ThreadDockSection ariaLabel={t`Thread goal dock`} placement="right" collapsed={collapsed}>
        <ThreadDockHeader
          icon={<ThreadGoalStatusIcon status={state.status} />}
          title={label}
          countLabel={
            elapsedLabel ? <span className="tabular-nums">{elapsedLabel}</span> : undefined
          }
          collapse={{ collapsed, onToggle: () => setCollapsed(!collapsed) }}
          actions={
            <>
              {placementToggle}
              {controls}
              <ThreadDockCollapseButton
                collapsed={collapsed}
                label={collapsed ? t`Expand ${label}` : t`Collapse ${label}`}
                onPress={() => setCollapsed(!collapsed)}
              />
            </>
          }
        >
          {collapsed ? (
            <span
              className="ml-auto min-w-0 truncate text-right text-[11px] text-muted"
              title={state.objective}
            >
              {state.objective}
            </span>
          ) : null}
        </ThreadDockHeader>
        {!collapsed ? (
          <ThreadDockBody className="space-y-2">
            <GoalObjectiveText
              objective={state.objective}
              lastReason={state.lastReason}
              multiline
            />
            {hasMeta || evaluationChecks ? (
              <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-muted [font-variant-numeric:tabular-nums]">
                {hasMeta ? <span>{meta.join(" · ")}</span> : null}
                {hasMeta && evaluationChecks ? <span aria-hidden="true">·</span> : null}
                {evaluationChecks ? (
                  <span>
                    <Plural value={state.iterations ?? 0} one="# check" other="# checks" />
                  </span>
                ) : null}
              </div>
            ) : null}
            {state.lastReason ? (
              <GoalEvaluation
                key={`${i18n.locale}:${state.lastReason}`}
                reason={state.lastReason}
              />
            ) : null}
          </ThreadDockBody>
        ) : null}
      </ThreadDockSection>
    );
  }
  return (
    <ThreadDockSection ariaLabel={t`Thread goal dock`} placement={placement} className="px-2 py-1">
      <div className="flex min-w-0 items-center gap-x-2 leading-5">
        <ThreadGoalStatusIcon status={state.status} />
        <span className="shrink-0 font-semibold text-foreground">
          <Trans>Goal</Trans>
        </span>
        {hasMeta || evaluationChecks || elapsedLabel ? (
          <span className="flex min-w-0 shrink items-center gap-1 text-[0.85em] text-[color:var(--muted)] [font-variant-numeric:tabular-nums]">
            {hasMeta ? <span className="truncate">{meta.join(" · ")}</span> : null}
            {hasMeta && evaluationChecks ? <span aria-hidden="true">·</span> : null}
            {evaluationChecks ? (
              <span className="shrink-0">
                <Plural value={state.iterations ?? 0} one="# check" other="# checks" />
              </span>
            ) : null}
            {(hasMeta || evaluationChecks) && elapsedLabel ? (
              <span aria-hidden="true">·</span>
            ) : null}
            {elapsedLabel ? (
              <span className="inline-block shrink-0 text-center" style={{ minWidth: "7ch" }}>
                {elapsedLabel}
              </span>
            ) : null}
          </span>
        ) : null}
        <span className="h-3 w-px shrink-0 bg-[color:var(--border)]" />
        <GoalObjectiveText objective={state.objective} lastReason={state.lastReason} />
        {placementToggle}
        {controls}
      </div>
    </ThreadDockSection>
  );
}

function GoalEvaluation({ reason }: { reason: string }) {
  const textId = useId();
  const textRef = useRef<HTMLParagraphElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflowing, setOverflowing] = useState(false);

  useEffect(() => {
    const element = textRef.current;
    if (!element) return;

    const measure = () => {
      // Measure against the collapsed height even while the text is expanded.
      const clamped = element.classList.contains("line-clamp-4");
      if (!clamped) element.classList.add("line-clamp-4");
      const hasOverflow = element.scrollHeight > element.clientHeight + 1;
      if (!clamped) element.classList.remove("line-clamp-4");
      setOverflowing(hasOverflow);
      if (!hasOverflow) setExpanded(false);
    };
    measure();

    const observer =
      typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    observer?.observe(element);
    // A font swap can change the hidden text without resizing the clamped box.
    const fonts = typeof document !== "undefined" ? document.fonts : undefined;
    fonts?.addEventListener("loadingdone", measure);
    return () => {
      observer?.disconnect();
      fonts?.removeEventListener("loadingdone", measure);
    };
  }, []);

  const Icon = expanded ? ChevronUp : ChevronDown;
  return (
    <div className="border-t border-[var(--hairline-soft)] pt-1.5 text-[11px] leading-4 text-muted">
      <div
        className={
          expanded
            ? "max-h-[min(12rem,32vh)] overflow-y-auto pr-1 outline-none focus-visible:focus-ring [scrollbar-gutter:stable]"
            : undefined
        }
        {...(expanded ? { tabIndex: 0 } : {})}
      >
        <p
          id={textId}
          ref={textRef}
          className={expanded ? "break-words" : "line-clamp-4 break-words"}
        >
          <Trans>Last evaluation:</Trans> {reason}
        </p>
      </div>
      {overflowing ? (
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={textId}
          className="inline-flex cursor-pointer items-center gap-0.5 font-medium text-muted hover:text-foreground focus-visible:focus-ring"
          onClick={() => setExpanded((current) => !current)}
        >
          {expanded ? <Trans>Show less</Trans> : <Trans>Show more</Trans>}
          <Icon aria-hidden="true" className="size-3.5" />
        </button>
      ) : null}
    </div>
  );
}

function GoalObjectiveText({
  objective,
  lastReason,
  multiline = false,
}: {
  objective: string;
  lastReason?: string | undefined;
  multiline?: boolean;
}) {
  const textRef = useRef<HTMLSpanElement>(null);
  const [isOverflowing, setIsOverflowing] = useState(false);

  useEffect(() => {
    const element = textRef.current;
    if (!element) return;

    const measure = () => {
      // `objective` re-runs the measurement for the new text. Empty text can
      // never overflow, so it clears the tooltip here and skips the observer
      // work below; the effect still re-runs (and observes) once text arrives.
      setIsOverflowing(
        objective.length > 0 &&
          (multiline
            ? element.scrollHeight > element.clientHeight + 1
            : element.scrollWidth > element.clientWidth),
      );
    };
    measure();

    if (objective.length === 0 || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [multiline, objective]);

  const text = (
    <span
      ref={textRef}
      className={
        multiline
          ? "line-clamp-4 break-words text-xs leading-relaxed text-foreground"
          : "block truncate text-foreground"
      }
    >
      {objective}
    </span>
  );

  if (!isOverflowing && (!lastReason || multiline)) {
    return <div className="min-w-0 flex-1">{text}</div>;
  }
  return (
    <div className="min-w-0 flex-1">
      <Tooltip delay={0}>
        <Tooltip.Trigger className="block w-full min-w-0 overflow-hidden text-left">
          {text}
        </Tooltip.Trigger>
        <Tooltip.Content className="max-w-[32rem] whitespace-normal break-words">
          <span className="block">{objective}</span>
          {!multiline && lastReason ? (
            <span className="mt-1 block text-muted">
              <Trans>Last evaluation:</Trans> {lastReason}
            </span>
          ) : null}
        </Tooltip.Content>
      </Tooltip>
    </div>
  );
}

function goalMeta(state: ThreadGoalDockState, t: TranslateFn): string[] {
  const details: string[] = [];
  if (state.status !== "active") details.push(goalStatusLabel(state.status, t));
  if (state.tokenBudget != null) {
    const used = formatTokenCount(state.tokensUsed ?? 0);
    const budget = formatTokenCount(state.tokenBudget);
    details.push(t(msg`${used}/${budget} tokens`));
  } else if (state.tokensUsed !== undefined && state.tokensUsed > 0) {
    const used = formatTokenCount(state.tokensUsed);
    details.push(t(msg`${used} tokens`));
  }
  return details;
}

function goalStatusLabel(status: ThreadGoalDockState["status"], t: TranslateFn): string {
  switch (status) {
    case "active":
      return t(msg`Active`);
    case "paused":
      return t(msg`Paused`);
    case "budget_limited":
      return t(msg`Budget limit reached`);
    case "complete":
      return t(msg`Complete`);
    case "failed":
      return t(msg`Failed`);
    case "cancelled":
      return t(msg`Cancelled`);
  }
}
