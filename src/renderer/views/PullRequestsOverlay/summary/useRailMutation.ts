import { useState } from "react";
import { toast } from "@heroui/react";
import type { PrDetails } from "@/shared/contracts";
import { friendlyError } from "@/shared/messages";
import { useGitStore } from "@/renderer/state/gitStore";
import { scopedReviewClient } from "@/renderer/utils/forgeReviews";
import { usePrDetailScope } from "../detail/prDetailScope";

type ScopedClient = ReturnType<typeof scopedReviewClient>;

/**
 * Runs one account-scoped write for the side rail (reviewers, labels). It is
 * refused while the review is read-only or another write is in flight, shows the
 * host's error as a toast, and reloads the review after a success. `optimistic`
 * patches the cached review before the call so the rail changes at once; a failure
 * restores the previous copy unless something newer replaced it meanwhile, and the
 * reload after a success replaces the patch with the host's authoritative copy.
 */
export function useRailMutation() {
  const scope = usePrDetailScope();
  const [pending, setPending] = useState(false);
  const { scoped } = scope;

  async function run(
    call: (client: ScopedClient) => Promise<unknown>,
    optimistic?: (details: PrDetails) => PrDetails,
    revert?: (current: PrDetails, before: PrDetails) => PrDetails,
  ): Promise<boolean> {
    if (!scoped || scope.readOnly || pending) return false;
    setPending(true);
    const { cacheKey } = scope;
    const before = useGitStore.getState().prDetails[cacheKey];
    let patched: PrDetails | undefined;
    if (optimistic && before) {
      patched = optimistic(before);
      useGitStore.getState().setPrDetails(cacheKey, patched);
      patched = useGitStore.getState().prDetails[cacheKey];
    }
    try {
      await call(scopedReviewClient(scoped));
      scope.reload();
      return true;
    } catch (error) {
      const current = useGitStore.getState().prDetails[cacheKey];
      if (before && patched && current) {
        if (current === patched) {
          useGitStore.getState().setPrDetails(cacheKey, before);
        } else if (revert) {
          useGitStore.getState().setPrDetails(cacheKey, revert(current, before));
        }
      }
      toast.danger(friendlyError(error));
      return false;
    } finally {
      setPending(false);
    }
  }

  return { pending, run };
}
