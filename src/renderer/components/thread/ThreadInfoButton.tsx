import { useEffect, useRef, useState, type ComponentProps } from "react";
import { Tooltip } from "@heroui/react";
import { Info, Layers } from "lucide-react";
import { useLingui } from "@lingui/react/macro";
import { toggleThreadInfoPanel } from "@/renderer/actions/panelActions";
import { selectFocusedThreadId, useFocusedThreadId } from "@/renderer/hooks/uiSelectors";
import { useAppStore } from "@/renderer/state/appStore";
import { PrStateIcon } from "@/renderer/components/common/PrStateIcon";
import { RelativeTime } from "@/renderer/components/common/RelativeTime";
import { resolveModelLabel } from "@/renderer/components/providers/modelDisplay";
import { usePanelStore } from "@/renderer/state/panelStore";
import { openExternalWithFeedback } from "@/renderer/utils/openExternal";
import {
  describePrStatus,
  getPrStatusTone,
  PR_STATUS_LABEL,
  PR_TONE_TEXT_CLASS,
} from "@/renderer/utils/prStatus";
import { ThreadActionIconButton } from "./ThreadActionIconButton";
import {
  ThreadToolPreviewCard,
  ThreadToolPreviewItems,
  type ThreadToolPreviewRow,
} from "./ThreadToolPreviewCard";
import {
  useThreadPullRequests,
  useThreadWorkspaceInfo,
  type ThreadWorkspacePullRequestItem,
} from "./ThreadDetailsDocks";
import { useCloseRailCard } from "./ThreadToolRailButton";
import { useThreadContextSummary, useThreadDocksPanelAvailable } from "./useThreadDocksSummary";
import { openPullRequestReview } from "@/renderer/utils/openPullRequestReview";

type TooltipPlacement = ComponentProps<typeof Tooltip.Content>["placement"];

const MAX_PREVIEW_PRS = 3;

/**
 * The thread/workspace facts shown by the Thread info previews. The Thread
 * info dock renders the workspace rows from the same hook, and the model and
 * context come from the same generic helpers the composer and the Context
 * window dock use, so the preview never mounts the panel or asks the host for
 * anything new. `interactive` (the side rail's hover card) adds copy buttons
 * and clickable PR rows; a tooltip cannot hold controls.
 */
