import { useEffect, useState, type RefObject } from "react";

/**
 * Whether `ref`'s element scrolls horizontally, tracked while `enabled`.
 * Measures only inside ResizeObserver callbacks (after layout), so mounting
 * many observed elements forces no synchronous layout. Watching the direct
 * children catches content growth (streaming text, a highlighted block
 * replacing its plain fallback) that leaves the element's own box unchanged.
 */
export function useHorizontalOverflow(
  ref: RefObject<HTMLElement | null>,
  enabled: boolean,
): boolean {
  const [overflows, setOverflows] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (!enabled || !element) return;
    const measure = () => {
      const next = element.scrollWidth > element.clientWidth + 1;
      setOverflows((previous) => (previous === next ? previous : next));
    };
    const resize = new ResizeObserver(measure);
    const observeBoxes = () => {
      resize.disconnect();
      resize.observe(element);
      for (const child of element.children) resize.observe(child);
    };
    observeBoxes();
    const children = new MutationObserver(observeBoxes);
    children.observe(element, { childList: true });
    return () => {
      resize.disconnect();
      children.disconnect();
    };
  }, [ref, enabled]);
  return enabled && overflows;
}
