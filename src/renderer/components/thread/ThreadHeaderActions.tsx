import {
  forwardRef,
  useEffect,
  useId,
  useImperativeHandle,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Tooltip } from "@heroui/react";
import { useLingui } from "@lingui/react/macro";
import type { Project, Thread } from "@/shared/contracts";
import {
  ContextMenuSurface,
  dismissOpenContextMenus,
} from "@/renderer/components/common/ContextMenu";
import { RepositorySummaryProvider } from "@/renderer/components/repositories/RepositorySummary";
import { usePostDragClickGuard } from "@/renderer/components/common/usePostDragClickGuard";
import { useProject, useThread } from "@/renderer/state/useThread";
import { useThreadActionMenu } from "@/renderer/views/MainView/parts/Sidebar/parts/useThreadActionMenu";
import { PaneDragActivator } from "./PaneDragAndDrop";
import { ThreadHeaderStatusButton } from "./ThreadHeaderStatus";

type MenuPlacement = {
  position: { x: number; y: number };
  trigger: HTMLElement;
  onBeforeRestoreFocus?: (() => (() => void) | void) | undefined;
};

const THREAD_BREADCRUMB_BASE_CLASS =
  "flex h-6 min-h-6 min-w-0 max-w-full shrink items-center justify-start gap-2 rounded-[5px] pl-1 pr-1.5 text-xs font-normal leading-tight text-foreground @max-[360px]:text-[11px]";
const THREAD_ICON_ONLY_BASE_CLASS =
  "flex h-6 min-h-6 w-6 shrink-0 items-center justify-center rounded-[5px] text-xs font-normal leading-tight text-foreground";

/**
 * Restore focus to the menu trigger after dismissal, unless focus moved to
 * another control outside the trigger.
 */
function restoreMenuFocus(
  target: HTMLElement,
  restoringFocusRef: React.RefObject<boolean>,
  onBeforeRestoreFocus?: () => (() => void) | void,
): void {
  restoringFocusRef.current = true;
  const afterRestore = onBeforeRestoreFocus?.();
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    afterRestore?.();
    restoringFocusRef.current = false;
  };
  window.setTimeout(() => {
    try {
      if (!target.isConnected) return;
      const active = document.activeElement;
      if (active instanceof HTMLElement && active !== document.body && !target.contains(active)) {
        return;
      }
      if (active !== target) {
        target.focus({ preventScroll: true });
      }
    } finally {
      // React Aria FocusScope's useRestoreFocus cleanup restores focus in requestAnimationFrame
      // when activeElement falls back to body; keep suppression across that frame.
      if (typeof window.requestAnimationFrame === "function") {
        window.requestAnimationFrame(release);
      } else {
        release();
      }
    }
  }, 0);
}

function ThreadTitleTooltip(props: {
  title: string;
  titleLabelId: string;
  isOpen: boolean;
  isDisabled?: boolean;
  enterClass?: string | undefined;
  swapStep?: number | undefined;
  swapGhost?: ReactNode | undefined;
  onOpenChange: (open: boolean) => void;
}) {
  const titleRef = useRef<HTMLSpanElement>(null);
  return (
    <Tooltip
      delay={500}
      isOpen={props.isOpen}
      {...(props.isDisabled ? { isDisabled: true } : {})}
      onOpenChange={(open) => {
        if (open) {
          const el = titleRef.current;
          if (el && el.scrollWidth > el.clientWidth) {
            props.onOpenChange(true);
          }
        } else {
          props.onOpenChange(false);
        }
      }}
    >
      <Tooltip.Trigger
        className="poracode-thread-pane-title relative flex h-6 min-w-0 items-center overflow-hidden"
        tabIndex={-1}
        role="none"
      >
        <span
          key={props.swapStep ?? 0}
          id={props.titleLabelId}
          ref={titleRef}
          className={`block truncate${props.enterClass ? ` ${props.enterClass}` : ""}`}
        >
          {props.title}
        </span>
        {props.swapGhost ?? null}
      </Tooltip.Trigger>
      <Tooltip.Content placement="bottom" className="max-w-[28rem] break-words text-xs">
        {props.title}
      </Tooltip.Content>
    </Tooltip>
  );
}

