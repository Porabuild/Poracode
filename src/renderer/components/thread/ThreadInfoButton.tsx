import { useEffect, useRef, useState, type ComponentProps } from "react";
import { Tooltip } from "@heroui/react";
import { Info } from "lucide-react";
import { useLingui } from "@lingui/react/macro";
import { closeAllPanels } from "@/renderer/actions/panelActions";
import { selectFocusedThreadId, useFocusedThreadId } from "@/renderer/hooks/uiSelectors";
import { useAppStore } from "@/renderer/state/appStore";
import { usePanelStore } from "@/renderer/state/panelStore";
import { ThreadActionIconButton } from "./ThreadActionIconButton";
import { useThreadWorkspaceInfo } from "./ThreadDetailsDocks";
import { useThreadDocksPanelAvailable } from "./useThreadDocksSummary";

type TooltipPlacement = ComponentProps<typeof Tooltip.Content>["placement"];

/**
 * The thread/workspace facts shown by the header Info preview. The Thread info
 * dock renders the same rows from the same hook, so the preview never mounts
 * the panel or asks the host for anything new.
 */
export function ThreadInfoPreview({ threadId }: { threadId: string }) {
  const { t } = useLingui();
  const { rows } = useThreadWorkspaceInfo(threadId);
  return (
    <div className="w-64 max-w-[min(18rem,calc(100vw-2rem))] space-y-1.5 text-left">
      <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
        <Info className="size-3.5 shrink-0 text-muted" aria-hidden="true" />
        <span>{t`Thread info`}</span>
      </div>
      {rows.length > 0 ? (
        <dl className="space-y-1">
          {rows.map((row) => (
            <div key={row.label} className="flex min-w-0 items-baseline justify-between gap-3">
              <dt className="shrink-0 text-[11px] text-muted">{row.label}</dt>
              <dd
                className={`min-w-0 break-words text-right text-[11px] leading-4 text-foreground/90 ${
                  row.mono ? "font-mono" : ""
                }`}
              >
                {row.value}
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
    </div>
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
 * side rail: detached windows pin the preview instead of opening a panel, and
 * a provisioning thread header still offers the same preview and panel toggle.
 * The tools menu and wide side rail render their own Thread info entries.
 * Hover/focus shows the metadata preview; a press opens the existing Docks
 * panel for this pane's thread.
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
    const app = useAppStore.getState();
    const wasFocused = initialPress?.wasFocused ?? selectFocusedThreadId(app) === threadId;
    const wasActive = initialPress?.wasActive ?? active;
    if (!wasFocused && app.view.kind === "thread" && app.view.panes.includes(threadId)) {
      app.setFocusedPane(threadId);
    }
    if (wasFocused && wasActive) {
      closeAllPanels();
      return;
    }
    usePanelStore.setState({
      threadDocksPanelOpen: true,
      rightPanelTab: "docks",
      threadDocksFocus: null,
      threadDocksReturnThreadId: null,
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
