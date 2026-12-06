import { useEffect, useId, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { Tooltip } from "@heroui/react";
import { Ellipsis } from "lucide-react";
import { useLingui } from "@lingui/react/macro";
import type { Project, Thread } from "@/shared/contracts";
import {
  ContextMenuSurface,
  MENU_ROOT_ATTR,
  MENU_SURFACE_ATTR,
} from "@/renderer/components/common/ContextMenu";
import { useProject, useThread } from "@/renderer/state/useThread";
import { useThreadActionMenu } from "@/renderer/views/MainView/parts/Sidebar/parts/useThreadActionMenu";
import { ThreadActionIconButton } from "./ThreadActionIconButton";

/** A deliberate hover, not a pointer merely passing over the header. */
const HOVER_OPEN_DELAY_MS = 250;
/** Grace period for the gap between the trigger, menu, and submenu popovers. */
const HOVER_CLOSE_DELAY_MS = 200;

type MenuOpenedBy = "hover" | "explicit";

type MenuPlacement = {
  position: { x: number; y: number };
  trigger: HTMLElement;
  /** Hover-opened menus must not take focus; explicit opens keep menu focus. */
  openedBy: MenuOpenedBy;
  /** Focus before a hover open, for automatic closes after pointer browsing. */
  previousFocus: HTMLElement | null;
};

function isInsideMenuSurface(target: EventTarget | null, surfaceId: string): boolean {
  return (
    target instanceof Element && target.closest(`[${MENU_SURFACE_ATTR}="${surfaceId}"]`) !== null
  );
}

function isInsideMenuRoot(target: EventTarget | null, surfaceId: string): boolean {
  return target instanceof Element && target.closest(`[${MENU_ROOT_ATTR}="${surfaceId}"]`) !== null;
}

/**
 * Restore focus after the menu closes. Explicit menus return to their trigger.
 * A hover-opened menu returns to where focus was before the pointer opened it
 * when pointer browsing moved focus into the menu, rather than always sending
 * the user to the overflow trigger.
 */
function restoreMenuFocus(menu: MenuPlacement | null, preferPreviousFocus: boolean): void {
  if (!menu) return;
  const previous = preferPreviousFocus && menu.openedBy === "hover" ? menu.previousFocus : null;
  const target = previous?.isConnected ? previous : menu.trigger;
  if (!target.isConnected) return;
  // The outside press that closed the menu may move focus to another field
  // after our close handler runs. Decide after the event has settled: keep
  // focus wherever it landed, unless it fell back to the page or stayed on
  // the removed menu (Escape/action), where it returns to the saved target.
  window.setTimeout(() => {
    if (!target.isConnected) return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== document.body && active !== target) {
      return;
    }
    target.focus({ preventScroll: true });
  }, 0);
}

/**
 * The desktop pane header's Thread actions menu. It shares the sidebar's item
 * construction and handlers; the detached thread window gets the reduced
 * window-scoped set and its way back to the main window.
 *
 * A deliberate mouse hover opens it without moving focus, and it stays open
 * while the pointer crosses into the portaled menu or a submenu. Click and
 * keyboard opens keep the usual first-item focus.
 */
