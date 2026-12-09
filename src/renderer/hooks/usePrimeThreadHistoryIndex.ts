import { useEffect } from "react";
import { ensureThreadHistoryIndexLoaded } from "@/renderer/state/threadHistoryIndex";
import { useFocusedThreadId } from "./uiSelectors";

/**
 * Prime the focused thread's history index as soon as it takes focus. The
 * composer dock bubbles count settled agent runs from the merged runtime
 * view, which only sees pre-window history once the index is loaded — and
 * the index otherwise waits for the Docks panel to open, a chicken-and-egg
 * that hides the bubble for threads whose runs all predate the window. The
 * loader dedupes, so repeat focuses are no-ops; background threads never
 * trigger it.
 */
export function usePrimeThreadHistoryIndex(): void {
  const threadId = useFocusedThreadId();
  useEffect(() => {
    if (threadId !== null) ensureThreadHistoryIndexLoaded(threadId);
  }, [threadId]);
}
