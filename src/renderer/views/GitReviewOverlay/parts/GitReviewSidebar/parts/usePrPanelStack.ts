import { useEffect } from "react";
import type { ForgeRepository, ProjectLocation } from "@/shared/contracts";
import { useGitStore } from "@/renderer/state/gitStore";
import { reviewClient } from "@/renderer/utils/forgeReviews";

/** Loads the active pull request's stack; a failed read keeps the last known one. */
export function usePrPanelStack(input: {
  enabled: boolean;
  cacheKey: string | undefined;
  prNumber: number | undefined;
  headSha: string | undefined;
  baseBranch: string | undefined;
  source: ForgeRepository | undefined;
  projectLocation: ProjectLocation;
  /** Changes whenever the user asks for fresh data. */
  refreshKey: string;
}): void {
  const { enabled, cacheKey, prNumber, source, projectLocation } = input;
  const active = enabled && source?.capabilities.stacks === true;
  const requestKey = JSON.stringify([
    active,
    cacheKey,
    input.headSha,
    input.baseBranch,
    source?.host,
    source?.repository,
    projectLocation,
    input.refreshKey,
  ]);
  useEffect(() => {
    if (!active || !cacheKey || prNumber === undefined) return;
    let cancelled = false;
    void reviewClient(source)
      .stack({ projectLocation, prNumber })
      .then(({ stack }) => {
        if (!cancelled) useGitStore.getState().setPrStack(cacheKey, stack);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
    // `requestKey` folds in every input by value; object identities change on each poll.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestKey]);
}
