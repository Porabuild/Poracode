import {
  useCallback,
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { useLingui } from "@lingui/react/macro";
import { ArrowUp } from "lucide-react";
import type { AgentStatus, Thread } from "@/shared/contracts";
import { renameThread } from "@/renderer/actions/threadActions";
import { PopoverSurface } from "@/renderer/components/common/PopoverSurface";
import { usePostDragClickGuard } from "@/renderer/components/common/usePostDragClickGuard";
import { InlinePromptPieces } from "@/renderer/components/promptChips/PromptChips";
import {
  hasChipPiece,
  type PromptInlinePiece,
} from "@/renderer/components/promptChips/promptInlinePieces";
import {
  useThreadStickyPromptEntry,
  type ThreadStickyPrompt,
} from "@/renderer/state/threadStickyPromptStore";
import { InlineRenameInput } from "@/renderer/views/MainView/parts/Sidebar/parts/InlineRenameInput";
import { CopyTextButton } from "./ChatPane/parts/items/CopyTextButton";
import { ThreadHeaderActions, type ThreadHeaderActionsHandle } from "./ThreadHeaderActions";
import { ThreadHeaderStatusButton } from "./ThreadHeaderStatus";
import {
  findNextTabbableAfter,
  getTabbableElements,
  HOVER_CLOSE_DELAY_MS,
  isAppDragActive,
} from "./ThreadToolRailButton";
import {
  swapEnterClass,
  swapExitClass,
  useHeaderSwapTransition,
  type HeaderSnapshot,
  type SwapDirection,
} from "./useHeaderSwapTransition";

const HOVER_PREVIEW_DELAY_MS = 180;
const POPOVER_GAP_PX = 6;
const POPOVER_MAX_WIDTH_PX = 460;
const POPOVER_EDGE_MARGIN_PX = 12;
const DESKTOP_TITLE_TYPE_CLASS = "text-xs font-normal leading-tight @max-[360px]:text-[11px]";
const NOOP = () => {};

function PromptInlineLabel({
  preview,
  pieces,
}: {
  preview: string;
  pieces: readonly PromptInlinePiece[];
}) {
  return hasChipPiece(pieces) ? <InlinePromptPieces pieces={pieces} /> : preview;
}

function PromptHeaderContent({
  prompt,
  compact = false,
}: {
  prompt: ThreadStickyPrompt;
  compact?: boolean;
}) {
  const counterClassName = compact
    ? "font-mono text-[10.5px] font-medium leading-none tabular-nums"
    : "font-mono text-[11px] font-medium leading-none tabular-nums";
  return (
    <>
      <span className="min-w-0 truncate">
        <PromptInlineLabel preview={prompt.preview} pieces={prompt.pieces} />
      </span>
      <span className="inline-flex shrink-0 items-center gap-1 text-muted/75 transition-colors group-hover/header-prompt:text-foreground/80">
        <ArrowUp aria-hidden="true" className="size-3 shrink-0" />
        {prompt.promptNumber !== null && prompt.totalPrompts !== null ? (
          <span className={counterClassName}>
            {prompt.promptNumber}/{prompt.totalPrompts}
          </span>
        ) : null}
      </span>
    </>
  );
}

function HeaderSwapGhost({
  outgoing,
  direction,
  step,
  className,
  compact = false,
}: {
  outgoing: HeaderSnapshot | null;
  direction: SwapDirection | null;
  step: number;
  className: string;
  compact?: boolean;
}) {
  if (!outgoing) return null;
  return (
    <span
      key={step}
      aria-hidden="true"
      className={`pointer-events-none absolute inset-y-0 left-0 flex max-w-full items-center overflow-hidden ${className} ${swapExitClass(direction)}`}
    >
      {outgoing.kind === "title" ? (
        <span className={compact ? "block truncate" : "block truncate text-foreground"}>
          {outgoing.title}
        </span>
      ) : (
        <PromptHeaderContent prompt={outgoing.prompt} compact={compact} />
      )}
    </span>
  );
}

function HeaderPromptPopover({
  id,
  popoverRef,
  threadTitle,
  prompt,
  position,
  onPointerEnter,
  onPointerLeave,
  onBlur,
}: {
  id: string;
  popoverRef: RefObject<HTMLDivElement | null>;
  threadTitle: string;
  prompt: ThreadStickyPrompt;
  position: { left: number; top: number };
  onPointerEnter: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onPointerLeave: () => void;
  onBlur: (event: ReactFocusEvent<HTMLDivElement>) => void;
}) {
  const { t } = useLingui();
  const titleId = useId();
  if (typeof document === "undefined") return null;
  const rawCopyText = prompt.copyText !== undefined ? prompt.copyText : prompt.preview;
  const copyText = rawCopyText && rawCopyText.trim().length > 0 ? rawCopyText : null;
  const hasCounter = prompt.promptNumber !== null && prompt.totalPrompts !== null;

  return createPortal(
    /* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- hover keeps the popover open across the gap from its trigger; Escape and blur manage focus on the dialog */
    <PopoverSurface
      id={id}
      ref={popoverRef}
      role="dialog"
      aria-labelledby={titleId}
      data-poracode-header-prompt-popover=""
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onBlur={onBlur}
      className="poracode-header-popover-in fixed z-50 px-3.5 py-2.5 before:absolute before:inset-x-0 before:-top-1.5 before:h-1.5 before:content-['']"
      style={{
        left: `${position.left}px`,
        top: `${position.top}px`,
        width: `min(${POPOVER_MAX_WIDTH_PX}px, calc(100vw - ${POPOVER_EDGE_MARGIN_PX * 2}px))`,
      }}
    >
      <div className="flex items-center justify-between gap-3 text-[11px]">
        <span id={titleId} className="min-w-0 truncate text-muted">
          {threadTitle}
        </span>
        {hasCounter || copyText !== null ? (
          <div className="flex shrink-0 items-center gap-1.5">
            {hasCounter ? (
              <span className="font-mono text-[10.5px] text-muted tabular-nums">
                {prompt.promptNumber} / {prompt.totalPrompts}
              </span>
            ) : null}
            {copyText !== null ? (
              <CopyTextButton text={copyText} label={t`Copy prompt`} className="-my-1 -mr-1.5" />
            ) : null}
          </div>
        ) : null}
      </div>
      <div className="my-1.5 border-t border-[var(--hairline-soft)]" />
      <p className="line-clamp-3 break-words select-text text-xs leading-relaxed text-foreground">
        <PromptInlineLabel preview={prompt.preview} pieces={prompt.pieces} />
      </p>
    </PopoverSurface>,
    document.body,
  );
}

function HeaderPromptTrigger({
  threadTitle,
  activePrompt,
  headerVisible,
  outgoing,
  direction,
  step,
  paneDraggable = false,
  dragHandleRef,
  isDragging = false,
  onContextMenu,
}: {
  threadTitle: string;
  activePrompt: ThreadStickyPrompt;
  headerVisible: boolean;
  outgoing: HeaderSnapshot | null;
  direction: SwapDirection | null;
  step: number;
  paneDraggable?: boolean;
  dragHandleRef?: ((element: Element | null) => void) | undefined;
  isDragging?: boolean | undefined;
  onContextMenu?:
    | ((event: ReactMouseEvent<HTMLButtonElement>, onBeforeRestoreFocus: () => () => void) => void)
    | undefined;
}) {
  const { t } = useLingui();
  const popoverId = useId();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const hoverTimerRef = useRef<{ id: number; itemId: string } | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const pointerInsideTriggerRef = useRef(false);
  const pointerInsidePopoverRef = useRef(false);
  const returningFocusRef = useRef(false);
  const dragClickGuard = usePostDragClickGuard(isDragging);
  const assignButtonRef = useCallback(
    (node: HTMLButtonElement | null) => {
      buttonRef.current = node;
      if (paneDraggable) dragHandleRef?.(node);
    },
    [paneDraggable, dragHandleRef],
  );
  const [popover, setPopover] = useState<{
    left: number;
    top: number;
    itemId: string;
    trigger: "hover" | "focus";
  } | null>(null);

  const clearHoverTimer = () => {
    if (hoverTimerRef.current === null) return;
    window.clearTimeout(hoverTimerRef.current.id);
    hoverTimerRef.current = null;
  };

  const clearCloseTimer = () => {
    if (closeTimerRef.current === null) return;
    window.clearTimeout(closeTimerRef.current);
    closeTimerRef.current = null;
  };

  const isDragSuppressed = () => isDragging || isAppDragActive();

  const focusTriggerQuietly = () => {
    returningFocusRef.current = true;
    try {
      buttonRef.current?.focus({ preventScroll: true });
    } finally {
      returningFocusRef.current = false;
    }
  };

  const suppressTriggerFocusRestore = () => {
    returningFocusRef.current = true;
    return () => {
      returningFocusRef.current = false;
    };
  };

  const openPopover = (trigger: "hover" | "focus") => {
    const button = buttonRef.current;
    if (!headerVisible || !button || !button.isConnected) return;
    if (isDragSuppressed()) return;
    clearCloseTimer();
    const rect = button.getBoundingClientRect();
    const maxWidth = Math.min(POPOVER_MAX_WIDTH_PX, window.innerWidth - POPOVER_EDGE_MARGIN_PX * 2);
    const left = Math.max(
      POPOVER_EDGE_MARGIN_PX,
      Math.min(rect.left, window.innerWidth - maxWidth - POPOVER_EDGE_MARGIN_PX),
    );
    setPopover((current) =>
      current?.trigger === "focus" && trigger === "hover"
        ? current
        : { left, top: rect.bottom + POPOVER_GAP_PX, itemId: activePrompt.itemId, trigger },
    );
  };

  const closePopover = () => {
    clearHoverTimer();
    clearCloseTimer();
    pointerInsidePopoverRef.current = false;
    setPopover(null);
  };

  const scheduleCloseHoverPopover = () => {
    clearHoverTimer();
    clearCloseTimer();
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      if (pointerInsideTriggerRef.current || pointerInsidePopoverRef.current) return;
      setPopover((current) => (current?.trigger === "focus" ? current : null));
    }, HOVER_CLOSE_DELAY_MS);
  };

  const isHoverStale =
    popover !== null && popover.trigger === "hover" && popover.itemId !== activePrompt.itemId;
  const activePopover =
    headerVisible && !isDragging && popover !== null && !isHoverStale ? popover : null;
  if (popover !== null && (!headerVisible || isHoverStale || isDragging)) {
    setPopover(null);
  }

  const onEscapeClose = useEffectEvent(() => {
    const returnFocus =
      popoverRef.current !== null &&
      document.activeElement instanceof Node &&
      popoverRef.current.contains(document.activeElement);
    closePopover();
    if (returnFocus) {
      focusTriggerQuietly();
    }
  });

  const onPopoverTab = useEffectEvent((event: KeyboardEvent) => {
    const popoverEl = popoverRef.current;
    const active = document.activeElement;
    if (!popoverEl || !active || !popoverEl.contains(active)) return;
    const tabbable = getTabbableElements(popoverEl);
    if (event.shiftKey) {
      if (tabbable.length === 0 || active === tabbable[0]) {
        event.preventDefault();
        event.stopPropagation();
        closePopover();
        focusTriggerQuietly();
      }
      return;
    }
    if (tabbable.length === 0 || active === tabbable.at(-1)) {
      event.preventDefault();
      event.stopPropagation();
      const next = findNextTabbableAfter(buttonRef.current, popoverEl);
      closePopover();
      if (next) {
        next.focus();
      } else {
        focusTriggerQuietly();
      }
    }
  });

  const onOutsideClose = useEffectEvent(() => {
    closePopover();
  });

  useEffect(() => {
    const pending = hoverTimerRef.current;
    if (pending && (!headerVisible || isDragging || pending.itemId !== activePrompt.itemId)) {
      window.clearTimeout(pending.id);
      hoverTimerRef.current = null;
    }
    if (!headerVisible || isDragging) {
      pointerInsideTriggerRef.current = false;
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
    }
    return () => {
      if (hoverTimerRef.current !== null) {
        window.clearTimeout(hoverTimerRef.current.id);
        hoverTimerRef.current = null;
      }
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
    };
  }, [activePrompt.itemId, headerVisible, isDragging]);

  const isPopoverOpen = activePopover !== null;
  useEffect(() => {
    if (!isPopoverOpen) {
      pointerInsidePopoverRef.current = false;
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onEscapeClose();
        return;
      }
      if (event.key === "Tab" && !event.altKey && !event.ctrlKey && !event.metaKey) {
        onPopoverTab(event);
      }
    };
    const onOutsidePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (popoverRef.current?.contains(target) || buttonRef.current?.contains(target)) return;
      onOutsideClose();
    };
    window.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("pointerdown", onOutsidePointerDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("pointerdown", onOutsidePointerDown, true);
    };
  }, [isPopoverOpen]);

  const handlePointerEnter = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (!headerVisible || event.pointerType !== "mouse" || event.buttons !== 0) return;
    if (isDragSuppressed()) return;
    pointerInsideTriggerRef.current = true;
    clearCloseTimer();
    if (activePopover?.itemId === activePrompt.itemId) {
      clearHoverTimer();
      return;
    }
    clearHoverTimer();
    const targetItemId = activePrompt.itemId;
    hoverTimerRef.current = {
      itemId: targetItemId,
      id: window.setTimeout(() => {
        hoverTimerRef.current = null;
        openPopover("hover");
      }, HOVER_PREVIEW_DELAY_MS),
    };
  };

  const handleTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (!activePopover || event.key !== "ArrowDown") return;
    const first = popoverRef.current?.querySelector<HTMLElement>("button:not([disabled])");
    if (!first) return;
    event.preventDefault();
    first.focus();
  };

  const preview = activePrompt.preview;
  const enterClass = swapEnterClass(direction);

  return (
    <>
      <div className="relative -ml-1.5 flex h-6 min-w-0 max-w-full items-center overflow-hidden">
        <button
          key={paneDraggable ? "drag" : "static"}
          ref={assignButtonRef}
          type="button"
          data-poracode-header-prompt=""
          data-poracode-thread-drag-target={paneDraggable ? "" : undefined}
          aria-label={t`Scroll to prompt: ${preview}`}
          aria-haspopup="dialog"
          aria-expanded={isPopoverOpen}
          {...(activePopover ? { "aria-controls": popoverId } : {})}
          onPointerEnter={handlePointerEnter}
          onPointerLeave={() => {
            pointerInsideTriggerRef.current = false;
            scheduleCloseHoverPopover();
          }}
          onPointerDown={(event) => {
            if (event.button === 0) dragClickGuard.onPointerDown();
            closePopover();
          }}
          onFocus={(event) => {
            if (returningFocusRef.current) return;
            if (event.currentTarget.matches(":focus-visible")) openPopover("focus");
          }}
          onBlur={(event) => {
            const next = event.relatedTarget;
            if (next instanceof Node && popoverRef.current?.contains(next)) return;
            if (next === null && pointerInsidePopoverRef.current) {
              setPopover((current) => (current ? { ...current, trigger: "hover" } : null));
              return;
            }
            closePopover();
          }}
          onKeyDown={handleTriggerKeyDown}
          onClick={() => {
            if (dragClickGuard.consumeWasDragging()) return;
            closePopover();
            activePrompt.onScrollToPrompt();
          }}
          onContextMenu={
            onContextMenu
              ? (event) => {
                  event.preventDefault();
                  closePopover();
                  onContextMenu(event, suppressTriggerFocusRestore);
                }
              : undefined
          }
          className={`group/header-prompt poracode-overlay-header__controls poracode-content-over-drag-region inline-flex h-6 w-fit max-w-full min-w-0 items-center overflow-hidden rounded-[5px] pl-1 pr-1.5 text-left ${DESKTOP_TITLE_TYPE_CLASS} text-foreground/90 transition-colors duration-150 hover:bg-[var(--row-hover)] hover:text-foreground outline-none focus-visible:focus-ring ${
            isDragging ? "cursor-grabbing" : "cursor-[var(--cursor-interactive)]"
          }`}
        >
          <span
            key={step}
            className={`inline-flex max-w-full min-w-0 items-center gap-2 ${enterClass}`}
          >
            <PromptHeaderContent prompt={activePrompt} />
          </span>
        </button>
        <HeaderSwapGhost
          outgoing={outgoing}
          direction={direction}
          step={step}
          className={`gap-2 pl-1 pr-1.5 ${DESKTOP_TITLE_TYPE_CLASS} text-foreground/90`}
        />
      </div>
      {activePopover ? (
        <HeaderPromptPopover
          id={popoverId}
          popoverRef={popoverRef}
          threadTitle={threadTitle}
          prompt={activePrompt}
          position={activePopover}
          onPointerEnter={(event) => {
            if (event.pointerType && event.pointerType !== "mouse") return;
            pointerInsidePopoverRef.current = true;
            clearCloseTimer();
          }}
          onPointerLeave={() => {
            pointerInsidePopoverRef.current = false;
            scheduleCloseHoverPopover();
          }}
          onBlur={(event) => {
            const next = event.relatedTarget;
            if (
              next instanceof Node &&
              (popoverRef.current?.contains(next) || buttonRef.current?.contains(next))
            ) {
              return;
            }
            if (next === null && pointerInsidePopoverRef.current) {
              setPopover((current) => (current ? { ...current, trigger: "hover" } : null));
              return;
            }
            closePopover();
          }}
        />
      ) : null}
    </>
  );
}

