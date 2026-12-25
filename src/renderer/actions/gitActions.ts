import { buildWorktreeLocation } from "@/shared/worktree";
import { readBridge } from "@/renderer/bridge";
import { useAppStore } from "@/renderer/state/appStore";
import { findExperimentByWorktree } from "@/renderer/state/experimentStore";
import { startPostPushPrStatusRefresh } from "@/renderer/state/gitRefresh";
import { revealRightPanelTab } from "@/renderer/state/panelFocusScope";
import { usePanelStore } from "@/renderer/state/panelStore";
import { usePullFromSourceDialogStore } from "@/renderer/state/pullFromSourceDialogStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { resolveWorktreeBranch } from "@/renderer/utils/gitHelpers";
import {
  runGitMergeToSource,
  runGitPullFromSource,
  runGitSyncCommand,
  refreshGitStatusForWorktree,
  showGitActionError,
  showGitOperationFailure,
} from "./gitCommandRunner";
import { linkedWorktreeThreadIds } from "./worktreeActions";
import { requestWorktreeGroupRemoval } from "./worktreeRemovalActions";
import { runGitActionWithFeedback } from "./gitActionFeedback";

function captureGitActionError(error: unknown): void {
  showGitActionError(error, { capture: true });
}

export function openGitReviewForWorktree(projectId: string, worktreePath: string): void {
  const mode = useSharedSettings.getState().gitReviewMode;
  const panelStore = usePanelStore.getState();
  panelStore.setGitReviewContext({ projectId, worktreePath });
  if (mode === "panel") {
    panelStore.setGitReviewAsPanel(true);
    revealRightPanelTab("git");
  } else {
    panelStore.setGitOverlayOpen(true);
  }
}

export function gitSync(projectId: string, worktreePath?: string): void {
  const project = useAppStore.getState().projects.find((p) => p.id === projectId);
  if (!project) return;
  const location = worktreePath
    ? buildWorktreeLocation(project.location, worktreePath)
    : project.location;
  runGitActionWithFeedback({
    projectId,
    ...(worktreePath ? { worktreePath } : {}),
    flag: "isSyncing",
    phase: "syncing",
    run: () =>
      runGitSyncCommand({ command: "sync", projectLocation: location }).catch(
        captureGitActionError,
      ),
  });
}

export function gitSyncRebase(projectId: string, worktreePath?: string): void {
  const project = useAppStore.getState().projects.find((p) => p.id === projectId);
  if (!project) return;
  const location = worktreePath
    ? buildWorktreeLocation(project.location, worktreePath)
    : project.location;
  runGitActionWithFeedback({
    projectId,
    ...(worktreePath ? { worktreePath } : {}),
    flag: "isSyncing",
    phase: "syncing",
    run: () =>
      runGitSyncCommand({ command: "syncRebase", projectLocation: location }).catch(
        captureGitActionError,
      ),
  });
}

export function gitPush(projectId: string, worktreePath: string): void {
  const project = useAppStore.getState().projects.find((p) => p.id === projectId);
  if (!project) return;
  const worktreeBranch = resolveWorktreeBranch(projectId, worktreePath);
  if (!worktreeBranch) return;
  const worktreeLocation = buildWorktreeLocation(project.location, worktreePath);
  runGitActionWithFeedback({
    projectId,
    worktreePath,
    flag: "isSyncing",
    phase: "pushing",
    run: () =>
      runGitSyncCommand({
        command: "push",
        projectLocation: worktreeLocation,
        remote: "origin",
        branch: worktreeBranch,
        setUpstream: true,
      })
        .then(() => {
          startPostPushPrStatusRefresh({
            projectId,
            projectLocation: project.location,
            prKey: worktreePath,
            branch: worktreeBranch,
          });
        })
        .catch(captureGitActionError),
  });
}

export function gitPull(projectId: string, worktreePath: string): void {
  const project = useAppStore.getState().projects.find((p) => p.id === projectId);
  if (!project) return;
  const worktreeLocation = buildWorktreeLocation(project.location, worktreePath);
  runGitActionWithFeedback({
    projectId,
    worktreePath,
    flag: "isSyncing",
    phase: "pulling",
    run: () =>
      runGitSyncCommand({
        command: "pull",
        projectLocation: worktreeLocation,
        remote: "origin",
      }).catch((error) =>
        showGitActionError(error, {
          capture: true,
          onStashAndPull: () =>
            runGitSyncCommand({
              command: "pull",
              projectLocation: worktreeLocation,
              remote: "origin",
              preserveLocalChanges: true,
            }),
        }),
      ),
  });
}

