import { useEffect, useId, useRef, useState } from "react";
import { Tooltip, useMediaQuery } from "@heroui/react";
import {
  Activity,
  Bot,
  Check,
  ChevronRight,
  CircleAlert,
  CircleSlash,
  Radio,
  Square,
  Terminal,
  Workflow,
  Wrench,
  X,
  type LucideIcon,
} from "lucide-react";
import { msg } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { BackgroundTask, BackgroundTaskOutput } from "@/shared/contracts";
import type { ThreadDocksPlacement } from "@/shared/settings";
import { friendlyError } from "@/shared/messages";
import { readBridge } from "@/renderer/bridge";
import { useCompactLayout } from "@/renderer/adaptiveLayout";
import { Button } from "@/renderer/components/common";
import { PixelLoader } from "@/renderer/components/common/PixelLoader";
import {
  backgroundTaskActionKey,
  clearBackgroundTaskStopRequested,
  markBackgroundTaskStopRequested,
  type FinishedBackgroundTaskStatus,
} from "@/renderer/state/threadBackgroundTasksDockStore";
import { formatElapsed } from "@/renderer/utils/formatTime";
import { CommandOutputViewport } from "./ChatPane/parts/items/CommandOutputViewport";
import {
  useCachedFinishedBackgroundTaskOutput,
  useThreadBackgroundTaskOutput,
} from "./useThreadBackgroundTaskOutput";
import { ThreadDockIconButton } from "./ThreadDockUI";

type TaskCategory = NonNullable<BackgroundTask["category"]> | "other";

const CATEGORY_ICONS: Record<TaskCategory, LucideIcon> = {
  command: Terminal,
  monitor: Radio,
  tool: Wrench,
  agent: Bot,
  workflow: Workflow,
  other: Activity,
};

const CATEGORY_LABELS = {
  command: msg`Command`,
  monitor: msg`Monitor`,
  tool: msg`Tool`,
  agent: msg`Agent`,
  workflow: msg`Workflow`,
  other: msg`Other`,
} as const;

function taskCategory(task: BackgroundTask): TaskCategory {
  return task.category ?? (task.kind === "command" ? "command" : "other");
}

export interface FinishedTaskRowInfo {
  id?: string | undefined;
  finishedAt: number;
  status: FinishedBackgroundTaskStatus;
  cachedOutput?: BackgroundTaskOutput | undefined;
}

