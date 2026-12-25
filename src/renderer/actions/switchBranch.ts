import { toast } from "@heroui/react";
import type { GitStatusResult, ProjectLocation } from "@/shared/contracts";
import { friendlyError } from "@/shared/messages";
import { readBridge } from "@/renderer/bridge";
import { refreshGitRefs } from "@/renderer/state/gitRefs";
import { useGitStore } from "@/renderer/state/gitStore";

export interface SwitchBranchOptions {
  /** Detach the worktree that holds the branch, so this checkout can take it. */
  detachOtherWorktree?: boolean;
}

interface SwitchBranchInput extends SwitchBranchOptions {
  projectId: string;
  /** Set when the panel shows a worktree's status instead of the project's. */
  statusKey?: string | undefined;
  projectLocation: ProjectLocation;
  branch: string;
  createNew: boolean;
}

interface PendingSwitch {
  readonly seq: number;
  readonly baseline: GitStatusResult | undefined;
}

const pendingSwitches = new Map<string, PendingSwitch>();

function readStatus(projectId: string, statusKey: string | undefined) {
  const state = useGitStore.getState();
  return statusKey ? state.worktreeStatuses[statusKey] : state.statuses[projectId];
}

function writeStatus(projectId: string, statusKey: string | undefined, status: GitStatusResult) {
  const state = useGitStore.getState();
  if (statusKey) state.setWorktreeStatus(statusKey, status);
  else state.setStatus(projectId, status);
}

/**
 * Checks out `branch` from the Git review surfaces and the draft composer. The
 * branch label changes in the store before the host answers, so a remote host's
 * round-trip does not leave the old name on screen; the host's tracking and
 * ahead/behind then replace the guess. Overlapping switches preserve the initial
 * baseline and ignore superseded replies so rapid selection never settles on a
 * stale or failed branch.
 */
export function switchBranchOptimistically(input: SwitchBranchInput): void {
  const { projectId, statusKey, projectLocation, branch, createNew, detachOtherWorktree } = input;
  const key = statusKey ?? projectId;
  const existing = pendingSwitches.get(key);
  const current = readStatus(projectId, statusKey);
  const baseline = existing ? existing.baseline : current;
  const seq = (existing?.seq ?? 0) + 1;
  pendingSwitches.set(key, { seq, baseline });
  let optimistic: GitStatusResult | undefined;
  if (current) {
    writeStatus(projectId, statusKey, { ...current, branch });
    optimistic = readStatus(projectId, statusKey);
  }
  readBridge()
    .gitSwitchBranch({
      projectLocation,
      branch,
      createNew,
      ...(detachOtherWorktree ? { detachOtherWorktree } : {}),
    })
    .then((result) => {
      if (detachOtherWorktree) void refreshGitRefs(projectId, projectLocation);
      if (pendingSwitches.get(key)?.seq !== seq) return;
      pendingSwitches.delete(key);
      const status = readStatus(projectId, statusKey);
      if (!status) return;
      writeStatus(projectId, statusKey, {
        ...status,
        branch: result.branch,
        tracking: result.tracking,
        ahead: result.ahead,
        behind: result.behind,
      });
    })
    .catch((err: unknown) => {
      if (pendingSwitches.get(key)?.seq !== seq) return;
      pendingSwitches.delete(key);
      if (baseline && optimistic && readStatus(projectId, statusKey) === optimistic) {
        writeStatus(projectId, statusKey, baseline);
      }
      console.error("[git] switch branch failed", err);
      toast.danger(friendlyError(err));
    });
}
