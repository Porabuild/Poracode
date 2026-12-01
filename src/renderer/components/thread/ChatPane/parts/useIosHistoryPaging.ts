import { useLayoutEffect, useRef, useState } from "react";
import { useAppStore } from "@/renderer/state/appStore";
import type { BeforeHistoryPrepend } from "@/renderer/state/chatRuntimePersister";
import {
  isRuntimeHistoryBoundaryCurrent,
  runtimeHistoryBoundary,
  type RuntimeHistoryBoundary,
} from "@/renderer/state/runtimeHistoryBoundary";
import { runtimeWindowPageCursor } from "@/renderer/state/runtimeHistoryPaging";
import type { HistoryStartReached } from "./underfilledHistory";

const LOADING_FEEDBACK_DELAY_MS = 400;

type HistoryFeedback = {
  threadId: string;
  boundary: RuntimeHistoryBoundary;
  generation: object;
  phase: "loading" | "retry";
};

/** Track the UI's scroll requests. Search jumps can page through the same store. */
export function useIosHistoryPaging(
  threadId: string,
  onStartReached: HistoryStartReached | undefined,
  waitForScrollIdle: BeforeHistoryPrepend,
) {
  const [feedback, setFeedback] = useState<HistoryFeedback | null>(null);
  const pending = useRef<{ threadId: string; promise: Promise<boolean>; timer: number } | null>(
    null,
  );
  const prefetched = useRef<{ generation: object; cursor: number } | null>(null);
  const enabled = onStartReached !== undefined;

  useLayoutEffect(() => {
    if (!enabled) return;
    return () => {
      if (pending.current?.threadId !== threadId) return;
      window.clearTimeout(pending.current.timer);
      pending.current = null;
    };
  }, [threadId, enabled]);

  function request() {
    if (!onStartReached) return;
    if (pending.current?.threadId === threadId) return pending.current.promise;
    if (runtimeWindowPageCursor(threadId) == null) return onStartReached(waitForScrollIdle);

    const boundary = runtimeHistoryBoundary(threadId);
    const generation = boundary.generation;
    const result = onStartReached(waitForScrollIdle);
    if (!result) return;

    const currentBoundary = () => isRuntimeHistoryBoundaryCurrent(threadId, boundary, generation);
    const timer = window.setTimeout(() => {
      if (currentBoundary()) setFeedback({ threadId, boundary, generation, phase: "loading" });
    }, LOADING_FEEDBACK_DELAY_MS);
    const settle = (loaded: boolean) => {
      if (pending.current?.promise !== promise) return loaded;
      window.clearTimeout(timer);
      pending.current = null;
      setFeedback(
        !loaded && currentBoundary() && runtimeWindowPageCursor(threadId) != null
          ? { threadId, boundary, generation, phase: "retry" }
          : null,
      );
      return loaded;
    };
    const promise = result.then(settle, () => settle(false));
    pending.current = { threadId, promise, timer };
    if (phase === "retry") {
      // Hide the failed state for the new attempt while the loader delay runs.
      queueMicrotask(() => {
        if (pending.current?.promise === promise) setFeedback(null);
      });
    }
    return promise;
  }

  function prefetch() {
    if (
      !onStartReached ||
      pending.current?.threadId === threadId ||
      useAppStore.getState().runtimeHydrationStatus[threadId] !== undefined
    )
      return;
    const cursor = runtimeWindowPageCursor(threadId);
    if (cursor == null) return;
    const { generation } = runtimeHistoryBoundary(threadId);
    // One speculative attempt per boundary. The normal edge request can
    // retry a miss without retrying on every scroll event.
    if (prefetched.current?.generation === generation && prefetched.current.cursor === cursor)
      return;
    prefetched.current = { generation, cursor };
    void request();
  }

  const phase =
    feedback &&
    enabled &&
    feedback.threadId === threadId &&
    isRuntimeHistoryBoundaryCurrent(threadId, feedback.boundary, feedback.generation) &&
    runtimeWindowPageCursor(threadId) != null
      ? feedback.phase
      : null;
  return { request, prefetch, phase };
}
