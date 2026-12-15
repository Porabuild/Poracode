import { useEffect, useEffectEvent, useState } from "react";
import type { DiffFile } from "@git-diff-view/react";

/** Delay before showing the loading spinner so fast local diffs open in one step without flashing. */
export const LOADING_INDICATOR_DELAY_MS = 150;

export type ExpandableDiffBody =
  | { kind: "loading" }
  | { kind: "too-large"; pending: boolean }
  | { kind: "failed"; pending: boolean }
  | { kind: "empty" }
  | { kind: "diff"; diffFile: DiffFile };

/**
 * Shared async diff-loading lifecycle for expandable inline diff cards.
 * Keeps collapsed and fast-loading cards bodyless for the first 150ms, keeps
 * existing diffs or action banners steady during reloads/retries, and cancels
 * cleanly without poisoning future opens when collapsed mid-load.
 */
export function useExpandableDiffLoad(options: {
  isExpanded: boolean;
  exceedsAutoThreshold: boolean;
  forceLoadLarge?: boolean;
  fetchKey: string;
  load: (isCancelled: () => boolean) => Promise<DiffFile | null>;
}): { body: ExpandableDiffBody | null; retry: () => void } {
  const { isExpanded, exceedsAutoThreshold, forceLoadLarge = false, fetchKey, load } = options;
  const [retryKey, setRetryKey] = useState(0);
  const [settled, setSettled] = useState<{
    key: string;
    diffFile: DiffFile | null;
    failed: boolean;
  } | null>(null);
  const [retryingFailedKey, setRetryingFailedKey] = useState<string | null>(null);
  const [visibleLoaderKey, setVisibleLoaderKey] = useState<string | null>(null);

  const tooLarge = exceedsAutoThreshold && !forceLoadLarge;
  const effectiveKey = `${fetchKey}|${retryKey}`;
  const isSettled = settled?.key === effectiveKey;
  const shouldLoad = isExpanded && !tooLarge && !isSettled;
  const diffFile = settled?.diffFile ?? null;

  if (tooLarge && settled !== null) {
    setSettled(null);
  }
  if (
    retryingFailedKey !== null &&
    (!isExpanded || !retryingFailedKey.startsWith(`${fetchKey}|`))
  ) {
    setRetryingFailedKey(null);
  }

  const pendingTooLarge = shouldLoad && exceedsAutoThreshold && forceLoadLarge && diffFile === null;
  const pendingRetry =
    shouldLoad &&
    settled?.failed === true &&
    retryingFailedKey !== null &&
    settled.key === retryingFailedKey &&
    settled.key.startsWith(`${fetchKey}|`);
  const awaitingBodylessLoad = shouldLoad && diffFile === null && !pendingTooLarge && !pendingRetry;
  const spinnerPendingKey = awaitingBodylessLoad ? effectiveKey : null;

  if (visibleLoaderKey !== null && visibleLoaderKey !== spinnerPendingKey) {
    setVisibleLoaderKey(null);
  }

  const runLoad = useEffectEvent(load);

  useEffect(() => {
    if (!shouldLoad) return;
    let cancelled = false;

    void runLoad(() => cancelled).then(
      (nextDiffFile) => {
        if (cancelled) return;
        setSettled({ key: effectiveKey, diffFile: nextDiffFile, failed: false });
        setRetryingFailedKey(null);
      },
      () => {
        if (cancelled) return;
        setSettled({ key: effectiveKey, diffFile: null, failed: true });
        setRetryingFailedKey(null);
      },
    );

    return () => {
      cancelled = true;
    };
  }, [shouldLoad, effectiveKey]);

  useEffect(() => {
    if (spinnerPendingKey === null) return;
    const timer = setTimeout(() => {
      setVisibleLoaderKey(spinnerPendingKey);
    }, LOADING_INDICATOR_DELAY_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [spinnerPendingKey]);

  function retry() {
    if (settled?.failed) {
      setRetryingFailedKey(settled.key);
    }
    setRetryKey((k) => k + 1);
  }

  let body: ExpandableDiffBody | null = null;
  if (isExpanded) {
    if (tooLarge) {
      body = { kind: "too-large", pending: false };
    } else if (pendingTooLarge) {
      body = { kind: "too-large", pending: true };
    } else if (pendingRetry) {
      body = { kind: "failed", pending: true };
    } else if (isSettled && settled.failed) {
      body = { kind: "failed", pending: false };
    } else if (diffFile !== null) {
      body = { kind: "diff", diffFile };
    } else if (isSettled) {
      body = { kind: "empty" };
    } else if (spinnerPendingKey !== null && visibleLoaderKey === spinnerPendingKey) {
      body = { kind: "loading" };
    }
  }

  return { body, retry };
}