/**
 * Desktop/web thread header identity: delegates the thread status/title pill
 * and Thread actions menu to `ThreadHeaderActions`, collapsing it into an
 * icon-only pill when scrolled past a prompt so `<HeaderPromptTrigger>` can
 * occupy the adjacent title slot without disturbing the drag activator.
 */
export function ThreadHeaderIdentitySlot(props: {
  thread: Thread;
  agentStatus: AgentStatus | undefined;
  surface?: "main" | "window" | undefined;
  menuEnabled?: boolean | undefined;
  paneDraggable: boolean;
  dragHandleRef: ((element: Element | null) => void) | undefined;
  secondaryDragHandleRef?: ((element: Element | null) => void) | undefined;
  isDragging?: boolean | undefined;
  renaming: boolean;
  headerVisible?: boolean;
  onRename?: (() => void) | undefined;
  onFinishRename: () => void;
  onMarkDone?: (() => void) | undefined;
  canContinueInProvider?: boolean | undefined;
  onOpenContinueDialog?: (() => void) | undefined;
  runtimeDebug?: { isOpen: boolean; onToggle: () => void } | undefined;
}) {
  const {
    thread,
    agentStatus,
    surface,
    menuEnabled,
    paneDraggable,
    dragHandleRef,
    secondaryDragHandleRef,
    isDragging,
    renaming,
    headerVisible = true,
    onRename,
    onFinishRename,
    onMarkDone,
    canContinueInProvider,
    onOpenContinueDialog,
    runtimeDebug,
  } = props;

  const actionsRef = useRef<ThreadHeaderActionsHandle>(null);
  const stickyEntry = useThreadStickyPromptEntry(thread.id);
  const activePrompt = stickyEntry?.prompt ?? null;
  const shouldAnimateSwap = headerVisible && (stickyEntry?.animate ?? true);
  const { outgoing, direction, step } = useHeaderSwapTransition(
    thread.id,
    thread.title,
    activePrompt,
    renaming,
    shouldAnimateSwap,
  );

  if (renaming) {
    return (
      <div className="poracode-overlay-header__controls flex h-6 min-h-6 min-w-0 flex-1 items-center gap-2 pl-1 pr-1.5">
        <ThreadHeaderStatusButton
          threadId={thread.id}
          fallbackThread={thread}
          fallbackAgentKind={thread.agentKind}
          {...(agentStatus?.label !== undefined ? { agentLabel: agentStatus.label } : {})}
          {...(agentStatus?.icon !== undefined ? { agentIcon: agentStatus.icon } : {})}
          passive
        />
        <div
          className={`poracode-thread-pane-title min-w-0 flex-1 ${DESKTOP_TITLE_TYPE_CLASS} text-foreground`}
        >
          <InlineRenameInput
            initialValue={thread.title}
            onCommit={(title) => {
              renameThread(thread.id, title);
              onFinishRename();
            }}
            onCancel={onFinishRename}
          />
        </div>
      </div>
    );
  }

  const actionsMenuEnabled = Boolean(menuEnabled && onRename);
  const promptDraggable = Boolean(paneDraggable && secondaryDragHandleRef);
  const showingPrompt = activePrompt !== null;
  const titleEnterClass = swapEnterClass(direction);
  const titleSwapGhost =
    outgoing !== null ? (
      <HeaderSwapGhost
        outgoing={outgoing}
        direction={direction}
        step={step}
        className={`gap-2 ${DESKTOP_TITLE_TYPE_CLASS} text-foreground/90`}
      />
    ) : undefined;

  return (
    <>
      <ThreadHeaderActions
        ref={actionsRef}
        thread={thread}
        {...(surface !== undefined ? { surface } : {})}
        {...(agentStatus?.label !== undefined ? { agentLabel: agentStatus.label } : {})}
        {...(agentStatus?.icon !== undefined ? { agentIcon: agentStatus.icon } : {})}
        menuEnabled={actionsMenuEnabled}
        {...(paneDraggable && dragHandleRef ? { dragHandleRef } : {})}
        {...(isDragging !== undefined ? { isDragging } : {})}
        hideTitle={showingPrompt}
        {...(titleEnterClass ? { titleEnterClass } : {})}
        titleSwapStep={step}
        {...(titleSwapGhost !== undefined ? { titleSwapGhost } : {})}
        onRename={onRename ?? NOOP}
        {...(onMarkDone ? { onMarkDone } : {})}
        canContinueInProvider={canContinueInProvider ?? false}
        {...(onOpenContinueDialog ? { onOpenContinueDialog } : {})}
        {...(runtimeDebug ? { runtimeDebug } : {})}
      />
      {showingPrompt ? (
        <HeaderPromptTrigger
          key={thread.id}
          threadTitle={thread.title}
          activePrompt={activePrompt}
          headerVisible={headerVisible}
          outgoing={outgoing}
          direction={direction}
          step={step}
          paneDraggable={promptDraggable}
          {...(promptDraggable && secondaryDragHandleRef
            ? { dragHandleRef: secondaryDragHandleRef }
            : {})}
          {...(isDragging !== undefined ? { isDragging } : {})}
          {...(actionsMenuEnabled
            ? {
                onContextMenu: (event, onBeforeRestoreFocus) => {
                  actionsRef.current?.openContextMenu(
                    event.currentTarget,
                    { x: event.clientX, y: event.clientY },
                    onBeforeRestoreFocus,
                  );
                },
              }
            : {})}
        />
      ) : null}
    </>
  );
}

