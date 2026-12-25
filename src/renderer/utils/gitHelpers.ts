import { toast } from "@heroui/react";
import { msg } from "@lingui/core/macro";
import type { Project } from "@/shared/contracts";
import { i18n } from "@/renderer/i18n/i18n";
import { buildWorktreeLocation } from "@/shared/worktree";
import { readBridge } from "@/renderer/bridge";
import { isCompactLayoutViewport } from "@/renderer/adaptiveLayout";
import { activateFileEditorContext } from "@/renderer/actions/fileEditorContext";
import { updateProjectScripts } from "@/renderer/actions/projectActions";
import { readWorktreeRepositories } from "@/renderer/state/projectRepositories/worktreeRepositoriesStore";
import { captureRendererException } from "@/renderer/diagnostics/sentry";
import { useAppStore } from "@/renderer/state/appStore";
import { useFileEditorStore, resolvePathForFileOpen } from "@/renderer/state/fileEditorStore";
import { useGitStore } from "@/renderer/state/gitStore";
import type { FileEditorRootContext } from "@/renderer/state/fileEditorStore";
import {
  owningProject,
  owningProjectPath,
  repositoryScopeOf,
} from "@/renderer/state/projectRepositories/repositoryScope";

interface GitDiffEditorRequest {
  staged: boolean;
  status: string;
}

type OpenFileInEditorOptions =
  | number
  | { lineNumber?: number; markdownPreview?: boolean; gitDiff?: GitDiffEditorRequest };

export const STALE_THREAD_SWEEP_INTERVAL_MS = 5 * 60_000;

export function resolveWorktreeBranch(
  projectId: string,
  worktreePath: string,
  fallbackBranch?: string,
): string | undefined {
  const gitBranch = useGitStore
    .getState()
    .worktrees[projectId]?.find((worktree) => worktree.path === worktreePath)?.branch;
  if (gitBranch) return gitBranch;

  const storeBranch = useAppStore
    .getState()
    .threads.find(
      (thread) =>
        thread.projectId === projectId &&
        thread.worktreePath === worktreePath &&
        thread.worktreeBranch,
    )?.worktreeBranch;
  if (storeBranch) return storeBranch;

  return fallbackBranch;
}

/** A short name of a worktree for a question about it: its branch or else its folder. */
export function worktreeLabel(projectId: string, worktreePath: string, branch?: string): string {
  return (
    resolveWorktreeBranch(projectId, worktreePath, branch) ??
    readWorktreeRepositories(projectId, worktreePath)?.find((entry) => entry.branch)?.branch ??
    (worktreePath.split(/[/\\]/).findLast(Boolean) || worktreePath)
  );
}

export function buildFileEditorContext(
  project: Project,
  worktreePath?: string,
  worktreeBranch?: string,
): FileEditorRootContext {
  if (!worktreePath) {
    return {
      projectId: project.id,
      projectName: project.name,
      projectLocation: project.location,
      rootLabel: project.name,
      ...(project.remoteServerId ? { remoteServerId: project.remoteServerId } : {}),
    };
  }

  return {
    projectId: project.id,
    projectName: project.name,
    projectLocation: buildWorktreeLocation(project.location, worktreePath),
    rootLabel: worktreeBranch ?? worktreePath.split(/[/\\]/).pop() ?? project.name,
    worktreePath,
    ...(project.remoteServerId ? { remoteServerId: project.remoteServerId } : {}),
  };
}

export function compareFilesByDirThenName(a: { path: string }, b: { path: string }): number {
  const aSlash = a.path.lastIndexOf("/");
  const bSlash = b.path.lastIndexOf("/");
  const aDir = aSlash === -1 ? "" : a.path.substring(0, aSlash);
  const bDir = bSlash === -1 ? "" : b.path.substring(0, bSlash);
  const dirCmp = aDir.localeCompare(bDir, undefined, { sensitivity: "base" });
  if (dirCmp !== 0) return dirCmp;
  const aName = a.path.substring(aSlash + 1);
  const bName = b.path.substring(bSlash + 1);
  return aName.localeCompare(bName, undefined, { sensitivity: "base" });
}

export function shouldOpenGitDiffEditor(status: string): boolean {
  return status === "M";
}

export async function openFileInEditor(
  project: Project,
  worktreePath: string | undefined,
  worktreeBranch: string | undefined,
  filePath: string,
  options?: OpenFileInEditorOptions,
): Promise<void> {
  const fileEditor = useFileEditorStore.getState();
  const owner = owningProject(project);
  const checkout = repositoryScopeOf(project)?.checkout;
  const targetContext = buildFileEditorContext(
    owner,
    checkout?.worktreePath ?? worktreePath,
    checkout?.branch ?? worktreeBranch,
  );
  // The editor shows the project's files; Git reads the file in its own repository.
  const path = owningProjectPath(project, filePath);
  const gitLocation = owner === project ? targetContext.projectLocation : project.location;
  if (!activateFileEditorContext(targetContext)) return;
  const openOptions = typeof options === "number" ? { lineNumber: options } : options;
  const wantsDiff = openOptions?.gitDiff && shouldOpenGitDiffEditor(openOptions.gitDiff.status);
  // This object also fences a late diff against another open of the same file.
  const pendingDiff = wantsDiff ? { diff: "" } : undefined;
  const editorOptions = {
    ...(openOptions?.lineNumber !== undefined ? { lineNumber: openOptions.lineNumber } : {}),
    ...(openOptions?.markdownPreview !== undefined
      ? { markdownPreview: openOptions.markdownPreview }
      : {}),
    ...(pendingDiff ? { gitDiff: pendingDiff } : {}),
  };
  try {
    const mode = isCompactLayoutViewport() ? "fullscreen" : "modal";
    const opened = fileEditor.openFile(path, mode, false, editorOptions);
    const context = useFileEditorStore.getState().rootContext;
    const openedPath = resolvePathForFileOpen(context, path);
    const diff = wantsDiff
      ? readBridge()
          .getGitDiff({
            projectLocation: gitLocation,
            filePath,
            staged: openOptions.gitDiff!.staged,
          })
          .catch((error: unknown) => {
            captureRendererException(error, { featureArea: "git" });
            return undefined;
          })
      : Promise.resolve(undefined);
    const [, result] = await Promise.all([opened, diff]);
    if (pendingDiff)
      useFileEditorStore.setState((state) => {
        const buffer = state.buffers[openedPath];
        if (state.rootContext !== context || buffer?.gitDiff !== pendingDiff) return {};
        const { gitDiff: _pending, ...ready } = buffer;
        return {
          buffers: {
            ...state.buffers,
            [openedPath]: {
              ...ready,
              ...(result ? { gitDiff: { diff: result.diff } } : {}),
            },
          },
        };
      });
  } catch (error) {
    captureRendererException(error, { featureArea: "file-editor" });
    toast.danger(i18n._(msg`Unable to open the file in the editor`));
  }
}

export function autoDetectSetupScript(project: Project) {
  void readBridge()
    .detectSetupScript({ projectLocation: project.location })
    .then((result) => {
      if (result.setupScript) {
        updateProjectScripts(project.id, {
          setupScript: result.setupScript,
          actions: [],
        });
      }
    })
    .catch((error: unknown) => {
      captureRendererException(error, { featureArea: "project-setup" });
    });
}
