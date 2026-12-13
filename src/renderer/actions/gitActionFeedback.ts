import {
  gitReviewActionStoreKey,
  useGitReviewActionStore,
  type GitActionPhase,
  type GitReviewActionState,
} from "@/renderer/state/gitReviewActionStore";

/**
 * True while any git operation holds this scope's review-panel lease; a new
 * sidebar or card command is refused until it ends.
 */
export function isGitActionLeaseHeld(state: GitReviewActionState | undefined): boolean {
  return Boolean(
    state &&
    (state.actionPhase ||
      state.isSyncing ||
      state.isMerging ||
      state.isPullingFromSource ||
      state.isCommitting ||
      state.isAbortingMerge ||
      state.isFinishingMerge ||
      state.isCreatingPr),
  );
}

/** Sidebar commands share the review panel's operation lease and visible feedback. */
export function runGitActionWithFeedback(input: {
  projectId: string;
  worktreePath?: string;
  flag: "isSyncing" | "isMerging" | "isPullingFromSource";
  phase?: GitActionPhase;
  run: () => Promise<unknown>;
}): void {
  const key = gitReviewActionStoreKey(input.projectId, input.worktreePath);
  const store = useGitReviewActionStore.getState();
  if (isGitActionLeaseHeld(store.panels[key])) return;
  store.patch(key, { [input.flag]: true, ...(input.phase ? { actionPhase: input.phase } : {}) });
  void Promise.resolve()
    .then(input.run)
    .finally(() => {
      store.patch(key, { [input.flag]: false });
      if (input.phase) store.clearActionPhase(key, input.phase);
    })
    .catch(() => {});
}
