import { useEffect, useRef, useState, type ComponentProps } from "react";
import { Tooltip } from "@heroui/react";
import { Info } from "lucide-react";
import { useLingui } from "@lingui/react/macro";
import { toggleThreadInfoPanel } from "@/renderer/actions/panelActions";
import { selectFocusedThreadId, useFocusedThreadId } from "@/renderer/hooks/uiSelectors";
import { useAppStore } from "@/renderer/state/appStore";
import { RelativeTime } from "@/renderer/components/common/RelativeTime";
import { resolveModelLabel } from "@/renderer/components/providers/modelDisplay";
import { usePanelStore } from "@/renderer/state/panelStore";
import { ThreadActionIconButton } from "./ThreadActionIconButton";
import { ThreadToolPreviewCard, type ThreadToolPreviewRow } from "./ThreadToolPreviewCard";
import { useThreadWorkspaceInfo } from "./ThreadDetailsDocks";
import { useThreadContextSummary, useThreadDocksPanelAvailable } from "./useThreadDocksSummary";

type TooltipPlacement = ComponentProps<typeof Tooltip.Content>["placement"];

/**
 * The thread/workspace facts shown by the Thread info previews. The Thread
 * info dock renders the workspace rows from the same hook, and the model and
 * context come from the same generic helpers the composer and the Context
 * window dock use, so the preview never mounts the panel or asks the host for
 * anything new. `interactive` (the side rail's hover card) adds copy buttons;
 * a tooltip cannot hold controls.
 */
export function ThreadInfoPreview(props: { threadId: string; interactive?: boolean }) {
  const { threadId, interactive = false } = props;
  const { t } = useLingui();
  const { rows } = useThreadWorkspaceInfo(threadId);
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
  if (thread?.updatedAt) {
    previewRows.push({
      key: "updated",
      label: t`Updated`,
      value: <RelativeTime iso={thread.updatedAt} />,
    });
  }
  return <ThreadToolPreviewCard icon={Info} title={t`Thread info`} rows={previewRows} />;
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
