import { useState } from "react";
import type { PrMergeMethod } from "@/shared/contracts";
import { usePrMergeReadiness } from "@/renderer/hooks/usePrMergeReadiness";
import { usePrDetailScope } from "../prDetailScope";

export const MERGE_METHODS = ["squash", "merge", "rebase"] as const;

/**
 * Merge state shared by the desktop split button and the compact bottom-bar
 * action: which method is being confirmed, the admin bypass switch, and whether
 * merging is allowed right now. The confirmation belongs to the head the reviewer
 * saw: if the head moves while it is open, it closes instead of merging something
 * they did not look at.
 */
export function usePrMergeFlow() {
  const scope = usePrDetailScope();
  const { actions } = scope;
  const readiness = usePrMergeReadiness(scope.prKey, scope.cacheKey, scope.projectId);
  const [pending, setPending] = useState<{
    method: PrMergeMethod;
    head: string | undefined;
    enqueue?: boolean;
  } | null>(null);
  const [bypass, setBypass] = useState(false);
  const method = pending !== null && pending.head === scope.headSha ? pending.method : null;
  const {
    mergeMethods,
    preferredMethod,
    isBlocked,
    isInMergeQueue,
    isMergeQueueEnabled,
    capabilities,
  } = readiness;
  const supportsMergeQueue = capabilities?.mergeQueue === true;
  const busy = actions.prLoading || scope.readOnly;
  const enqueueDisabled = busy || readiness.isEnqueueBlocked;
  const disabled = busy || mergeMethods.length === 0 || (isBlocked && !bypass);
  // The bypass switch lives inside the confirmation, so a blocked-but-bypassable
  // merge must still let the user open it.
  const triggerDisabled = busy || mergeMethods.length === 0 || (isBlocked && !readiness.canBypass);
  const selected = method ?? preferredMethod;
  /** Merging goes through the queue unless an admin bypasses it. */
  const usesQueue = isMergeQueueEnabled && supportsMergeQueue;
  const willEnqueue =
    supportsMergeQueue && !bypass && (usesQueue || (method !== null && pending?.enqueue === true));

  function dismiss() {
    setPending(null);
    setBypass(false);
  }
  return {
    readiness,
    /** The method awaiting confirmation; `null` while no confirmation is open. */
    method,
    selected,
    bypass,
    setBypass,
    busy,
    enqueueDisabled,
    disabled,
    triggerDisabled,
    isInMergeQueue,
    usesQueue,
    willEnqueue,
    supportsMergeQueue,
    queueing: actions.pendingAction === "enqueue" || actions.pendingAction === "dequeue",
    merging: actions.pendingAction === "merge",
    dequeue: () => {
      dismiss();
      void actions.handleDequeuePr();
    },
    ask: (next: PrMergeMethod) => {
      setPending({ method: next, head: scope.headSha });
      // A method only applies outside the queue, so naming one there means bypassing it.
      setBypass(usesQueue && readiness.canBypass);
    },
    askEnqueue: () => {
      setPending({ method: preferredMethod, head: scope.headSha, enqueue: true });
      setBypass(false);
    },
    dismiss,
    confirm: () => {
      const admin = bypass;
      const enqueue = willEnqueue;
      dismiss();
      if (enqueue) {
        void actions.handleEnqueuePr();
      } else {
        void actions.handleMergePr(selected, admin);
      }
    },
  };
}

export type PrMergeFlow = ReturnType<typeof usePrMergeFlow>;
