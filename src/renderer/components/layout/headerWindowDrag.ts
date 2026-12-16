import { dismissOpenContextMenus } from "@/renderer/components/common/ContextMenu";
import { markEscapeEventForPopupDismissalOnly } from "./overlayEscapeStack";

export const WINDOW_DRAG_THRESHOLD_PX = 5;

export interface WindowDragHost {
  startWindowDrag?(): void;
  moveWindowDrag?(): void;
  endWindowDrag?(): void;
}

const OWN_DRAG_OR_EDITABLE_SELECTOR = [
  "input",
  "textarea",
  "select",
  '[contenteditable="true"]',
  '[contenteditable=""]',
  '[role="textbox"]',
  '[role="slider"]',
  "[data-poracode-own-drag]",
  "[data-poracode-thread-drag-target]",
  "[data-poracode-thread-drag-handle]",
  '[aria-roledescription="draggable"]',
  '[draggable="true"]',
  ".poracode-resize-handle",
  ".poracode-resize-handle-horizontal",
].join(", ");

const OPEN_POPUP_DISMISS_SELECTOR = [
  '[role="menu"]',
  '[role="listbox"]',
  ".popover",
  ".dropdown__popover",
  ".select__popover",
  ".autocomplete__popover",
  ".combo-box__popover",
  ".poracode-popover-surface",
].join(", ");

function dispatchPopupOnlyEscape(target: EventTarget): void {
  const escapeEvent = new KeyboardEvent("keydown", {
    key: "Escape",
    bubbles: true,
    cancelable: true,
  });
  markEscapeEventForPopupDismissalOnly(escapeEvent);
  target.dispatchEvent(escapeEvent);
}

function dismissOpenPopupsWithoutClosingOverlays(downTarget: Element): void {
  dismissOpenContextMenus();
  const openPopups = Array.from(
    document.querySelectorAll<HTMLElement>(OPEN_POPUP_DISMISS_SELECTOR),
  );
  const hasExpandedTrigger =
    downTarget.closest('[aria-expanded="true"], [data-expanded="true"]') !== null;
  if (openPopups.length === 0 && !hasExpandedTrigger) return;

  // Dispatch on leaf-most open popup nodes so non-modal and unfocused portaled overlays receive Escape.
  const leafPopups = openPopups.filter(
    (el) => !openPopups.some((other) => other !== el && el.contains(other)),
  );
  for (const popup of leafPopups) {
    dispatchPopupOnlyEscape(popup);
  }
  if (hasExpandedTrigger && leafPopups.length === 0) {
    const activeEl = document.activeElement;
    dispatchPopupOnlyEscape(activeEl instanceof HTMLElement ? activeEl : document);
  }
}

const POPUP_SELECTOR = [
  '[role="menu"]',
  '[role="menuitem"]',
  '[role="listbox"]',
  '[role="option"]',
  '[role="dialog"]',
  ".popover",
  ".dropdown__popover",
  ".poracode-popover-surface",
].join(", ");

const TOP_ROW_DRAG_HEADER_SELECTOR = [
  ".poracode-content-over-drag-region--drag",
  "[data-pane-top-row] .poracode-thread-pane-header:not([data-renaming])",
  "[data-pane-top-row] [data-draft-compact-header]",
  "[data-pane-top-row] [data-placeholder-header]",
  ".poracode-top-row-drag",
].join(", ");

export function isInWindowDragHeader(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (document.documentElement.hasAttribute("data-compact-layout")) return false;
  if (target.closest(POPUP_SELECTOR)) return false;
  if (target.closest('[data-aside-orientation="horizontal"]')) return false;
  if (target.closest(OWN_DRAG_OR_EDITABLE_SELECTOR)) return false;
  if (target.closest(".poracode-overlay-header:not(.poracode-overlay-header--no-drag)")) {
    return true;
  }
  if (target.closest("[data-overlay-surface]")) return false;
  return target.closest(TOP_ROW_DRAG_HEADER_SELECTOR) !== null;
}

interface DragCandidate {
  pointerId: number | undefined;
  startScreenX: number;
  startScreenY: number;
  downTarget: Element;
  active: boolean;
  rafId: number | null;
}

/**
 * Enables dragging the Electron desktop window from interactive header controls
 * (such as buttons and menus) once pointer travel crosses the click threshold,
 * while leaving clicks, right-clicks, and elements with their own drag logic
 * intact.
 */