export interface ThreadHeaderActionsHandle {
  openContextMenu: (
    trigger: HTMLElement,
    position: { x: number; y: number },
    onBeforeRestoreFocus?: () => (() => void) | void,
  ) => void;
}

/**
 * The desktop pane header's Thread breadcrumb button and actions menu.
 *
 * Visually mirrors the adjacent project breadcrumb button in height, shape,
 * padding, and typography while keeping the thread title in primary foreground.
 * Clicking, right-clicking, or pressing Enter/ArrowDown (or Space when not
 * draggable) opens the Thread actions menu; dragging the button reorders or
 * detaches the pane via dnd-kit without triggering the menu.
 */
export const ThreadHeaderActions = forwardRef<
  ThreadHeaderActionsHandle,
  {
    thread: Thread;
    surface?: "main" | "window";
    agentLabel?: string | undefined;
    agentIcon?: string | undefined;
    /** False when the desktop header is hidden (compact layout or hidden keep-alive pane). */
    menuEnabled?: boolean;
    /** Attached to the breadcrumb button while this pane can be dragged or torn off. */
    dragHandleRef?: ((element: Element | null) => void) | undefined;
    isDragging?: boolean | undefined;
    /** Collapses the title text to an sr-only label and keeps an icon-only pill while a scrolled prompt owns the header slot. */
    hideTitle?: boolean | undefined;
    titleEnterClass?: string | undefined;
    titleSwapStep?: number | undefined;
    titleSwapGhost?: ReactNode | undefined;
    onRename: () => void;
    onMarkDone?: (() => void) | undefined;
    canContinueInProvider: boolean;
    /** Opens this pane's existing Continue-in dialog instead of the sidebar navigation path. */
    onOpenContinueDialog?: (() => void) | undefined;
    /** DEV GUI only: the pane's runtime debug panel toggle. */
    runtimeDebug?: { isOpen: boolean; onToggle: () => void } | undefined;
  }
