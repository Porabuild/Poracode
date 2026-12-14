import {
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { Tooltip } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import { ArrowUp } from "lucide-react";
import type { AgentStatus, Thread } from "@/shared/contracts";
import { renameThread } from "@/renderer/actions/threadActions";
import { floatingGlassSurfaceClass } from "@/renderer/components/layout/floatingGlass";
import { InlinePromptPieces } from "@/renderer/components/promptChips/PromptChips";
import {
  hasChipPiece,
  type PromptInlinePiece,
} from "@/renderer/components/promptChips/promptInlinePieces";
import {
  useThreadStickyPrompt,
  type ThreadStickyPrompt,
} from "@/renderer/state/threadStickyPromptStore";
import { InlineRenameInput } from "@/renderer/views/MainView/parts/Sidebar/parts/InlineRenameInput";
import { PaneDragActivator } from "./PaneDragAndDrop";
import { ThreadHeaderStatusButton } from "./ThreadHeaderStatus";
import {
  swapEnterClass,
  swapExitClass,
  useHeaderSwapTransition,
  type HeaderSnapshot,
  type SwapDirection,
} from "./useHeaderSwapTransition";

const HOVER_PREVIEW_DELAY_MS = 180;
const POPOVER_MAX_WIDTH_PX = 460;
const POPOVER_EDGE_MARGIN_PX = 12;
const DESKTOP_TITLE_TYPE_CLASS =
  "text-sm font-medium leading-tight @max-[560px]:text-xs @max-[360px]:text-[11px]";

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
  threadTitle,
  prompt,
  position,
}: {
  id: string;
  threadTitle: string;
  prompt: ThreadStickyPrompt;
  position: { left: number; top: number };
}) {
  if (typeof document === "undefined") return null;
  return createPortal(
    <div
      id={id}
      role="tooltip"
      data-poracode-header-prompt-popover=""
      className={`poracode-header-popover-in ${floatingGlassSurfaceClass} pointer-events-none fixed z-50 rounded-4xl px-3.5 py-2.5`}
      style={{
        left: `${position.left}px`,
        top: `${position.top}px`,
        width: `min(${POPOVER_MAX_WIDTH_PX}px, calc(100vw - ${POPOVER_EDGE_MARGIN_PX * 2}px))`,
      }}
    >
      <div className="flex items-center justify-between gap-3 text-[11px]">
        <span className="min-w-0 truncate text-muted">{threadTitle}</span>
        {prompt.promptNumber !== null && prompt.totalPrompts !== null ? (
          <span className="shrink-0 font-mono text-[10.5px] text-muted tabular-nums">
            {prompt.promptNumber} / {prompt.totalPrompts}
          </span>
        ) : null}
      </div>
      <div className="my-1.5 border-t border-[var(--hairline-soft)]" />
      <p className="line-clamp-3 break-words text-xs leading-relaxed text-foreground">
        <PromptInlineLabel preview={prompt.preview} pieces={prompt.pieces} />
      </p>
      <div className="mt-1.5 flex items-center gap-1 text-[10.5px] text-muted/80">
        <span>
          <Trans>Click to scroll to prompt</Trans>
        </span>
        <ArrowUp aria-hidden="true" className="size-2.5 shrink-0" />
      </div>
    </div>,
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
}: {
  threadTitle: string;
  activePrompt: ThreadStickyPrompt;
  headerVisible: boolean;
  outgoing: HeaderSnapshot | null;
  direction: SwapDirection | null;
  step: number;
}) {
  const { t } = useLingui();
  const popoverId = useId();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const hoverTimerRef = useRef<{ id: number; itemId: string } | null>(null);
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

  const openPopover = (trigger: "hover" | "focus") => {
    const button = buttonRef.current;
    if (!headerVisible || !button || !button.isConnected) return;
    if (document.documentElement.dataset.poracodeDragActive === "true") return;
    const rect = button.getBoundingClientRect();
    const maxWidth = Math.min(POPOVER_MAX_WIDTH_PX, window.innerWidth - POPOVER_EDGE_MARGIN_PX * 2);
    const left = Math.max(
      POPOVER_EDGE_MARGIN_PX,
      Math.min(rect.left, window.innerWidth - maxWidth - POPOVER_EDGE_MARGIN_PX),
    );
    setPopover((current) =>
      current?.trigger === "focus" && trigger === "hover"
        ? current
        : { left, top: rect.bottom + 6, itemId: activePrompt.itemId, trigger },
    );
  };

  const closePopover = () => {
    clearHoverTimer();
    setPopover(null);
  };

  const closeHoverPopover = () => {
    clearHoverTimer();
    setPopover((current) => (current?.trigger === "focus" ? current : null));
  };

  const isHoverStale =
    popover !== null && popover.trigger === "hover" && popover.itemId !== activePrompt.itemId;
  const activePopover = headerVisible && popover !== null && !isHoverStale ? popover : null;
  if (popover !== null && (!headerVisible || isHoverStale)) {
    setPopover(null);
  }

  const onEscapeClose = useEffectEvent(() => {
    closePopover();
  });

  useEffect(() => {
    const pending = hoverTimerRef.current;
    if (pending && (!headerVisible || pending.itemId !== activePrompt.itemId)) {
      window.clearTimeout(pending.id);
      hoverTimerRef.current = null;
    }
    return () => {
      if (hoverTimerRef.current !== null) {
        window.clearTimeout(hoverTimerRef.current.id);
        hoverTimerRef.current = null;
      }
    };
  }, [activePrompt.itemId, headerVisible]);

  const isPopoverOpen = activePopover !== null;
  useEffect(() => {
    if (!isPopoverOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onEscapeClose();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [isPopoverOpen]);

  const handlePointerEnter = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (!headerVisible || event.pointerType !== "mouse" || event.buttons !== 0) return;
    if (document.documentElement.dataset.poracodeDragActive === "true") return;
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

  const preview = activePrompt.preview;
  const enterClass = swapEnterClass(direction);

  return (
    <>
      <div className="relative -ml-1 flex h-7 min-w-0 max-w-full items-center overflow-hidden">
        <button
          ref={buttonRef}
          type="button"
          data-poracode-header-prompt=""
          aria-label={t`Scroll to prompt: ${preview}`}
          aria-describedby={activePopover ? popoverId : undefined}
          onPointerEnter={handlePointerEnter}
          onPointerLeave={closeHoverPopover}
          onPointerDown={closePopover}
          onFocus={(event) => {
            if (event.currentTarget.matches(":focus-visible")) openPopover("focus");
          }}
          onBlur={closePopover}
          onClick={() => {
            closePopover();
            activePrompt.onScrollToPrompt();
          }}
          className={`group/header-prompt poracode-overlay-header__controls poracode-content-over-drag-region inline-flex h-6 w-fit max-w-full min-w-0 items-center overflow-hidden rounded-[5px] px-1.5 text-left ${DESKTOP_TITLE_TYPE_CLASS} text-foreground/90 transition-colors duration-150 hover:bg-[var(--row-hover)] hover:text-foreground outline-none focus-visible:focus-ring`}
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
          className={`gap-2 px-1.5 ${DESKTOP_TITLE_TYPE_CLASS} text-foreground/90`}
        />
      </div>
      {activePopover ? (
        <HeaderPromptPopover
          id={popoverId}
          threadTitle={threadTitle}
          prompt={activePrompt}
          position={activePopover}
        />
      ) : null}
    </>
  );
}

/**
 * Desktop/web thread header identity: wraps the provider status icon and thread
 * title inside `PaneDragActivator`, and smoothly swaps the title to the active
 * scrolled-past prompt outside the activator so clicking jumps back without
 * interfering with pane dragging.
 */
export function ThreadHeaderIdentitySlot(props: {
  thread: Thread;
  agentStatus: AgentStatus | undefined;
  paneDraggable: boolean;
  dragHandleRef: ((element: Element | null) => void) | undefined;
  renaming: boolean;
  headerVisible?: boolean;
  onFinishRename: () => void;
}) {
  const {
    thread,
    agentStatus,
    paneDraggable,
    dragHandleRef,
    renaming,
    headerVisible = true,
    onFinishRename,
  } = props;
  const { t } = useLingui();
  const headerIdentityId = useId();
  const movePaneLabelId = `${headerIdentityId}-move-pane`;
  const titleLabelId = `${headerIdentityId}-title`;
  const statusLabelId = `${headerIdentityId}-status`;
  const paneLabelledBy = paneDraggable
    ? `${movePaneLabelId} ${titleLabelId} ${statusLabelId}`
    : undefined;

  const [statusTooltipOpen, setStatusTooltipOpen] = useState(false);
  const titleRef = useRef<HTMLSpanElement>(null);
  const [isTitleTooltipOpen, setIsTitleTooltipOpen] = useState(false);
  const [prevThreadId, setPrevThreadId] = useState(thread.id);
  if (prevThreadId !== thread.id) {
    setPrevThreadId(thread.id);
    setStatusTooltipOpen(false);
    setIsTitleTooltipOpen(false);
  }

  const activePrompt = useThreadStickyPrompt(thread.id);
  const { outgoing, direction, step } = useHeaderSwapTransition(
    thread.id,
    thread.title,
    activePrompt,
    renaming,
  );
  const showingPrompt = !renaming && activePrompt !== null;

  if ((showingPrompt || renaming) && isTitleTooltipOpen) {
    setIsTitleTooltipOpen(false);
  }
  if (!paneDraggable && statusTooltipOpen) {
    setStatusTooltipOpen(false);
  }

  return (
    <>
      <PaneDragActivator
        key={paneDraggable ? "drag" : "static"}
        handleRef={paneDraggable ? dragHandleRef : undefined}
        labelledBy={paneLabelledBy}
        grow={renaming}
        shrink={!showingPrompt}
        {...(paneDraggable
          ? {
              onFocus: () => {
                setStatusTooltipOpen(true);
              },
              onBlur: () => {
                setStatusTooltipOpen(false);
              },
              onKeyDown: (event: React.KeyboardEvent<HTMLDivElement>) => {
                if (event.key === "Escape") setStatusTooltipOpen(false);
              },
            }
          : {})}
      >
        {paneDraggable ? (
          <span id={movePaneLabelId} className="sr-only">
            {t`Move pane`}:
          </span>
        ) : null}
        <ThreadHeaderStatusButton
          threadId={thread.id}
          fallbackThread={thread}
          fallbackAgentKind={thread.agentKind}
          agentLabel={agentStatus?.label}
          agentIcon={agentStatus?.icon}
          passive={paneDraggable}
          statusLabelId={paneDraggable ? statusLabelId : undefined}
          tooltipOpen={paneDraggable ? statusTooltipOpen : undefined}
          onTooltipOpenChange={setStatusTooltipOpen}
        />
        {renaming ? (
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
        ) : showingPrompt ? (
          <span id={titleLabelId} className="sr-only">
            {thread.title}
          </span>
        ) : (
          <Tooltip
            delay={500}
            isOpen={isTitleTooltipOpen}
            onOpenChange={(open) => {
              if (open) {
                const el = titleRef.current;
                if (el && el.scrollWidth > el.clientWidth) {
                  setIsTitleTooltipOpen(true);
                }
              } else {
                setIsTitleTooltipOpen(false);
              }
            }}
          >
            <Tooltip.Trigger
              className="poracode-thread-pane-title relative flex h-7 min-w-0 items-center overflow-hidden"
              tabIndex={-1}
              role="none"
            >
              <span
                key={step}
                id={titleLabelId}
                ref={titleRef}
                className={`block truncate ${DESKTOP_TITLE_TYPE_CLASS} text-foreground ${swapEnterClass(direction)}`}
              >
                {thread.title}
              </span>
              <HeaderSwapGhost
                outgoing={outgoing}
                direction={direction}
                step={step}
                className={`gap-2 ${DESKTOP_TITLE_TYPE_CLASS} text-foreground/90`}
              />
            </Tooltip.Trigger>
            <Tooltip.Content placement="bottom" className="max-w-[28rem] break-words text-xs">
              {thread.title}
            </Tooltip.Content>
          </Tooltip>
        )}
      </PaneDragActivator>
      {showingPrompt ? (
        <HeaderPromptTrigger
          key={thread.id}
          threadTitle={thread.title}
          activePrompt={activePrompt}
          headerVisible={headerVisible}
          outgoing={outgoing}
          direction={direction}
          step={step}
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
  const activePrompt = useThreadStickyPrompt(threadId);
  const { outgoing, direction, step } = useHeaderSwapTransition(
    threadId,
    threadTitle,
    activePrompt,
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
