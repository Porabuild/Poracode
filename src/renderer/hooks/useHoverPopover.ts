import { useEffect, useRef, useState } from "react";

const DEFAULT_HOVER_OPEN_DELAY_MS = 150;
const DEFAULT_HOVER_CLOSE_DELAY_MS = 150;

function clearTimerRef(ref: { current: ReturnType<typeof setTimeout> | null }): void {
  if (ref.current !== null) {
    clearTimeout(ref.current);
    ref.current = null;
  }
}

/**
 * Hover-intent open/close state for non-modal popovers that also support
 * explicit click/keyboard toggle. Only a hover-opened popover auto-closes on
 * pointer leave; an explicitly opened popover stays open until outside press,
 * Escape, or trigger toggle.
 */
export function useHoverPopover(options?: { openDelayMs?: number; closeDelayMs?: number }) {
  const openDelayMs = options?.openDelayMs ?? DEFAULT_HOVER_OPEN_DELAY_MS;
  const closeDelayMs = options?.closeDelayMs ?? DEFAULT_HOVER_CLOSE_DELAY_MS;
  const [isOpen, setIsOpen] = useState(false);
  const [openedByHover, setOpenedByHover] = useState(false);
  const hoverOwnedRef = useRef(false);
  const openTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimers = () => {
    clearTimerRef(openTimerRef);
    clearTimerRef(closeTimerRef);
  };

  useEffect(
    () => () => {
      clearTimerRef(openTimerRef);
      clearTimerRef(closeTimerRef);
    },
    [],
  );

  const handleMouseEnterTrigger = () => {
    clearTimerRef(closeTimerRef);
    if (isOpen || openTimerRef.current !== null) return;
    openTimerRef.current = setTimeout(() => {
      openTimerRef.current = null;
      hoverOwnedRef.current = true;
      setOpenedByHover(true);
      setIsOpen(true);
    }, openDelayMs);
  };

  const handleMouseLeave = () => {
    clearTimers();
    if (!hoverOwnedRef.current) return;
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      if (!hoverOwnedRef.current) return;
      hoverOwnedRef.current = false;
      setOpenedByHover(false);
      setIsOpen(false);
    }, closeDelayMs);
  };

  const handleMouseEnterContent = () => {
    clearTimerRef(closeTimerRef);
  };

  const handleOpenChange = (nextOpen: boolean) => {
    clearTimers();
    hoverOwnedRef.current = false;
    setOpenedByHover(false);
    setIsOpen(nextOpen);
  };

  return {
    isOpen,
    openedByHover,
    handleOpenChange,
    handleMouseEnterTrigger,
    handleMouseLeave,
    handleMouseEnterContent,
  };
}
