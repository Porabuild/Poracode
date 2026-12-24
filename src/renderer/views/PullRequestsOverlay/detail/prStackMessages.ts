import { msg } from "@lingui/core/macro";
import type { MessageDescriptor } from "@lingui/core";
import type { PrStackMergeBlocker } from "@/shared/prStacks";

/** Why a stack cannot merge; blockers without an entry need no explanation. */
export const STACK_MERGE_BLOCKER_MESSAGES: Partial<Record<PrStackMergeBlocker, MessageDescriptor>> =
  {
    "draft-layers": msg`Lower layers include a draft PR.`,
    "closed-layers": msg`Lower layers include a closed PR.`,
    "missing-revisions": msg`Refresh to load head commits before merging the stack.`,
  };