export function ThreadInfoPreview(props: { threadId: string; interactive?: boolean }) {
  const { threadId, interactive = false } = props;
  const { t } = useLingui();
  const closeCard = useCloseRailCard();
  const { projectId, worktreePath, rows } = useThreadWorkspaceInfo(threadId);
  const { pullRequests } = useThreadPullRequests(threadId);
  const { thread, agentStatus, summary: context } = useThreadContextSummary(threadId);
  const model = resolveModelLabel(agentStatus, thread?.config?.model);
  const contextValue =
    context?.percent !== undefined
      ? `${context.percent}% · ${context.usedLabel} / ${context.maxLabel}`
      : context?.usedTokens !== undefined
        ? context.usedLabel
        : undefined;
  const previewRows: ThreadToolPreviewRow[] = rows.map((row) => ({
    key: row.label,
    label: row.label,
    value: row.value,
    mono: row.mono,
    ...(interactive && row.copyable ? { copyValue: row.value } : {}),
  }));
  if (model) {
    previewRows.push({ key: "model", label: t`Model`, value: model, truncateValue: true });
  }
  if (contextValue) {
    previewRows.push({ key: "context", label: t`Context`, value: contextValue });
  }
  if (pullRequests.length === 1) {
    const item = pullRequests[0]!;
    const isQueued = item.isInMergeQueue && item.state === "open";
    const mergeStatus = {
      reviewDecision: item.reviewDecision,
      mergeable: item.mergeable,
      mergeStateStatus: item.mergeStateStatus,
    };
    const tone = getPrStatusTone(item.state, item.checksStatus, mergeStatus, isQueued);
    const phrase = describePrStatus(item.state, item.checksStatus, mergeStatus, isQueued);
    const queuePos = item.mergeQueue?.position;
    const statusText = `${t(PR_STATUS_LABEL[phrase])}${
      isQueued && queuePos && queuePos > 0 ? ` #${queuePos}` : ""
    }`;
    previewRows.push({
      key: "pr",
      label: t`Pull request`,
      value: (
        <span className="inline-flex items-center justify-end gap-1.5">
          <span>
            #{item.number} <span className={PR_TONE_TEXT_CLASS[tone]}>{statusText}</span>
          </span>
          {item.stack ? (
            <span
              className="inline-flex shrink-0 items-center gap-0.5 rounded-2xl border border-[var(--hairline-soft)] bg-foreground/[0.04] px-1.5 py-0.5 font-mono text-[10px] leading-none text-muted"
              title={t`Stack ${item.stack.position}/${item.stack.size}`}
            >
              <Layers className="size-2.5 shrink-0" aria-hidden="true" />
              {item.stack.position}/{item.stack.size}
            </span>
          ) : null}
        </span>
      ),
      ...(interactive && item.url ? { copyValue: item.url } : {}),
    });
  } else if (pullRequests.length > 1) {
    previewRows.push({
      key: "prs",
      label: t`Pull requests`,
      value: String(pullRequests.length),
    });
  }
  if (thread?.updatedAt) {
    previewRows.push({
      key: "updated",
      label: t`Updated`,
      value: <RelativeTime iso={thread.updatedAt} />,
    });
  }

  function openPullRequest(item: ThreadWorkspacePullRequestItem) {
    if (projectId && item.projectId === projectId && item.number > 0) {
      openPullRequestReview({ projectId, worktreePath, prNumber: item.number });
      closeCard();
      return;
    }
    if (item.url) {
      openExternalWithFeedback(item.url);
      closeCard();
    }
  }

  const shownPrs = pullRequests.length > 1 ? pullRequests.slice(0, MAX_PREVIEW_PRS) : [];
  const hidden = pullRequests.length - shownPrs.length;

  return (
    <ThreadToolPreviewCard icon={Info} title={t`Thread info`} rows={previewRows}>
      {shownPrs.length > 0 ? (
        <ThreadToolPreviewItems
          items={[
            ...shownPrs.map((item) => {
              const isQueued = item.isInMergeQueue && item.state === "open";
              const isNonOpenOrDraft =
                item.state === "merged" ||
                item.state === "closed" ||
                item.state === "draft" ||
                item.isDraft;
              const mergeStatus = {
                reviewDecision: item.reviewDecision,
                mergeable: item.mergeable,
                mergeStateStatus: item.mergeStateStatus,
              };
              const tone = getPrStatusTone(item.state, item.checksStatus, mergeStatus, isQueued);
              const phrase = describePrStatus(item.state, item.checksStatus, mergeStatus, isQueued);
              const queuePos = item.mergeQueue?.position;
              const canOpen =
                interactive &&
                ((Boolean(projectId) && item.projectId === projectId && item.number > 0) ||
                  Boolean(item.url));
              const titleText = item.title || t`Pull request #${item.number}`;
              return {
                key: `${item.projectId}:${item.repository}#${item.number}`,
                ariaLabel: `${titleText} #${item.number}`,
                label: (
                  <span className="flex w-full min-w-0 items-center gap-1.5">
                    <PrStateIcon
                      state={item.state}
                      isDraft={item.isDraft}
                      isInMergeQueue={isQueued}
                      tone={tone}
                      size={12}
                    />
                    <span className="min-w-0 flex-1 truncate">{titleText}</span>
                  </span>
                ),
                detail: (
                  <span className="inline-flex items-center gap-1 text-[10px] tabular-nums">
                    <span className="font-mono">#{item.number}</span>
                    {isQueued ? (
                      <span className="text-warning">
                        {queuePos && queuePos > 0 ? `${t`Queued`} #${queuePos}` : t`Queued`}
                      </span>
                    ) : isNonOpenOrDraft ? (
                      <span className={PR_TONE_TEXT_CLASS[tone]}>{t(PR_STATUS_LABEL[phrase])}</span>
                    ) : null}
                    {item.stack ? (
                      <span className="inline-flex shrink-0 items-center gap-0.5 rounded-2xl border border-[var(--hairline-soft)] bg-foreground/[0.04] px-1 py-px font-mono text-[10px] leading-none text-muted tabular-nums">
                        <Layers className="size-2.5 shrink-0" aria-hidden="true" />
                        {item.stack.position}/{item.stack.size}
                      </span>
                    ) : null}
                  </span>
                ),
                ...(canOpen ? { onPress: () => openPullRequest(item) } : {}),
              };
            }),
            ...(hidden > 0
              ? [
                  {
                    key: "more-prs",
                    label: <span className="text-muted">{t`+${hidden} more`}</span>,
                  },
                ]
              : []),
          ]}
        />
      ) : null}
    </ThreadToolPreviewCard>
  );
}

/** Shared tooltip body for every Thread info control (header, menu, rail). */
export function ThreadInfoTooltipContent(props: {
  threadId: string;
  placement?: TooltipPlacement;
  id?: string | undefined;
}) {
  return (
    <Tooltip.Content
      {...(props.id ? { id: props.id } : {})}
      placement={props.placement ?? "bottom end"}
      className="px-3 py-2 text-xs"
    >
      <ThreadInfoPreview threadId={props.threadId} />
    </Tooltip.Content>
  );
}

