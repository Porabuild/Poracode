import { useEffect, useEffectEvent } from "react";
import { pushEscapeHandler } from "@/renderer/components/layout/overlayEscapeStack";

/**
 * Escape on a Settings detail page returns to its list instead of closing
 * Settings. Focused fields and menus keep their own Escape, except the empty
 * sidebar search, which has nothing to clear.
 */
export function useSettingsEscapeBack(onBack: (() => void) | undefined): void {
  const handleEscape = useEffectEvent(() => {
    const active = document.activeElement;
    if (
      active instanceof Element &&
      active.closest(
        'input, textarea, select, [contenteditable="true"], [role="listbox"], [role="menu"]',
      )
    ) {
      const isEmptySidebarSearch =
        Boolean(active.closest('[data-poracode-find-scope="settings"]')) &&
        active instanceof HTMLInputElement &&
        active.value === "";
      if (!isEmptySidebarSearch) return false;
    }
    onBack?.();
    return true;
  });
  const enabled = onBack !== undefined;

  useEffect(() => {
    if (!enabled) return;
    return pushEscapeHandler(() => handleEscape());
  }, [enabled]);
}
