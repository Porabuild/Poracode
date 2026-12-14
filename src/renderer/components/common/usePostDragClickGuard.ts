import { useEffect, useRef } from "react";

/**
 * Suppresses the synthetic click that can follow a finished pointer drag on a
 * clickable drag activator without blocking subsequent keyboard/pointer clicks.
 */
export function usePostDragClickGuard(isDragging: boolean) {
  const wasDraggingRef = useRef(false);
  useEffect(() => {
    if (isDragging) {
      wasDraggingRef.current = true;
      return;
    }
    if (!wasDraggingRef.current) return;
    const timer = window.setTimeout(() => {
      wasDraggingRef.current = false;
    }, 0);
    return () => window.clearTimeout(timer);
  }, [isDragging]);

  return {
    onPointerDown: () => {
      wasDraggingRef.current = false;
    },
    consumeWasDragging: () => {
      if (!wasDraggingRef.current) return false;
      wasDraggingRef.current = false;
      return true;
    },
  };
}
