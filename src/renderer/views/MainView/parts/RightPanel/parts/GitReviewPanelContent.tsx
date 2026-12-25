import { Suspense } from "react";
import { buildWorktreeLocation } from "@/shared/worktree";
import { useAppStore } from "@/renderer/state/appStore";
import { findExperimentByWorktree } from "@/renderer/state/experimentStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { PixelLoader } from "@/renderer/components/common/PixelLoader";
import { resolveWorktreeBranch } from "@/renderer/utils/gitHelpers";
import { archiveThreads } from "@/renderer/actions/threadActions";
import { linkedWorktreeThreadIds } from "@/renderer/actions/worktreeActions";
import { requestWorktreeGroupRemoval } from "@/renderer/actions/worktreeRemovalActions";
import { DeferredGitReviewPanel } from "@/renderer/deferredFeatures";

export function GitReviewPanelContent(props: {
  gitPanelContext: {
    projectId: string;
    worktreePath?: string | undefined;
    originComposerId?: string | undefined;
  } | null;
  onClose: () => void;
  onExpandToOverlay: () => void;
  hideToolbar?: boolean;
  touchMode?: boolean;
  compactHeaderActions?: boolean;
}) {
  const {
    gitPanelContext,
    onClose,
    onExpandToOverlay,
    hideToolbar,
    touchMode,
    compactHeaderActions,
  } = props;
  const project = useAppStore((s) =>
    gitPanelContext ? s.projects.find((p) => p.id === gitPanelContext.projectId) : undefined,
  );

  if (!gitPanelContext || !project) {
    return undefined;
  }

  // Experiment candidate worktrees are viewable, but their lifecycle (merge/
  // remove) is owned by the experiment crown flow — never the review surface.
  const isExperimentWorktree = Boolean(
    findExperimentByWorktree(gitPanelContext.projectId, gitPanelContext.worktreePath),
  );

  const gitReviewKey = `${gitPanelContext.projectId}:${gitPanelContext.worktreePath ?? ""}`;

  return (
    <Suspense
      fallback={
        <div className="flex h-full items-center justify-center">
          <PixelLoader size="md" />
        </div>
      }
    >
      <DeferredGitReviewPanel
        key={gitReviewKey}
        project={project}
        {...(gitPanelContext.originComposerId
          ? { threadId: gitPanelContext.originComposerId }
          : {})}
        {...(gitPanelContext.worktreePath
          ? {
              locationOverride: buildWorktreeLocation(
                project.location,
                gitPanelContext.worktreePath,
              ),
              statusKey: gitPanelContext.worktreePath,
              worktreePath: gitPanelContext.worktreePath,
              worktreeBranch:
                resolveWorktreeBranch(gitPanelContext.projectId, gitPanelContext.worktreePath) ??
                undefined,
            }
          : {})}
        {...(gitPanelContext.worktreePath && !isExperimentWorktree
          ? {
              onMergeAndRemove: () => {
                const allThreads = useAppStore.getState().threads;
                const wtPath = gitPanelContext!.worktreePath;
                onClose();
                if (project && wtPath) {
                  const siblingIds = linkedWorktreeThreadIds(
                    allThreads,
                    project.id,
                    wtPath,
                    [],
                    project.location.kind === "windows",
                  );
                  void requestWorktreeGroupRemoval(project.id, wtPath, siblingIds);
                }
              },
              onRemove: () => {
                const action = useSharedSettings.getState().threadRemoveAction;
                const wtPath = gitPanelContext!.worktreePath;
                const projectId = gitPanelContext!.projectId;
                onClose();
                if (!wtPath) return;
                const allThreads = useAppStore.getState().threads;
                const siblingIds = linkedWorktreeThreadIds(
                  allThreads,
                  projectId,
                  wtPath,
                  [],
                  project?.location.kind === "windows",
                );
                if (action === "archive") {
                  const siblingIdSet = new Set(siblingIds);
                  archiveThreads(allThreads.filter((thread) => siblingIdSet.has(thread.id)));
                } else {
                  void requestWorktreeGroupRemoval(projectId, wtPath, siblingIds);
                }
              },
            }
          : {})}
        onExpandToOverlay={onExpandToOverlay}
        onClose={onClose}
        hideHeader
        {...(hideToolbar ? { hideToolbar: true } : {})}
        {...(touchMode ? { touchMode: true } : {})}
        {...(compactHeaderActions ? { compactHeaderActions: true } : {})}
      />
    </Suspense>
  );
}