/** Matches subagent rows: stacked metadata in the panel, one line above the composer. */
export function ThreadBackgroundTaskRow({
  threadId,
  task,
  placement = "composer",
  finished,
  onRemove,
}: {
  threadId: string;
  task: BackgroundTask;
  placement?: ThreadDocksPlacement;
  finished?: FinishedTaskRowInfo;
  onRemove?: () => void;
}) {
  const { t } = useLingui();
  const detailsId = useId();
  const metadataId = useId();
  const titleId = useId();
  const [expanded, setExpanded] = useState(false);
  const stopActionKey = task.stopAction ? backgroundTaskActionKey(task.stopAction) : "";
  const stopIdentity = JSON.stringify([threadId, task.taskId, stopActionKey]);
  const [stopState, setStopState] = useState<{
    identity: string;
    stopping: boolean;
    error?: string;
  }>({ identity: stopIdentity, stopping: false });
  const stopping = stopState.identity === stopIdentity ? stopState.stopping : false;
  const error = stopState.identity === stopIdentity ? stopState.error : undefined;
  const category = taskCategory(task);
  const CategoryIcon = CATEGORY_ICONS[category];
  const categoryLabel = t(CATEGORY_LABELS[category]);
  const command = task.command?.trim();
  const description = task.description.trim();
  const label = description || command || t`Background task`;
  const compact = useCompactLayout();
  const coarse = useMediaQuery("(hover: none), (pointer: coarse)");
  const noHover = compact || coarse;
  const commandIsLabel = command !== undefined && (description === "" || description === command);
  const inPanel = placement === "right";
  // The panel titles an unnamed command by its category and moves the command to the muted line.
  const commandInMetadata = inPanel && commandIsLabel;
  const showDetailsCommand = command !== undefined && (!commandIsLabel || noHover || inPanel);
  const showDetailsDescription = noHover && !commandIsLabel && description.length > 0;
  const progress = task.progress?.trim();
  const genuineProgress =
    progress && progress !== label && progress !== command ? progress : undefined;
  const clampTwoLines = !inPanel && expanded;
  const disclosureHeight = inPanel || expanded ? "h-auto" : "h-5";
  const showSummaryProgress = inPanel && genuineProgress !== undefined;
  const showDetailsProgress = !inPanel && genuineProgress !== undefined;
  const labelRef = useRef<HTMLSpanElement>(null);
  const tooltipHoveredRef = useRef(false);
  const [prevLabel, setPrevLabel] = useState(label);
  const [labelTooltipOpen, setLabelTooltipOpen] = useState(false);
  if (prevLabel !== label) {
    setPrevLabel(label);
    setLabelTooltipOpen(false);
  }

  useEffect(() => {
    if (!labelTooltipOpen) {
      tooltipHoveredRef.current = false;
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      tooltipHoveredRef.current = false;
      setLabelTooltipOpen(false);
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      tooltipHoveredRef.current = false;
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [labelTooltipOpen]);

  function handleLabelTooltipOpenChange(open: boolean) {
    if (!open) {
      if (tooltipHoveredRef.current) return;
      setLabelTooltipOpen(false);
      return;
    }
    const element = labelRef.current;
    const overflows =
      element !== null &&
      (element.scrollHeight > element.clientHeight + 1 ||
        element.scrollWidth > element.clientWidth + 1);
    setLabelTooltipOpen(overflows);
  }
  const output = useThreadBackgroundTaskOutput(threadId, task, expanded && !finished);
  const liveCachedFinishedOutput = useCachedFinishedBackgroundTaskOutput(threadId, finished?.id);
  const resolvedFinishedOutput = finished?.cachedOutput ?? liveCachedFinishedOutput;
  const outputBusy =
    !finished &&
    (output.state.status === "loading" ||
      (output.state.status === "ready" && output.state.refreshing));

  async function stop() {
    if (!task.stopAction || stopping || finished) return;
    const identity = stopIdentity;
    setStopState({ identity, stopping: true });
    markBackgroundTaskStopRequested(threadId, task);
    try {
      await readBridge().invokeThreadSessionAction({
        threadId,
        actionId: task.stopAction.id,
        payload: task.stopAction.payload,
      });
      setStopState({ identity, stopping: false });
    } catch (failure) {
      clearBackgroundTaskStopRequested(threadId, task);
      setStopState({
        identity,
        stopping: false,
        error: friendlyError(failure),
      });
      setExpanded(true);
    }
  }

  const leadingIcon = finished ? (
    finished.status === "stopped" ? (
      <CircleSlash
        role="img"
        aria-label={t`stopped`}
        className="size-3.5 shrink-0 text-[color:var(--dock-settled-glyph-soft)]"
      />
    ) : (
      <Check
        role="img"
        aria-label={t`completed`}
        className="size-3.5 shrink-0 text-[color:var(--dock-settled-glyph)]"
      />
    )
  ) : (
    <span
      className="inline-flex size-3.5 shrink-0 items-center justify-center text-foreground-muted"
      aria-hidden
    >
      <CategoryIcon className="size-3.5" />
    </span>
  );
  const metadataColorClass = finished ? "text-[color:var(--dock-settled-meta)]" : "text-muted";
  const metadata = (
    <span
      id={metadataId}
      className={`flex text-[0.6875rem] ${metadataColorClass} ${
        inPanel ? "min-w-0 items-baseline gap-1 leading-tight" : "shrink-0 items-center gap-1"
      }`}
    >
      {commandInMetadata ? (
        <span ref={labelRef} aria-hidden className="min-w-0 truncate font-mono text-[0.95em]">
          {label}
        </span>
      ) : (
        <span {...(inPanel ? { className: "shrink-0" } : {})}>{categoryLabel}</span>
      )}
      {task.startedAt !== undefined ? (
        <>
          <span aria-hidden>·</span>
          {finished ? (
            <FrozenTaskElapsed
              startedAt={task.startedAt}
              finishedAt={finished.finishedAt}
              {...(inPanel ? { className: "" } : {})}
            />
          ) : (
            <TaskElapsed startedAt={task.startedAt} {...(inPanel ? { className: "" } : {})} />
          )}
        </>
      ) : null}
      {finished?.status === "stopped" ? (
        <>
          <span aria-hidden>·</span>
          <span className="shrink-0">{t`Stopped`}</span>
        </>
      ) : finished ? (
        <span className="sr-only"> {t`completed`}</span>
      ) : null}
      {showSummaryProgress ? (
        <>
          <span aria-hidden>·</span>
          {/* Reserve room for progress so a long command truncates first. */}
          <span className={commandInMetadata ? "max-w-[45%] shrink-0 truncate" : "truncate"}>
            {genuineProgress}
          </span>
        </>
      ) : null}
    </span>
  );

  return (
    <li data-row-key={task.taskId} className="group min-w-0">
      <div
        data-summary="true"
        className={`flex items-center gap-2 rounded px-2 py-1 leading-5 ${
          !inPanel && expanded ? "sticky top-0 z-10 bg-[var(--content-background)]" : ""
        }`}
      >
        {leadingIcon}
        <Tooltip delay={300} isOpen={labelTooltipOpen} onOpenChange={handleLabelTooltipOpenChange}>
          <Button
            variant="ghost"
            size="sm"
            className={`${disclosureHeight} min-w-0 flex-1 justify-start gap-1 rounded-sm p-0 text-xs text-foreground hover:bg-transparent`}
            aria-label={label}
            aria-describedby={commandInMetadata ? `${titleId} ${metadataId}` : metadataId}
            aria-expanded={expanded}
            aria-controls={detailsId}
            onPress={() => setExpanded(!expanded)}
          >
            <span className="flex min-w-0 flex-1 flex-col justify-center text-left">
              <span
                id={titleId}
                ref={commandInMetadata ? null : labelRef}
                className={`w-full ${
                  clampTwoLines
                    ? "line-clamp-2 whitespace-pre-wrap break-words leading-tight"
                    : `truncate ${inPanel ? "leading-tight" : "leading-5"}`
                } ${commandIsLabel && !inPanel ? "font-mono text-[0.95em]" : ""} ${
                  finished ? "text-[color:var(--dock-settled-title)]" : ""
                }`}
              >
                {commandInMetadata ? categoryLabel : label}
              </span>
              {inPanel ? metadata : null}
            </span>
            <ChevronRight
              aria-hidden
              className={`size-3 shrink-0 text-muted transition-transform ${expanded ? "rotate-90" : ""}`}
            />
          </Button>
          <Tooltip.Content
            placement="top"
            offset={4}
            className="flex max-w-[min(28rem,90vw)] flex-col overflow-hidden p-0 text-xs"
          >
            <div
              className="max-h-[min(18rem,45vh)] min-h-0 flex-1 overflow-y-auto overscroll-contain p-2.5"
              onPointerEnter={() => {
                tooltipHoveredRef.current = true;
              }}
              onPointerLeave={() => {
                tooltipHoveredRef.current = false;
                setLabelTooltipOpen(false);
              }}
            >
              <span
                className={`block whitespace-pre-wrap break-words ${
                  commandIsLabel ? "font-mono text-[0.95em] leading-snug" : "leading-relaxed"
                }`}
              >
                {label}
              </span>
            </div>
          </Tooltip.Content>
        </Tooltip>
        {!inPanel ? metadata : null}
        {!finished && task.stopAction ? (
          <ThreadDockIconButton
            label={stopping ? t`Stopping ${label}…` : t`Stop ${label}`}
            tooltip={stopping ? t`Stopping task…` : t`Stop task`}
            isPending={stopping}
            danger
            compact
            onPress={() => {
              void stop();
            }}
          >
            {stopping ? (
              <PixelLoader size="xxs" />
            ) : (
              <Square aria-hidden className="size-3 fill-current" />
            )}
          </ThreadDockIconButton>
        ) : null}
        {finished && onRemove ? (
          <span className="opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100 [@media(pointer:coarse)]:opacity-100">
            <ThreadDockIconButton
              label={t`Remove ${label} from panel`}
              tooltip={t`Remove from panel`}
              danger
              compact
              onPress={onRemove}
            >
              <X className="size-3" />
            </ThreadDockIconButton>
          </span>
        ) : null}
      </div>
      {expanded ? (
        <div id={detailsId} className="space-y-2 px-8 py-1 text-xs text-muted">
          {showDetailsDescription ? (
            <p className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words text-foreground">
              {description}
            </p>
          ) : null}
          {showDetailsCommand ? (
            <section className="space-y-1" aria-label={t`Command`}>
              <p className="text-[0.6875rem] font-medium text-muted">{t`Command`}</p>
              <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-[0.95em] leading-snug text-foreground">
                {command}
              </pre>
            </section>
          ) : null}
          {showDetailsProgress ? (
            <>
              <p className="whitespace-pre-wrap break-words">{genuineProgress}</p>
              {!finished && task.lastProgressAt !== undefined ? (
                <TaskElapsed startedAt={task.lastProgressAt} progress />
              ) : null}
            </>
          ) : null}
          <section
            className="space-y-1"
            aria-label={t`Task output`}
            aria-busy={outputBusy ? true : undefined}
          >
            {resolvedFinishedOutput ? (
              <TaskOutputBody {...resolvedFinishedOutput} emptyLabel={t`No output`} />
            ) : !finished && task.outputAction ? (
              <TaskOutput {...output} />
            ) : (
              <p>{t`Output isn’t available for this task.`}</p>
            )}
          </section>
          {error ? (
            <p role="alert" className="flex items-start gap-1 text-danger">
              <CircleAlert aria-hidden className="mt-0.5 size-3 shrink-0" />
              {error}
            </p>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

function TaskOutputBody({
  output,
  totalBytes,
  truncated,
  emptyLabel,
}: BackgroundTaskOutput & { emptyLabel: string }) {
  const { i18n, t } = useLingui();
  return (
    <>
      {truncated ? (
        <p>{t`Only the end of the output is shown (${i18n.number(totalBytes)} bytes).`}</p>
      ) : null}
      {output.length === 0 ? (
        <p>{emptyLabel}</p>
      ) : (
        <CommandOutputViewport text={output} language="plain" />
      )}
    </>
  );
}

function TaskOutput({
  state,
  retry,
}: {
  state: ReturnType<typeof useThreadBackgroundTaskOutput>["state"];
  retry: () => void;
}) {
  const { t } = useLingui();
  if (state.status === "idle") return null;
  if (state.status === "loading") {
    return (
      <p role="status" className="flex items-center gap-1">
        <PixelLoader size="xxs" />
        {t`Loading output…`}
      </p>
    );
  }
  if (state.status === "error") {
    return (
      <div role="alert" className="flex flex-wrap items-center gap-2 text-danger">
        <span>{state.message}</span>
        <Button
          variant="ghost"
          size="sm"
          className="h-6 min-w-0 px-1 text-xs text-foreground"
          onPress={retry}
        >
          {t`Retry`}
        </Button>
      </div>
    );
  }
  return (
    <TaskOutputBody
      output={state.output}
      totalBytes={state.totalBytes}
      truncated={state.truncated}
      emptyLabel={t`No output yet`}
    />
  );
}

function FrozenTaskElapsed({
  startedAt,
  finishedAt,
  className = "text-[0.85em]",
}: {
  startedAt: number;
  finishedAt: number;
  className?: string;
}) {
  const { t } = useLingui();
  const elapsed = formatElapsed(Math.max(0, Math.floor((finishedAt - startedAt) / 1000)));
  return (
    <span
      title={t`Ran for ${elapsed}`}
      className={`shrink-0 [font-variant-numeric:tabular-nums] ${className}`}
    >
      {elapsed}
    </span>
  );
}

function TaskElapsed({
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
