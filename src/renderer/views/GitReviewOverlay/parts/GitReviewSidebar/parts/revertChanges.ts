import { toast } from "@heroui/react";
import type { ProjectLocation } from "@/shared/contracts";
import { friendlyError } from "@/shared/messages";
import { readBridge } from "@/renderer/bridge";
import { useGitStore } from "@/renderer/state/gitStore";
import { reconcileStagingStatus } from "./reconcileStagingStatus";

/**
 * Discard unstaged changes without waiting on the host. The rows leave the
 * store immediately, so the UI feels the same on a remote host as on a local
 * one; the bridge call and a coalesced status fetch then reconcile with git's
 * real state. On failure the error is shown and a full refresh restores the
 * rows that were not reverted.
 *
 * `filePath` omitted means "revert all unstaged changes". Without a `storeKey`
 * there is no cached status to update, so only the bridge call and refresh run.
 */
export async function revertChanges(params: {
  projectLocation: ProjectLocation;
  storeKey: string | undefined;
  isWorktree: boolean;
  filePath?: string;
  onRefresh: () => void;
}): Promise<void> {
  const { projectLocation, storeKey, isWorktree, filePath, onRefresh } = params;
  const readStatus = () => {
    if (!storeKey) return undefined;
    const state = useGitStore.getState();
    return isWorktree ? state.worktreeStatuses[storeKey] : state.statuses[storeKey];
  };
  const previous = readStatus();
  let painted: ReturnType<typeof readStatus>;
  if (storeKey) {
    const store = useGitStore.getState();
    if (filePath === undefined) store.optimisticRevertAll(storeKey, isWorktree);
    else store.optimisticRevertFile(storeKey, filePath, isWorktree);
    painted = readStatus();
  }
  const request =
    filePath === undefined
      ? readBridge().gitRevertAll({ projectLocation })
      : readBridge().gitRevert({ projectLocation, filePath });
  await request.then(
    () =>
      storeKey ? reconcileStagingStatus({ projectLocation, storeKey, isWorktree }) : onRefresh(),
    (error: unknown) => {
      if (storeKey && previous && painted && readStatus() === painted) {
        const store = useGitStore.getState();
        if (isWorktree) store.setWorktreeStatus(storeKey, previous);
        else store.setStatus(storeKey, previous);
      }
      toast.danger(friendlyError(error));
      onRefresh();
    },
  );
}