/**
 * Standalone Thread info control for surfaces without a thread tools menu or
 * side rail (detached windows). Main panes always render `ThreadToolRail`
 * (including during worktree provisioning), and the tools menu and wide side
 * rail render their own Thread info entries.
 * Hover/focus shows the metadata preview; a press opens the existing Docks
 * panel for this pane's thread (or pins the preview in detached windows).
 */
export function ThreadInfoButton(props: {
  threadId: string;
  surface?: "main" | "window";
  placement?: TooltipPlacement;
}) {
  const { t } = useLingui();
  const { threadId, surface = "main", placement = "bottom end" } = props;
  const detached = surface === "window";
  const [pinnedOpen, setPinnedOpen] = useState(false);
  const [tooltipOpen, setTooltipOpen] = useState(false);
  const triggerRef = useRef<HTMLSpanElement>(null);
  const label = t`Thread info`;
  // Derive the panel state rather than taking it from the caller: the
  // provisioning header renders this button without a tool rail to compute it.
  const docksPanelAvailable = useThreadDocksPanelAvailable();
  const focusedThreadId = useFocusedThreadId();
  const rightPanelTab = usePanelStore((s) => s.rightPanelTab);
  const active = docksPanelAvailable && rightPanelTab === "docks" && focusedThreadId === threadId;
  const pressed = detached ? pinnedOpen : active;
  // The pane shell focuses a pane from its focus-capture listener during the
  // press, before the click reaches this button. Capture the state that was
  // true when the pointer went down so switching panes keeps the panel open
  // instead of reading the freshly focused pane as an active toggle.
  const initialPressRef = useRef<{ wasFocused: boolean; wasActive: boolean } | null>(null);
  const capturePressState = () => {
    initialPressRef.current = {
      wasFocused: selectFocusedThreadId(useAppStore.getState()) === threadId,
      wasActive: active,
    };
  };

  useEffect(() => {
    if (!pinnedOpen) return;
    const closePinned = () => {
      setPinnedOpen(false);
      setTooltipOpen(false);
    };
    const handlePointerDown = (event: PointerEvent) => {
      const trigger = triggerRef.current;
      if (trigger && event.target instanceof Node && trigger.contains(event.target)) return;
      closePinned();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") closePinned();
    };
    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [pinnedOpen]);

  const activate = () => {
    const initialPress = initialPressRef.current;
    initialPressRef.current = null;
    if (detached) {
      if (pinnedOpen) {
        setPinnedOpen(false);
        setTooltipOpen(false);
      } else {
        setPinnedOpen(true);
        setTooltipOpen(true);
      }
      return;
    }
    toggleThreadInfoPanel(threadId, {
      wasActive: initialPress?.wasActive ?? active,
      ...(initialPress ? { wasFocused: initialPress.wasFocused } : {}),
    });
  };

  const button = (
    <ThreadActionIconButton
      data-poracode-thread-info={threadId}
      aria-label={label}
      aria-pressed={pressed}
      className={pressed ? "text-foreground" : "text-muted/60 hover:text-foreground"}
      onPress={activate}
    >
      <Info className="size-3.5" />
    </ThreadActionIconButton>
  );

  const trigger = (
    <Tooltip.Trigger
      className="inline-flex"
      role="none"
      tabIndex={-1}
      onMouseEnter={() => {
        if (detached) setTooltipOpen(true);
      }}
      onMouseLeave={() => {
        if (detached && !pinnedOpen) setTooltipOpen(false);
      }}
      onFocus={() => {
        setTooltipOpen(true);
      }}
      onBlur={() => {
        if (!pinnedOpen) setTooltipOpen(false);
      }}
    >
      <span
        ref={triggerRef}
        className="inline-flex"
        onPointerDownCapture={capturePressState}
        onPointerCancel={() => {
          initialPressRef.current = null;
        }}
        onPointerLeave={() => {
          initialPressRef.current = null;
        }}
      >
        {button}
      </span>
    </Tooltip.Trigger>
  );
  const content = <ThreadInfoTooltipContent threadId={threadId} placement={placement} />;

  return (
    <Tooltip
      delay={150}
      isOpen={tooltipOpen || pinnedOpen}
      onOpenChange={(open) => {
        if (pinnedOpen) return;
        setTooltipOpen(open);
      }}
    >
      {trigger}
      {content}
    </Tooltip>
  );
}