>(function ThreadHeaderActions(props, ref) {
  const { t } = useLingui();
  const identityId = useId();
  const actionsLabelId = `${identityId}-actions`;
  const movePaneLabelId = `${identityId}-move-pane`;
  const titleLabelId = `${identityId}-title`;
  const statusLabelId = `${identityId}-status`;

  // Subscribed here rather than relying on ThreadView's memoized thread: labels
  // (Pin/Unpin, Mark/Unmark Done) must follow the live row while the menu is open.
  const project = useProject(props.thread.projectId);
  const interactive = (props.menuEnabled ?? true) && project !== undefined;
  const paneDraggable = props.dragHandleRef !== undefined;
  const isDragging = Boolean(props.isDragging);
  const hideTitle = Boolean(props.hideTitle);
  const baseClass = hideTitle ? THREAD_ICON_ONLY_BASE_CLASS : THREAD_BREADCRUMB_BASE_CLASS;
  const dragClickGuard = usePostDragClickGuard(isDragging);

  const [menu, setMenu] = useState<MenuPlacement | null>(null);
  const [statusTooltipOpen, setStatusTooltipOpen] = useState(false);
  const [isTitleTooltipOpen, setIsTitleTooltipOpen] = useState(false);

  const wasOpenOnPointerDownRef = useRef(false);
  const pointerPressingRef = useRef(false);
  const restoringFocusRef = useRef(false);

  const [prevThreadId, setPrevThreadId] = useState(props.thread.id);
  if (prevThreadId !== props.thread.id) {
    setPrevThreadId(props.thread.id);
    setMenu(null);
    setStatusTooltipOpen(false);
    setIsTitleTooltipOpen(false);
  }

  const [prevHideTitle, setPrevHideTitle] = useState(hideTitle);
  if (prevHideTitle !== hideTitle) {
    setPrevHideTitle(hideTitle);
    if (hideTitle) {
      setIsTitleTooltipOpen(false);
    }
  }

  const [prevInteractive, setPrevInteractive] = useState(interactive);
  if (prevInteractive !== interactive) {
    setPrevInteractive(interactive);
    if (!interactive) {
      setMenu(null);
      setStatusTooltipOpen(false);
      setIsTitleTooltipOpen(false);
    }
  }

  const [prevIsDragging, setPrevIsDragging] = useState(isDragging);
  if (prevIsDragging !== isDragging) {
    setPrevIsDragging(isDragging);
    if (isDragging) {
      setMenu(null);
      setStatusTooltipOpen(false);
      setIsTitleTooltipOpen(false);
    }
  }

  useEffect(() => {
    if (!isDragging) return;
    pointerPressingRef.current = false;
    wasOpenOnPointerDownRef.current = false;
  }, [isDragging]);

  const menuOpen = menu !== null;

  const handleStatusTooltipOpenChange = (open: boolean) => {
    setStatusTooltipOpen(open);
    if (open) setIsTitleTooltipOpen(false);
  };

  const handleTitleTooltipOpenChange = (open: boolean) => {
    setIsTitleTooltipOpen(open);
    if (open) setStatusTooltipOpen(false);
  };

  const closeMenu = () => {
    const closing = menu;
    setMenu(null);
    if (!closing) return;
    restoreMenuFocus(closing.trigger, restoringFocusRef, closing.onBeforeRestoreFocus);
  };

  const openMenu = (
    trigger: HTMLElement,
    explicitPosition?: { x: number; y: number },
    onBeforeRestoreFocus?: () => (() => void) | void,
  ) => {
    wasOpenOnPointerDownRef.current = false;
    setStatusTooltipOpen(false);
    setIsTitleTooltipOpen(false);
    const position =
      explicitPosition ??
      (() => {
        const rect = trigger.getBoundingClientRect();
        return { x: rect.left, y: rect.bottom };
      })();
    setMenu({ position, trigger, onBeforeRestoreFocus });
  };

  const openContextMenuAt = (
    trigger: HTMLElement,
    position: { x: number; y: number },
    onBeforeRestoreFocus?: () => (() => void) | void,
  ) => {
    if (!menuOpen) dismissOpenContextMenus();
    openMenu(trigger, position, onBeforeRestoreFocus);
  };

  useImperativeHandle(ref, () => ({
    openContextMenu: (trigger, position, onBeforeRestoreFocus) => {
      if (!interactive || !project) return;
      openContextMenuAt(trigger, position, onBeforeRestoreFocus);
    },
  }));

  const statusProps = {
    threadId: props.thread.id,
    fallbackThread: props.thread,
    fallbackAgentKind: props.thread.agentKind,
    ...(props.agentLabel !== undefined ? { agentLabel: props.agentLabel } : {}),
    ...(props.agentIcon !== undefined ? { agentIcon: props.agentIcon } : {}),
  };

  const titleIdentity = hideTitle ? (
    <span id={titleLabelId} className="sr-only">
      {props.thread.title}
    </span>
  ) : (
    <ThreadTitleTooltip
      title={props.thread.title}
      titleLabelId={titleLabelId}
      isDisabled={menuOpen}
      isOpen={!menuOpen && isTitleTooltipOpen}
      onOpenChange={handleTitleTooltipOpenChange}
      {...(props.titleEnterClass ? { enterClass: props.titleEnterClass } : {})}
      {...(props.titleSwapStep !== undefined ? { swapStep: props.titleSwapStep } : {})}
      {...(props.titleSwapGhost !== undefined ? { swapGhost: props.titleSwapGhost } : {})}
    />
  );

  const passiveIdentity = (
    <>
      <ThreadHeaderStatusButton
        {...statusProps}
        passive
        statusLabelId={statusLabelId}
        tooltipDisabled={menuOpen}
        tooltipOpen={!menuOpen && statusTooltipOpen}
        onTooltipOpenChange={handleStatusTooltipOpenChange}
      />
      {titleIdentity}
    </>
  );

  if (!interactive || !project) {
    if (paneDraggable) {
      return (
        <PaneDragActivator
          key="drag"
          handleRef={props.dragHandleRef}
          labelledBy={`${movePaneLabelId} ${titleLabelId} ${statusLabelId}`}
          shrink={!hideTitle}
          onFocus={() => {
            setStatusTooltipOpen(true);
          }}
          onBlur={() => {
            setStatusTooltipOpen(false);
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape") setStatusTooltipOpen(false);
          }}
        >
          <span id={movePaneLabelId} className="sr-only">
            {t`Move pane`}:
          </span>
          <div className={baseClass}>{passiveIdentity}</div>
        </PaneDragActivator>
      );
    }

    return (
      <div key="static" className={baseClass}>
        <ThreadHeaderStatusButton {...statusProps} />
        {titleIdentity}
      </div>
    );
  }

  return (
    <>
      {/* dnd-kit never removes its activator attributes once written, so key by
          drag availability to mount a clean node across split transitions. */}
      {/* eslint-disable-next-line jsx-a11y/no-static-element-interactions -- div[role=button] avoids nesting HeroUI's div tooltip trigger inside a native button while keeping full button and drag activator semantics. */}
      <div
        key={paneDraggable ? "drag" : "static"}
        ref={paneDraggable ? props.dragHandleRef : undefined}
        data-poracode-thread-actions=""
        data-poracode-thread-drag-target={paneDraggable ? "" : undefined}
        role="button"
        tabIndex={0}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        aria-labelledby={
          paneDraggable
            ? `${actionsLabelId} ${titleLabelId} ${statusLabelId} ${movePaneLabelId}`
            : `${actionsLabelId} ${titleLabelId} ${statusLabelId}`
        }
        className={`${baseClass} poracode-overlay-header__controls select-none outline-none transition-colors hover:bg-[var(--row-hover)] focus-visible:focus-ring${
          menuOpen ? " bg-[var(--row-hover)]" : ""
        }${paneDraggable ? " poracode-content-over-drag-region" : ""}${
          isDragging ? " cursor-grabbing" : " cursor-[var(--cursor-interactive)]"
        }`}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          pointerPressingRef.current = true;
          dragClickGuard.onPointerDown();
          wasOpenOnPointerDownRef.current = menuOpen;
          setStatusTooltipOpen(false);
          setIsTitleTooltipOpen(false);
        }}
        onMouseDown={(event) => {
          if (event.button !== 0 || event.target === event.currentTarget) return;
          // Passive tooltip triggers inside the breadcrumb carry tabIndex={-1};
          // keep pointer focus on the enclosing button so keyboard controls and
          // focus restoration never strand activeElement on a role="none" child.
          event.preventDefault();
          if (document.activeElement !== event.currentTarget) {
            event.currentTarget.focus({ preventScroll: true });
          }
        }}
        onPointerUp={() => {
          pointerPressingRef.current = false;
        }}
        onPointerCancel={() => {
          pointerPressingRef.current = false;
          wasOpenOnPointerDownRef.current = false;
        }}
        onClick={(event) => {
          pointerPressingRef.current = false;
          if (dragClickGuard.consumeWasDragging()) return;
          // Clicking while open may have dismissed the menu on pointerdown before click
          // arrived; consume that toggle rather than reopening immediately.
          if (wasOpenOnPointerDownRef.current) {
            wasOpenOnPointerDownRef.current = false;
            if (menuOpen) closeMenu();
            return;
          }
          if (menuOpen) {
            closeMenu();
            return;
          }
          openMenu(event.currentTarget);
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          openContextMenuAt(event.currentTarget, { x: event.clientX, y: event.clientY });
        }}
        onFocus={() => {
          setIsTitleTooltipOpen(false);
          if (!restoringFocusRef.current && !pointerPressingRef.current && !menuOpen) {
            setStatusTooltipOpen(true);
          }
        }}
        onBlur={(event) => {
          if (
            event.relatedTarget instanceof Node &&
            event.currentTarget.contains(event.relatedTarget)
          ) {
            return;
          }
          pointerPressingRef.current = false;
          setStatusTooltipOpen(false);
        }}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return;
          if (event.key === "Escape") {
            setStatusTooltipOpen(false);
            return;
          }
          if (
            event.defaultPrevented ||
            isDragging ||
            event.altKey ||
            event.ctrlKey ||
            event.metaKey
          ) {
            return;
          }
          const isToggleKey = event.key === "Enter" || (!paneDraggable && event.key === " ");
          if (!isToggleKey && event.key !== "ArrowDown") return;
          event.preventDefault();
          wasOpenOnPointerDownRef.current = false;
          if (menuOpen && event.key !== "ArrowDown") {
            closeMenu();
            return;
          }
          openMenu(event.currentTarget);
        }}
      >
        <span id={actionsLabelId} className="sr-only">
          {t`Thread actions`}:
        </span>
        {paneDraggable ? (
          <span id={movePaneLabelId} className="sr-only">
            {" · "}
            {t`Move pane`}
          </span>
        ) : null}
        {passiveIdentity}
      </div>
      {menu ? (
        <RepositorySummaryProvider
          projectId={project.id}
          worktreePath={props.thread.worktreePath}
          version={props.thread.status}
        >
          <ThreadHeaderMenu
            thread={props.thread}
            project={project}
            surface={props.surface ?? "main"}
            position={menu.position}
            returnFocusElement={menu.trigger}
            canContinueInProvider={props.canContinueInProvider}
            onRename={props.onRename}
            {...(props.onMarkDone ? { onMarkDone: props.onMarkDone } : {})}
            {...(props.onOpenContinueDialog
              ? { onOpenContinueDialog: props.onOpenContinueDialog }
              : {})}
            {...(props.runtimeDebug ? { runtimeDebug: props.runtimeDebug } : {})}
            onClose={closeMenu}
          />
        </RepositorySummaryProvider>
      ) : null}
    </>
  );
});