export function ThreadHeaderActions(props: {
  thread: Thread;
  surface?: "main" | "window";
  onRename: () => void;
  onMarkDone?: (() => void) | undefined;
  canContinueInProvider: boolean;
  /** Opens this pane's existing Continue-in dialog instead of the sidebar navigation path. */
  onOpenContinueDialog?: (() => void) | undefined;
  /** DEV GUI only: the pane's runtime debug panel toggle. */
  runtimeDebug?: { isOpen: boolean; onToggle: () => void } | undefined;
}) {
  const { t } = useLingui();
  const menuSurfaceId = useId();
  // Subscribed here rather than relying on ThreadView's memoized thread: labels
  // (Pin/Unpin, Mark/Unmark Done) must follow the live row while the menu is open.
  const project = useProject(props.thread.projectId);
  const [menu, setMenu] = useState<MenuPlacement | null>(null);
  const hoverOpenTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hoverCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearHoverOpenTimer = () => {
    if (hoverOpenTimerRef.current === null) return;
    clearTimeout(hoverOpenTimerRef.current);
    hoverOpenTimerRef.current = null;
  };

  const clearHoverCloseTimer = () => {
    if (hoverCloseTimerRef.current === null) return;
    clearTimeout(hoverCloseTimerRef.current);
    hoverCloseTimerRef.current = null;
  };

  useEffect(
    () => () => {
      if (hoverOpenTimerRef.current !== null) clearTimeout(hoverOpenTimerRef.current);
      if (hoverCloseTimerRef.current !== null) clearTimeout(hoverCloseTimerRef.current);
    },
    [],
  );

  useEffect(() => {
    if (!menu) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // Explicit menus own their Escape contract. A hover-opened menu closes
      // from this window fallback; only focus inside a portaled submenu is left
      // to React Aria so Escape steps back to the parent menu first.
      if (menu.openedBy !== "hover") return;
      if (
        isInsideMenuSurface(document.activeElement, menuSurfaceId) &&
        !isInsideMenuRoot(document.activeElement, menuSurfaceId)
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      setMenu(null);
      restoreMenuFocus(menu, true);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [menu, menuSurfaceId]);

  useEffect(() => {
    if (menu?.openedBy !== "hover") return;
    const trigger = menu.trigger;
    const scheduleClose = () => {
      if (hoverCloseTimerRef.current !== null) return;
      hoverCloseTimerRef.current = setTimeout(() => {
        hoverCloseTimerRef.current = null;
        setMenu((current) => (current === menu ? null : current));
        restoreMenuFocus(menu, true);
      }, HOVER_CLOSE_DELAY_MS);
    };
    const cancelClose = () => {
      if (hoverCloseTimerRef.current === null) return;
      clearTimeout(hoverCloseTimerRef.current);
      hoverCloseTimerRef.current = null;
    };
    const isInKeepZone = (target: EventTarget | null) =>
      (target instanceof Node && trigger.contains(target)) ||
      isInsideMenuSurface(target, menuSurfaceId);
    const onPointerOver = (event: PointerEvent) => {
      if (isInKeepZone(event.target)) cancelClose();
    };
    const onPointerOut = (event: PointerEvent) => {
      if (!isInKeepZone(event.target) || isInKeepZone(event.relatedTarget)) return;
      scheduleClose();
    };
    const onPointerMove = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      if (isInKeepZone(event.target)) {
        cancelClose();
        return;
      }
      scheduleClose();
    };
    document.addEventListener("pointerover", onPointerOver, true);
    document.addEventListener("pointerout", onPointerOut, true);
    document.addEventListener("pointerleave", onPointerOut, true);
    document.addEventListener("pointermove", onPointerMove, true);
    return () => {
      document.removeEventListener("pointerover", onPointerOver, true);
      document.removeEventListener("pointerout", onPointerOut, true);
      document.removeEventListener("pointerleave", onPointerOut, true);
      document.removeEventListener("pointermove", onPointerMove, true);
      if (hoverCloseTimerRef.current !== null) {
        clearTimeout(hoverCloseTimerRef.current);
        hoverCloseTimerRef.current = null;
      }
    };
  }, [menu, menuSurfaceId]);

  if (!project) return null;

  const closeMenu = () => {
    const closing = menu;
    setMenu(null);
    // A hover-opened menu returns to where focus was before pointer browsing
    // moved it into the menu; an explicit menu keeps its trigger contract.
    restoreMenuFocus(closing, closing?.openedBy === "hover");
  };

  const openMenu = (trigger: HTMLElement, openedBy: MenuOpenedBy) => {
    clearHoverCloseTimer();
    const rect = trigger.getBoundingClientRect();
    const active = document.activeElement;
    setMenu({
      position: { x: rect.left, y: rect.bottom },
      trigger,
      openedBy,
      previousFocus:
        openedBy === "hover" && active instanceof HTMLElement && active !== document.body
          ? active
          : null,
    });
  };

  const handlePointerEnter = (event: ReactPointerEvent<HTMLElement>) => {
    // Touch has no hover, and a pointer holding a button is already dragging.
    if (event.pointerType !== "mouse" || event.buttons !== 0) return;
    if (menu) return;
    if (document.documentElement.dataset.poracodeDragActive === "true") return;
    const trigger = event.currentTarget;
    clearHoverOpenTimer();
    hoverOpenTimerRef.current = setTimeout(() => {
      hoverOpenTimerRef.current = null;
      // A pane drag may have started during the delay.
      if (document.documentElement.dataset.poracodeDragActive === "true") return;
      if (!trigger.isConnected) return;
      openMenu(trigger, "hover");
    }, HOVER_OPEN_DELAY_MS);
  };

  return (
    <>
      <Tooltip delay={0} isDisabled={menu !== null}>
        <Tooltip.Trigger>
          <ThreadActionIconButton
            aria-label={t`Thread actions`}
            aria-haspopup="menu"
            aria-expanded={menu !== null}
            className="text-muted/60 hover:text-foreground"
            onPointerEnter={handlePointerEnter}
            onPointerLeave={clearHoverOpenTimer}
            onPointerDown={clearHoverOpenTimer}
            onPress={(event) => {
              clearHoverOpenTimer();
              if (menu) {
                closeMenu();
                return;
              }
              const trigger =
                event.target instanceof Element ? event.target.closest("button") : null;
              if (!trigger) return;
              openMenu(trigger, "explicit");
            }}
          >
            <Ellipsis className="size-3.5" />
          </ThreadActionIconButton>
        </Tooltip.Trigger>
        <Tooltip.Content>{t`Thread actions`}</Tooltip.Content>
      </Tooltip>
      {menu ? (
        <ThreadHeaderMenu
          thread={props.thread}
          project={project}
          surface={props.surface ?? "main"}
          position={menu.position}
          returnFocusElement={menu.trigger}
          surfaceId={menuSurfaceId}
          focusOnOpen={menu.openedBy === "explicit"}
          canContinueInProvider={props.canContinueInProvider}
          onRename={props.onRename}
          {...(props.onMarkDone ? { onMarkDone: props.onMarkDone } : {})}
          {...(props.onOpenContinueDialog
            ? { onOpenContinueDialog: props.onOpenContinueDialog }
            : {})}
          {...(props.runtimeDebug ? { runtimeDebug: props.runtimeDebug } : {})}
          onClose={closeMenu}
        />
      ) : null}
    </>
  );
}

function ThreadHeaderMenu(props: {
  thread: Thread;
  project: Project;
  surface: "main" | "window";
  position: { x: number; y: number };
  returnFocusElement: HTMLElement;
  surfaceId: string;
  focusOnOpen: boolean;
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
      surfaceId={props.surfaceId}
      focusOnOpen={props.focusOnOpen}
    />
  );
}
