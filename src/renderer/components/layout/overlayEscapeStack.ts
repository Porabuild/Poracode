/**
 * Process-wide stack for overlay Escape handling. Only the topmost overlay
 * dismisses on a given Escape press, so the browser drawer floating above
 * Settings closes the drawer first and leaves Settings intact.
 *
 * Each overlay pushes a close handler on mount/open and pops it on
 * unmount/close. A single window-level capture listener routes the keypress
 * to the top of the stack. The listener is installed only while the stack is
 * non-empty so that Escape reaches terminals, editors, and inputs unimpeded
 * when no overlay is visible.
 */

/** Return `false` to decline consuming Escape so the focused control can handle it. */
type Handler = () => boolean | void;

const stack: Handler[] = [];
const popupOnlyEscapeEvents = new WeakSet<KeyboardEvent>();
let listenerInstalled = false;

/** Marks a synthetic Escape event as popup-dismissal-only so active overlays stay open. */
export function markEscapeEventForPopupDismissalOnly(event: KeyboardEvent): void {
  popupOnlyEscapeEvents.add(event);
}

function installListener(): void {
  if (listenerInstalled) return;
  window.addEventListener("keydown", onKeyDown, { capture: true });
  listenerInstalled = true;
}

function uninstallListener(): void {
  if (!listenerInstalled) return;
  window.removeEventListener("keydown", onKeyDown, { capture: true });
  listenerInstalled = false;
}

/**
 * Elements that must receive Escape presses directly even while an overlay is
 * visible — e.g. a terminal inside a login overlay, a Monaco editor inside the
 * file-editor overlay, an open mention popover, or nested accessible dialogs
 * and popup menus. Their own handlers must run before the enclosing overlay.
 * A widget may opt in with data-overlay-escape-owner when it consumes its own
 * cancellation and preserves the native default action during IME composition.
 */
const FOCUS_RETAINS_ESCAPE =
  '.xterm, .monaco-editor, .poracode-mention-input, [data-overlay-escape-owner], [role="dialog"], [role="alertdialog"], [data-rac][data-trigger]';

function onKeyDown(event: KeyboardEvent): void {
  if (
    event.key !== "Escape" ||
    event.isComposing ||
    event.keyCode === 229 ||
    popupOnlyEscapeEvents.has(event)
  ) {
    return;
  }

  const target = event.target instanceof Element ? event.target : null;
  if (target?.closest(FOCUS_RETAINS_ESCAPE)) return;

  const handler = stack[stack.length - 1];
  if (!handler) return;
  if (handler() === false) return;
  event.preventDefault();
  event.stopPropagation();
}

export function pushEscapeHandler(handler: Handler): () => void {
  stack.push(handler);
  installListener();
  return () => {
    const idx = stack.lastIndexOf(handler);
    if (idx >= 0) stack.splice(idx, 1);
    if (stack.length === 0) uninstallListener();
  };
}
