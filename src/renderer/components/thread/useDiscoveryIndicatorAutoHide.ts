import { useEffect, useEffectEvent, useRef, useState, type FocusEvent } from "react";

export const DISCOVERY_INDICATOR_AUTO_HIDE_MS = 5_000;
export const DISCOVERY_INDICATOR_EXIT_MS = 200;

const keyboardNavigating = () => document.documentElement.hasAttribute("data-keyboard-navigation");

/**
 * Auto-dismisses the background discovery pill: once enabled it waits 5s,
 * flags a short exit, then calls onDismiss. Pointer hover, or keyboard focus
 * during keyboard navigation, pauses it; leaving restarts the full delay.
 */
export function useDiscoveryIndicatorAutoHide(enabled: boolean, onDismiss: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const dismiss = useEffectEvent(onDismiss);
  // Keyboard navigation can begin after focus landed here (the discovery
  // screen returns focus to the pill after a mouse Hide), so re-check focus
  // at the deadline instead of trusting only the focus event.
  const holdForKeyboardFocus = useEffectEvent(() => {
    const hold = keyboardNavigating() && (ref.current?.contains(document.activeElement) ?? false);
    if (hold) setFocused(true);
    return hold;
  });
  const running = enabled && !hovered && !focused;

  useEffect(() => {
    if (!running) return;
    let dismissTimer: number | undefined;
    const exitTimer = window.setTimeout(() => {
      if (holdForKeyboardFocus()) return;
      setLeaving(true);
      // Scheduled from the exit itself so a stalled main thread still fades.
      dismissTimer = window.setTimeout(() => dismiss(), DISCOVERY_INDICATOR_EXIT_MS);
    }, DISCOVERY_INDICATOR_AUTO_HIDE_MS);
    return () => {
      window.clearTimeout(exitTimer);
      window.clearTimeout(dismissTimer);
      setLeaving(false);
    };
  }, [running]);

  return {
    ref,
    leaving,
    pauseProps: {
      onPointerEnter: () => setHovered(true),
      onPointerLeave: () => setHovered(false),
      onFocus: () => {
        if (keyboardNavigating()) setFocused(true);
      },
      onBlur: (event: FocusEvent<HTMLElement>) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(false);
      },
    },
  };
}
