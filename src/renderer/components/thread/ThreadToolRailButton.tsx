import {
  createContext,
  use,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { Popover } from "react-aria-components";
import type { LucideIcon } from "lucide-react";

export interface RailTool {
  id: string;
  label: string;
  icon: LucideIcon;
  active: boolean;
  disabled?: boolean | undefined;
  disabledReason?: string | undefined;
  activate: () => void;
}

/**
 * Gap between the rail button and its card. The rail adds 4px of padding plus
 * a 1px border around each 28px button, so 13px leaves 8px between the rail's
 * outer edge and the card.
 */
export const RAIL_PREVIEW_OFFSET = 13;

/** Pointer dwell before a hover surface opens, and the grace before it closes. */
export const HOVER_OPEN_DELAY_MS = 150;
export const HOVER_CLOSE_DELAY_MS = 200;

/** True while an app-wide drag (sidebar, tabs, files, or header window) is in progress. */
export function isAppDragActive(): boolean {
  return (
    document.documentElement.dataset.poracodeDragActive === "true" ||
    document.documentElement.dataset.poracodeWindowDrag === "true"
  );
}

const toolActiveClass = "bg-[var(--row-active)] text-foreground";
const toolIdleClass = "text-muted hover:bg-[var(--row-hover)] hover:text-foreground";
const toolDisabledClass = "cursor-default text-muted/40";

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), input:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

function isTabbableElement(el: HTMLElement): boolean {
  if ((el as HTMLButtonElement).disabled || el.tabIndex < 0) return false;
  if (el.getAttribute("aria-hidden") === "true" || el.closest("[inert]")) return false;
  const style = window.getComputedStyle(el);
  return style.display !== "none" && style.visibility !== "hidden";
}

export function getTabbableElements(root: HTMLElement | null): HTMLElement[] {
  if (!root) return [];
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    isTabbableElement,
  );
}

export function findNextTabbableAfter(
  anchor: HTMLElement | null,
  skipRoot: HTMLElement | null,
): HTMLElement | null {
  if (!anchor) return null;
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT, {
    acceptNode(node) {
      if (!(node instanceof HTMLElement)) return NodeFilter.FILTER_SKIP;
      if (skipRoot && skipRoot.contains(node)) return NodeFilter.FILTER_REJECT;
      return node.matches(FOCUSABLE_SELECTOR) && isTabbableElement(node)
        ? NodeFilter.FILTER_ACCEPT
        : NodeFilter.FILTER_SKIP;
    },
  });
  walker.currentNode = anchor;
  const next = walker.nextNode();
  return next instanceof HTMLElement ? next : null;
}

/**
 * Shared mouse-hover enter handlers: real mouse hovers trigger `onHover`, while
 * compatibility `mouseenter` events emitted after touch or pen taps do not.
 */
export function useMouseHoverHandlers(onHover: () => void) {
  const lastPointerTypeRef = useRef<string | null>(null);
  return {
    onPointerEnter: (event: ReactPointerEvent<HTMLElement>) => {
      lastPointerTypeRef.current = event.pointerType;
      if (event.pointerType !== "mouse" || event.buttons !== 0) return;
      onHover();
    },
    onMouseEnter: (event: ReactMouseEvent<HTMLElement>) => {
      if (lastPointerTypeRef.current === "touch" || lastPointerTypeRef.current === "pen") return;
      if (event.buttons !== 0) return;
      onHover();
    },
  };
}

interface RailCardController {
  groupId: string;
  openId: string | null;
  hoverTrigger: (id: string) => void;
  leave: () => void;
  enterCard: () => void;
  openNow: (id: string) => void;
  close: () => void;
}

const RailCardGroupContext = createContext<RailCardController | null>(null);
const RailCardCloseContext = createContext<() => void>(() => {});

/**
 * Close the hover card that renders this component, for controls that hand
 * the user off to another surface. Outside a rail card it does nothing.
 */
export function useCloseRailCard(): () => void {
  return use(RailCardCloseContext);
}

/**
 * Owns the side rail's hover cards: at most one is open, pointer dwell opens
 * one after {@link HOVER_OPEN_DELAY_MS}, leaving both the button and the card
 * closes it after {@link HOVER_CLOSE_DELAY_MS} (the delay bridges the gap
 * between them), and moving to another rail button switches at once. A card
 * that holds focus stays open when the pointer leaves. `suppressed` (a rail
 * drag) closes the open card and keeps cards closed. Timers live and die with
 * the rail, so a rail unmounted by a card action leaks nothing.
 */