/**
 * Compact mobile PWA thread title: mirrors the desktop header swap by
 * replacing the thread title line with the scrolled-past prompt (`<prompt> ↑ N/M`)
 * across a full-row `--m-tap-min` touch target.
 */
export function CompactThreadHeaderTitle({
  threadId,
  threadTitle,
  subtitle,
}: {
  threadId: string;
  threadTitle: string;
  subtitle?: ReactNode;
}) {
  const { t } = useLingui();
  const stickyEntry = useThreadStickyPromptEntry(threadId);
  const activePrompt = stickyEntry?.prompt ?? null;
  const shouldAnimateSwap = stickyEntry?.animate ?? true;
  const { outgoing, direction, step } = useHeaderSwapTransition(
    threadId,
    threadTitle,
    activePrompt,
    false,
    shouldAnimateSwap,
  );
  const enterClass = swapEnterClass(direction);
  const preview = activePrompt?.preview ?? "";

  const headerLine = (
    <span className="relative flex h-5 w-full min-w-0 items-center overflow-hidden">
      {activePrompt ? (
        <span
          key={step}
          className={`m-topbar__title inline-flex w-fit max-w-full min-w-0 items-center gap-1.5 text-foreground/90 ${enterClass}`}
        >
          <PromptHeaderContent prompt={activePrompt} compact />
        </span>
      ) : (
        <span key={step} className={`m-topbar__title ${enterClass}`}>
          {threadTitle}
        </span>
      )}
      <HeaderSwapGhost
        outgoing={outgoing}
        direction={direction}
        step={step}
        className="m-topbar__title gap-1.5 text-foreground/90"
        compact
      />
    </span>
  );

  if (activePrompt) {
    return (
      <button
        type="button"
        data-poracode-header-prompt=""
        aria-label={t`Scroll to prompt: ${preview}`}
        onClick={() => activePrompt.onScrollToPrompt()}
        className="group/header-prompt flex min-h-[var(--m-tap-min)] w-full min-w-0 flex-1 flex-col justify-center rounded text-left outline-none focus-visible:focus-ring active:opacity-70"
      >
        {headerLine}
        {subtitle}
      </button>
    );
  }

  return (
    <div className="flex min-w-0 flex-1 flex-col">
      {headerLine}
      {subtitle}
    </div>
  );
}
