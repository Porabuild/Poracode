import { useEffect, useEffectEvent } from "react";
import { useReadableRuntimeHistory } from "@/renderer/state/runtimeHistoryPaging";
import { ensureThreadHistoryIndexLoaded } from "@/renderer/state/threadHistoryIndex";
import { useFocusedThreadId } from "./uiSelectors";

/**
 * Prime the focused thread's history index as soon as it takes focus. The
 * composer dock bubbles count settled agent runs from the merged runtime
 * view, which only sees pre-window history once the index is loaded — and
 * the index otherwise waits for the Docks panel to open, a chicken-and-egg
 * that hides the bubble for threads whose runs all predate the window.
 *
 * Focus often comes first: a thread's history position arrives with its data,
 * and a later install (a reconnect) discards the index built from the previous
 * one. So this also primes whenever the focused thread's readable history
 * changes. The loader dedupes, so repeat focuses are no-ops; background threads
 * never trigger it, and a failed load waits for the next focus or a retry.
 */
export function usePrimeThreadHistoryIndex(): void {
  const threadId = useFocusedThreadId();
  const readableHistory = useReadableRuntimeHistory(threadId);
  // The history is only the signal to prime again; the loader reads it itself.
  const prime = useEffectEvent((id: string | null, _readableHistory: object | null) => {
    if (id !== null) ensureThreadHistoryIndexLoaded(id);
  });
  useEffect(() => {
    prime(threadId, readableHistory);
  }, [threadId, readableHistory]);
}