export function RailPreviewGroup(props: { suppressed: boolean; children: ReactNode }) {
  const { suppressed, children } = props;
  const groupId = useId();
  const [openId, setOpenIdState] = useState<string | null>(null);
  if (suppressed && openId !== null) setOpenIdState(null);
  const openIdRef = useRef<string | null>(null);
  const openTimerRef = useRef<number | null>(null);
  const pendingIdRef = useRef<string | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const suppressedRef = useRef(suppressed);

  const clearOpenTimer = () => {
    if (openTimerRef.current !== null) window.clearTimeout(openTimerRef.current);
    openTimerRef.current = null;
    pendingIdRef.current = null;
  };
  const clearCloseTimer = () => {
    if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
    closeTimerRef.current = null;
  };
  const setOpenId = (id: string | null) => {
    openIdRef.current = id;
    setOpenIdState(id);
  };
  const focusInsideCard = () => {
    const active = document.activeElement;
    return (
      active instanceof Element && active.closest(`[data-rail-card-group="${groupId}"]`) !== null
    );
  };

  useEffect(() => {
    openIdRef.current = openId;
  }, [openId]);
  useEffect(() => {
    suppressedRef.current = suppressed;
    if (!suppressed) return;
    if (openTimerRef.current !== null) window.clearTimeout(openTimerRef.current);
    if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
    openTimerRef.current = null;
    closeTimerRef.current = null;
    pendingIdRef.current = null;
  }, [suppressed]);
  useEffect(
    () => () => {
      if (openTimerRef.current !== null) window.clearTimeout(openTimerRef.current);
      if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
    },
    [],
  );

  const controller: RailCardController = {
    groupId,
    openId,
    hoverTrigger: (id) => {
      if (suppressedRef.current || isAppDragActive()) return;
      clearCloseTimer();
      const current = openIdRef.current;
      if (current === id) {
        clearOpenTimer();
        return;
      }
      if (current !== null) {
        // Switching cards would discard what the user is typing in this one.
        if (focusInsideCard()) return;
        clearOpenTimer();
        setOpenId(id);
        return;
      }
      if (pendingIdRef.current === id) return;
      clearOpenTimer();
      pendingIdRef.current = id;
      openTimerRef.current = window.setTimeout(() => {
        openTimerRef.current = null;
        pendingIdRef.current = null;
        if (suppressedRef.current || isAppDragActive()) return;
        setOpenId(id);
      }, HOVER_OPEN_DELAY_MS);
    },
    leave: () => {
      clearOpenTimer();
      if (openIdRef.current === null || closeTimerRef.current !== null) return;
      closeTimerRef.current = window.setTimeout(() => {
        closeTimerRef.current = null;
        if (focusInsideCard()) return;
        setOpenId(null);
      }, HOVER_CLOSE_DELAY_MS);
    },
    enterCard: clearCloseTimer,
    openNow: (id) => {
      if (suppressedRef.current) return;
      clearOpenTimer();
      clearCloseTimer();
      setOpenId(id);
    },
    close: () => {
      clearOpenTimer();
      clearCloseTimer();
      setOpenId(null);
    },
  };
  return <RailCardGroupContext value={controller}>{children}</RailCardGroupContext>;
}

/**
 * Side-rail tool button with a hover card of the tool's facts and quick
 * controls. A press still runs the tool's action. The card is a non-modal
 * popover: opening it never moves focus or blocks the rest of the app, and its
 * body mounts (and subscribes to stores) only while it is open. Keyboard focus
 * on the button opens the card, ArrowLeft enters it, and Escape closes it back
 * to the button.
 */