export function gitPullRebase(projectId: string, worktreePath: string): void {
  const project = useAppStore.getState().projects.find((p) => p.id === projectId);
  if (!project) return;
  const worktreeLocation = buildWorktreeLocation(project.location, worktreePath);
  runGitActionWithFeedback({
    projectId,
    worktreePath,
    flag: "isSyncing",
    phase: "pulling",
    run: () =>
      runGitSyncCommand({
        command: "pullRebase",
        projectLocation: worktreeLocation,
        remote: "origin",
      }).catch((error) =>
        showGitActionError(error, {
          capture: true,
          onStashAndPull: () =>
            runGitSyncCommand({
              command: "pullRebase",
              projectLocation: worktreeLocation,
              remote: "origin",
              preserveLocalChanges: true,
            }),
        }),
      ),
  });
}

export function gitMergeToSource(projectId: string, worktreePath: string): void {
  if (findExperimentByWorktree(projectId, worktreePath)) return;
  const project = useAppStore.getState().projects.find((p) => p.id === projectId);
  if (!project) return;
  const worktreeBranch = resolveWorktreeBranch(projectId, worktreePath);
  if (!worktreeBranch) return;
  runGitActionWithFeedback({
    projectId,
    worktreePath,
    flag: "isMerging",
    run: async () => {
      try {
        const { sourceBranch } = await readBridge().gitGetWorktreeSourceBranch({
          projectLocation: project.location,
          branch: worktreeBranch,
        });
        if (!sourceBranch) return;
        const worktreeLocation = buildWorktreeLocation(project.location, worktreePath);
        await runGitMergeToSource({
          projectLocation: project.location,
          worktreeLocation,
          worktreeBranch,
          sourceBranch,
        });
      } catch (error) {
        captureGitActionError(error);
        // ignored — user can open git review for details
      }
    },
  });
}

export function gitMergeAndRemove(projectId: string, worktreePath: string): void {
  if (findExperimentByWorktree(projectId, worktreePath)) return;
  const project = useAppStore.getState().projects.find((p) => p.id === projectId);
  if (!project) return;
  const worktreeBranch = resolveWorktreeBranch(projectId, worktreePath);
  if (!worktreeBranch) return;
  runGitActionWithFeedback({
    projectId,
    worktreePath,
    flag: "isMerging",
    run: async () => {
      try {
        const { sourceBranch } = await readBridge().gitGetWorktreeSourceBranch({
          projectLocation: project.location,
          branch: worktreeBranch,
        });
        if (!sourceBranch) return;
        const worktreeLocation = buildWorktreeLocation(project.location, worktreePath);
        const result = await runGitMergeToSource({
          projectLocation: project.location,
          worktreeLocation,
          worktreeBranch,
          sourceBranch,
        });
        if (!result.merged) return;
        const allThreads = useAppStore.getState().threads;
        const siblingIds = linkedWorktreeThreadIds(
          allThreads,
          projectId,
          worktreePath,
          [],
          project.location.kind === "windows",
        );
        await requestWorktreeGroupRemoval(projectId, worktreePath, siblingIds);
      } catch (error) {
        captureGitActionError(error);
        // ignored — user can open git review for details
      }
    },
  });
}

export function gitPullFromSource(projectId: string, worktreePath: string): void {
  const project = useAppStore.getState().projects.find((p) => p.id === projectId);
  if (!project) return;
  const worktreeBranch = resolveWorktreeBranch(projectId, worktreePath);
  if (!worktreeBranch) return;
  runGitActionWithFeedback({
    projectId,
    worktreePath,
    flag: "isPullingFromSource",
    run: async () => {
      try {
        const { sourceBranch } = await readBridge().gitGetWorktreeSourceBranch({
          projectLocation: project.location,
          branch: worktreeBranch,
        });
        if (!sourceBranch) return;
        const worktreeLocation = buildWorktreeLocation(project.location, worktreePath);
        const result = await runGitPullFromSource({
          worktreeLocation,
          sourceBranch,
          preserveLocalChanges: false,
        });
        if (result.needsStash) {
          usePullFromSourceDialogStore.getState().setDialog({
            projectId,
            worktreePath,
            sourceBranch,
          });
          return;
        }
        await refreshGitStatusForWorktree(worktreeLocation, worktreePath);
        if (result.conflicting) {
          openGitReviewForWorktree(projectId, worktreePath);
          return;
        }
        if (!result.merged) {
          showGitOperationFailure(result);
        }
      } catch (error) {
        captureGitActionError(error);
      }
    },
  });
}