function ThreadHeaderMenu(props: {
  thread: Thread;
  project: Project;
  surface: "main" | "window";
  position: { x: number; y: number };
  returnFocusElement: HTMLElement;
  onRename: () => void;
  onMarkDone?: (() => void) | undefined;
  canContinueInProvider: boolean;
  onOpenContinueDialog?: (() => void) | undefined;
  runtimeDebug?: { isOpen: boolean; onToggle: () => void } | undefined;
  onClose: () => void;
}) {
  const liveThread = useThread(props.thread.id) ?? props.thread;
  const { items, handleAction } = useThreadActionMenu({
    thread: liveThread,
    project: props.project,
    scope: props.surface === "window" ? "window" : "header",
    // The pane header has no separate project header, so main-checkout threads
    // carry the same project Git/Run submenus the flat sidebar row exposes.
    showProjectActions: true,
    onRename: props.onRename,
    ...(props.onMarkDone ? { onMarkDone: props.onMarkDone } : {}),
    ...(props.onOpenContinueDialog ? { onOpenContinueInProvider: props.onOpenContinueDialog } : {}),
    ...(props.runtimeDebug ? { runtimeDebug: props.runtimeDebug } : {}),
    canContinueInProvider: props.canContinueInProvider,
    anchorPosition: props.position,
    returnFocusElement: props.returnFocusElement,
  });

  return (
    <ContextMenuSurface
      position={props.position}
      items={items}
      onAction={handleAction}
      onClose={props.onClose}
    />
  );
}