export function RailPreviewButton(props: {
  tool: RailTool;
  id?: string | undefined;
  preview: ReactNode;
}) {
  const { tool, id, preview } = props;
  const group = use(RailCardGroupContext);
  if (!group) throw new Error("RailPreviewButton must render inside RailPreviewGroup");
  const buttonRef = useRef<HTMLButtonElement>(null);
  // Escape from inside the card returns focus to the button without reopening.
  const returningFocusRef = useRef(false);
  const pointerInsideCardRef = useRef(false);
  const suppressCleanupRef = useRef<(() => void) | null>(null);
  const cardId = useId();
  const open = group.openId === tool.id;
  const Icon = tool.icon;

  const cardElement = () => document.getElementById(cardId);
  // React Aria's FocusScope restores focus to its recorded nodeToRestore in a
  // rAF on unmount. Suppress that automatic restore when dismissing via a card
  // action or outside click so it cannot reopen the card or steal focus.
  const suppressFocusRestoreOnce = () => {
    suppressCleanupRef.current?.();
    let active = true;
    let raf1 = 0;
    let raf2 = 0;
    const cleanup = () => {
      if (!active) return;
      active = false;
      document.removeEventListener("react-aria-focus-scope-restore", handleRestore, true);
      window.cancelAnimationFrame(raf1);
      window.cancelAnimationFrame(raf2);
      if (suppressCleanupRef.current === cleanup) suppressCleanupRef.current = null;
    };
    const handleRestore = (event: Event) => {
      event.preventDefault();
      cleanup();
    };
    document.addEventListener("react-aria-focus-scope-restore", handleRestore, true);
    raf1 = window.requestAnimationFrame(() => {
      raf2 = window.requestAnimationFrame(cleanup);
    });
    suppressCleanupRef.current = cleanup;
  };
  useEffect(() => () => suppressCleanupRef.current?.(), []);

  const closeToButton = () => {
    group.close();
    returningFocusRef.current = true;
    buttonRef.current?.focus({ preventScroll: true });
    returningFocusRef.current = false;
  };
  const closeFromCard = () => {
    suppressFocusRestoreOnce();
    group.close();
  };

  useEffect(() => {
    if (!open) {
      pointerInsideCardRef.current = false;
      return;
    }
    // Popover isNonModal disables React Aria's useInteractOutside and ignores
    // null relatedTarget blurs; close explicitly when clicking outside both
    // the card and its rail trigger button.
    const handleOutsidePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (cardElement()?.contains(target) || buttonRef.current?.contains(target)) return;
      suppressFocusRestoreOnce();
      group.close();
    };
    // FocusScope attaches its Tab capture listener on document, so intercept
    // boundary Tab/Shift+Tab on window capture before FocusScope wraps focus.
    const handleCardTab = (event: KeyboardEvent) => {
      if (event.key !== "Tab" || event.altKey || event.ctrlKey || event.metaKey) return;
      const card = cardElement();
      const active = document.activeElement;
      if (!card || !active || !card.contains(active)) return;
      const tabbable = getTabbableElements(card);
      if (event.shiftKey) {
        if (tabbable.length === 0 || active === tabbable[0]) {
          event.preventDefault();
          event.stopPropagation();
          closeToButton();
        }
        return;
      }
      if (tabbable.length === 0 || active === tabbable.at(-1)) {
        event.preventDefault();
        event.stopPropagation();
        const next = findNextTabbableAfter(buttonRef.current, card);
        if (next) {
          suppressFocusRestoreOnce();
          group.close();
          next.focus();
        } else {
          closeToButton();
        }
      }
    };
    document.addEventListener("pointerdown", handleOutsidePointerDown, true);
    window.addEventListener("keydown", handleCardTab, true);
    return () => {
      document.removeEventListener("pointerdown", handleOutsidePointerDown, true);
      window.removeEventListener("keydown", handleCardTab, true);
    };
  });

  const hoverHandlers = useMouseHoverHandlers(() => group.hoverTrigger(tool.id));
  const onKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (!open) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      group.close();
      return;
    }
    if (event.key === "ArrowLeft") {
      const first = getTabbableElements(cardElement())[0];
      if (!first) return;
      event.preventDefault();
      first.focus();
    }
  };
  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        id={id}
        aria-label={tool.label}
        {...(tool.disabled ? { "aria-disabled": true as const } : { "aria-pressed": tool.active })}
        aria-haspopup="dialog"
        aria-expanded={open}
        {...(open ? { "aria-controls": cardId } : {})}
        className={`flex size-7 items-center justify-center rounded-3xl transition-colors ${
          tool.disabled ? toolDisabledClass : tool.active ? toolActiveClass : toolIdleClass
        }`}
        onClick={() => {
          if (tool.disabled) return;
          if (open) {
            suppressFocusRestoreOnce();
            group.close();
          }
          tool.activate();
        }}
        {...hoverHandlers}
        onPointerLeave={group.leave}
        onMouseLeave={group.leave}
        onFocus={() => {
          if (!returningFocusRef.current) group.openNow(tool.id);
        }}
        onBlur={(event) => {
          const next = event.relatedTarget;
          if (next instanceof Node && cardElement()?.contains(next)) return;
          if (open) group.close();
        }}
        onKeyDown={onKeyDown}
      >
        <Icon className="size-3.5" />
      </button>
      <Popover
        triggerRef={buttonRef}
        isOpen={open}
        onOpenChange={(next) => {
          // Blur out of the card (or a scroll that moves the button) asks to
          // close; the open side is driven by hover and focus only.
          if (!next && open) group.close();
        }}
        isNonModal
        placement="left"
        offset={RAIL_PREVIEW_OFFSET}
        shouldCloseOnInteractOutside={(element) => !buttonRef.current?.contains(element)}
        // The card keeps the preview tooltip's surface: same fill, radius,
        // shadow, and fade.
        className="tooltip p-0 text-xs"
      >
        {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- hover keeps the card open across the gap from its button; Escape and boundary Tab manage focus on the dialog */}
        <div
          id={cardId}
          role="dialog"
          aria-label={tool.label}
          data-rail-card-group={group.groupId}
          className="px-3 py-2"
          onMouseEnter={() => {
            pointerInsideCardRef.current = true;
            group.enterCard();
          }}
          onMouseLeave={() => {
            pointerInsideCardRef.current = false;
            group.leave();
          }}
          onBlur={(event) => {
            const next = event.relatedTarget;
            if (
              next instanceof Node &&
              (cardElement()?.contains(next) || buttonRef.current?.contains(next))
            ) {
              return;
            }
            if (next === null && pointerInsideCardRef.current) return;
            if (next === null) suppressFocusRestoreOnce();
            group.close();
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              closeToButton();
            }
          }}
        >
          <RailCardCloseContext value={closeFromCard}>{preview}</RailCardCloseContext>
        </div>
      </Popover>
    </>
  );
}