export function installHeaderWindowDrag(host: WindowDragHost): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return () => {};
  }
  if (!host.startWindowDrag || !host.moveWindowDrag || !host.endWindowDrag) {
    return () => {};
  }

  let candidate: DragCandidate | null = null;
  let clearClickTimer: number | null = null;
  let clickSuppressorInstalled = false;
  let dispatchingSyntheticCancel = false;

  const suppressNextClick = (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
  };

  const removeClickSuppressor = () => {
    if (clearClickTimer !== null) {
      window.clearTimeout(clearClickTimer);
      clearClickTimer = null;
    }
    if (clickSuppressorInstalled) {
      clickSuppressorInstalled = false;
      window.removeEventListener("click", suppressNextClick, true);
    }
  };

  const installClickSuppressor = () => {
    if (clearClickTimer !== null) {
      window.clearTimeout(clearClickTimer);
      clearClickTimer = null;
    }
    if (!clickSuppressorInstalled) {
      clickSuppressorInstalled = true;
      window.addEventListener("click", suppressNextClick, true);
    }
  };

  const scheduleRemoveClickSuppressor = () => {
    if (clearClickTimer !== null) {
      window.clearTimeout(clearClickTimer);
    }
    clearClickTimer = window.setTimeout(() => {
      clearClickTimer = null;
      removeClickSuppressor();
    }, 0);
  };

  const cancelScheduledMove = (session: DragCandidate) => {
    if (session.rafId !== null) {
      window.cancelAnimationFrame(session.rafId);
      session.rafId = null;
    }
  };

  const releaseTracking = () => {
    window.removeEventListener("pointermove", onPointerMove, true);
    window.removeEventListener("pointerup", onPointerEnd, true);
    window.removeEventListener("pointercancel", onPointerEnd, true);
    window.removeEventListener("blur", onWindowBlur);
  };

  const finishSession = (fromPointerUp: boolean) => {
    const current = candidate;
    if (!current) return;
    candidate = null;
    cancelScheduledMove(current);
    releaseTracking();

    if (current.active) {
      if (typeof current.pointerId === "number") {
        try {
          document.documentElement.releasePointerCapture?.(current.pointerId);
        } catch {
          // Capture may already have been released on blur/disconnect.
        }
      }
      delete document.documentElement.dataset.poracodeWindowDrag;
      host.endWindowDrag?.();
      if (fromPointerUp) {
        scheduleRemoveClickSuppressor();
      } else {
        removeClickSuppressor();
      }
    }
  };

  const matchesPointer = (event: PointerEvent, current: DragCandidate) =>
    current.pointerId === undefined ||
    event.pointerId === undefined ||
    event.pointerId === current.pointerId;

  const activateDrag = (current: DragCandidate) => {
    current.active = true;
    document.documentElement.dataset.poracodeWindowDrag = "true";
    installClickSuppressor();

    if (current.downTarget.isConnected) {
      try {
        dispatchingSyntheticCancel = true;
        current.downTarget.dispatchEvent(
          new PointerEvent("pointercancel", {
            bubbles: true,
            cancelable: false,
            ...(typeof current.pointerId === "number" ? { pointerId: current.pointerId } : {}),
            pointerType: "mouse",
          }),
        );
      } catch {
        // Fallback when synthetic PointerEvent constructor is unavailable.
      } finally {
        dispatchingSyntheticCancel = false;
      }
    }

    dismissOpenPopupsWithoutClosingOverlays(current.downTarget);

    if (typeof current.pointerId === "number") {
      try {
        document.documentElement.setPointerCapture?.(current.pointerId);
      } catch {
        // Ignore if pointer is no longer active.
      }
    }

    host.startWindowDrag?.();
    host.moveWindowDrag?.();
  };

  function onPointerMove(event: PointerEvent) {
    const current = candidate;
    if (!current || !matchesPointer(event, current)) return;
    if (typeof event.buttons === "number" && (event.buttons & 1) === 0) {
      finishSession(false);
      return;
    }
    if (!current.active) {
      const dx = event.screenX - current.startScreenX;
      const dy = event.screenY - current.startScreenY;
      if (Math.hypot(dx, dy) < WINDOW_DRAG_THRESHOLD_PX) return;
      activateDrag(current);
      return;
    }
    if (current.rafId !== null) return;
    current.rafId = window.requestAnimationFrame(() => {
      current.rafId = null;
      if (candidate === current && current.active) {
        host.moveWindowDrag?.();
      }
    });
  }

  function onPointerEnd(event: PointerEvent) {
    if (dispatchingSyntheticCancel) return;
    const current = candidate;
    if (!current || !matchesPointer(event, current)) return;
    const wasActive = current.active;
    const isUp = event.type === "pointerup";
    if (wasActive && isUp) {
      event.preventDefault();
      event.stopPropagation();
    }
    finishSession(isUp);
  }

  function onWindowBlur() {
    finishSession(false);
  }

  function onPointerDown(event: PointerEvent) {
    if (event.defaultPrevented) return;
    if (event.isPrimary === false) return;
    if (event.button !== 0) return;
    if (event.pointerType && event.pointerType !== "mouse") return;
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (!isInWindowDragHeader(event.target)) return;

    removeClickSuppressor();
    finishSession(false);

    candidate = {
      pointerId: typeof event.pointerId === "number" ? event.pointerId : undefined,
      startScreenX: event.screenX,
      startScreenY: event.screenY,
      downTarget: event.target as Element,
      active: false,
      rafId: null,
    };

    window.addEventListener("pointermove", onPointerMove, true);
    window.addEventListener("pointerup", onPointerEnd, true);
    window.addEventListener("pointercancel", onPointerEnd, true);
    window.addEventListener("blur", onWindowBlur);
  }

  window.addEventListener("pointerdown", onPointerDown, true);

  return () => {
    window.removeEventListener("pointerdown", onPointerDown, true);
    finishSession(false);
    removeClickSuppressor();
  };
}
