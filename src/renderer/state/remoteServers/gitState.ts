import { refreshWatchedFiles } from "../fileEditorStore";
import {
  applyGitStatePatch,
  emptyGitStateSnapshot,
  type GitStatePatch,
  type GitStateSnapshot,
} from "@/shared/gitState";
import { remoteProjectId } from "@/renderer/state/remoteProjection";
import { buildBranchNamePrKey, resolvePrKey } from "@/renderer/state/gitSelectors";
import { clearRemoteGitSummaries } from "./gitSummaries";
import {
  areBranchListsEqual,
  areGitStatusesEqual,
  arePrDataEqual,
  arePrDetailsEqual,
  areWorktreesEqual,
  useGitStore,
} from "@/renderer/state/gitStore";

const snapshots = new Map<string, GitStateSnapshot>();
const epochs = new Map<string, string>();

/**
 * Project the host's Git read model into the legacy store.
 *
 * Remote patches re-send the accumulated model, so writing every entry on each
 * frame would let an unchanged (and possibly older) host row overwrite a newer
 * direct panel read. Compare against the previous snapshot, while allowing a
 * locally cleared worktree status to be restored.
 */
function projectSnapshot(
  desktopId: string,
  snapshot: GitStateSnapshot,
  previous?: GitStateSnapshot,
): void {
  const store = useGitStore.getState();

  for (const [key, project] of Object.entries(snapshot.projects)) {
    const projectId = remoteProjectId(desktopId, project.ref.projectId);
    const previousProject = previous?.projects[key];
    store.setGithubPollingProblem(projectId, project.githubPollingProblem ?? null);
    store.setProjectSnapshot(projectId, {
      ...(project.status && !areGitStatusesEqual(previousProject?.status, project.status)
        ? { status: project.status }
        : {}),
      ...(project.branches && !areBranchListsEqual(previousProject?.branches, project.branches)
        ? { branches: project.branches }
        : {}),
      ...(project.worktrees && !areWorktreesEqual(previousProject?.worktrees, project.worktrees)
        ? { worktrees: [...project.worktrees] }
        : {}),
      ...(project.ghAvailable !== undefined && project.ghAvailable !== previousProject?.ghAvailable
        ? { ghAvailable: project.ghAvailable }
        : {}),
    });
  }

  for (const [key, target] of Object.entries(snapshot.targets)) {
    const projectId = remoteProjectId(desktopId, target.ref.projectId);
    const previousTarget = previous?.targets[key];
    const worktreeStatusMissing = target.ref.worktreePath
      ? store.worktreeStatuses[target.ref.worktreePath] === undefined
      : false;
    if (
      target.status &&
      (worktreeStatusMissing || !areGitStatusesEqual(previousTarget?.status, target.status))
    ) {
      if (target.ref.worktreePath) {
        store.setWorktreeStatus(target.ref.worktreePath, target.status);
      } else {
        store.setStatus(projectId, target.status);
      }
    }
    const pr = target.pullRequestKey ? snapshot.pullRequests[target.pullRequestKey] : undefined;
    const previousPr = target.pullRequestKey
      ? previous?.pullRequests[target.pullRequestKey]
      : undefined;
    const associationChanged = target.pullRequestKey !== previousTarget?.pullRequestKey;
    const legacyPrKey = resolvePrKey(projectId, target.ref.worktreePath);
    const prChanged =
      associationChanged || (pr !== undefined && !arePrDataEqual(previousPr?.data, pr.data));
    // The host has answered since this client's own lookup failed.
    if (prChanged && target.pullRequestKey !== undefined && target.status)
      store.setPrLookupError(buildBranchNamePrKey(projectId, target.status.branch), null);
    if (target.pullRequestKey === null && associationChanged) {
      store.setPrData(legacyPrKey, null);
    } else if (pr) {
      if (prChanged) {
        store.setPrData(legacyPrKey, pr.data);
      }
      if (
        pr.details &&
        (associationChanged || !arePrDetailsEqual(previousPr?.details, pr.details))
      ) {
        store.setPrDetails(`${projectId}#${pr.ref.prNumber}`, pr.details);
      }
    }
  }
}

export function syncRemoteGitStateSnapshot(
  desktopId: string,
  snapshot: GitStateSnapshot,
  epoch?: string,
): void {
  const current = snapshots.get(desktopId);
  const previousEpoch = epochs.get(desktopId);
  const restarted = epoch !== undefined && previousEpoch !== undefined && previousEpoch !== epoch;
  if (!restarted && current && snapshot.revision < current.revision) return;
  if (restarted) clearRemoteGitSummaries(desktopId);
  if (epoch !== undefined) epochs.set(desktopId, epoch);
  snapshots.set(desktopId, snapshot);
  projectSnapshot(desktopId, snapshot, restarted ? undefined : current);
}

export function syncRemoteGitStatePatch(desktopId: string, patch: GitStatePatch): void {
  const current = snapshots.get(desktopId) ?? emptyGitStateSnapshot();
  const next = applyGitStatePatch(current, patch);
  if (next === current) return;
  snapshots.set(desktopId, next);
  if (patch.treeChanged) {
    refreshWatchedFiles(
      remoteProjectId(desktopId, patch.treeChanged.projectId),
      patch.treeChanged.worktreePath,
    );
  }
  if (!patch.projects && !patch.pullRequests && !Object.keys(patch.targets ?? {}).length) return;
  projectSnapshot(desktopId, next, current);
}

export function clearRemoteGitState(desktopId?: string): void {
  clearRemoteGitSummaries(desktopId);
  if (desktopId) {
    snapshots.delete(desktopId);
    epochs.delete(desktopId);
  } else {
    snapshots.clear();
    epochs.clear();
  }
}
