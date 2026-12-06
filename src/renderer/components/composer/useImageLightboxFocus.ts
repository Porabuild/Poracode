import { useLayoutEffect, useRef } from "react";

const FOCUSABLE_SELECTOR = [
  "button:not(:disabled)",
  "a[href]",
  "input:not(:disabled)",
  "select:not(:disabled)",
  "textarea:not(:disabled)",
  "video[controls]",
  '[tabindex]:not([tabindex="-1"])',
].join(",");

/**
 * Keeps Tab and Shift+Tab inside the dialog. Focus that already sits in the
 * middle of the dialog moves natively; the ends wrap, and focus that escaped
 * the dialog (a click on the backdrop) or sits on a control that has since been
 * disabled returns to the first or last control.
 */
export function trapDialogTab(event: KeyboardEvent, dialog: HTMLElement | null): void {
  if (event.key !== "Tab" || !dialog) return;
  const focusable = [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)];
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (!first || !last) {
    event.preventDefault();
    return;
  }
  const active = document.activeElement;
  const position = active instanceof HTMLElement ? focusable.indexOf(active) : -1;
  if (event.shiftKey) {
    if (position <= 0) {
      event.preventDefault();
      last.focus();
    }
  } else if (position === -1 || position === focusable.length - 1) {
    event.preventDefault();
    first.focus();
  }
}

/**
 * Focus ownership of the lightbox dialog: the close button takes focus when it
 * opens, and the element that held focus before returns to it when it closes.
 */
export function useImageLightboxFocus(open: boolean) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    if (!open) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeRef.current?.focus({ preventScroll: true });
    return () => {
      if (previous && previous !== document.body && previous.isConnected) {
        previous.focus({ preventScroll: true });
      }
    };
  }, [open]);

  return { dialogRef, closeRef };
}
