import {
  isProjectInWorkspace,
  isThreadInWorkspace,
  type Project,
  type Thread,
} from "@/shared/contracts";
import { isCompactLayoutViewport } from "@/renderer/adaptiveLayout";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import {
  getActiveWorkspaceId,
  getKnownWorkspaceIds,
  resolveCompactWorkspaceFilter,
  useWorkspaceStore,
} from "@/renderer/state/workspaceStore";

export interface WorkspaceScope {
  compact: boolean;
  projectInWorkspace: (project: Project) => boolean;
  threadInWorkspace: (thread: Thread) => boolean;
}

/**
 * Non-reactive twin of `useWorkspaceProjectFilter` / `useWorkspaceThreadFilter`.
 * Event handlers need only a snapshot of the current workspace.
 * A compact client's "All workspaces" filter deliberately shows every project.
 */
export function workspaceScope(): WorkspaceScope {
  const workspaces = useSharedSettings.getState().workspaces ?? [];
  const knownWorkspaceIds = getKnownWorkspaceIds();
  const compact = isCompactLayoutViewport();
  const activeWorkspaceId = getActiveWorkspaceId();
  const compactWorkspaceId = compact
    ? resolveCompactWorkspaceFilter(workspaces, useWorkspaceStore.getState().compactWorkspaceFilter)
    : null;
  return {
    compact,
    projectInWorkspace: (project) =>
      compact
        ? compactWorkspaceId === null ||
          isProjectInWorkspace(project, compactWorkspaceId, knownWorkspaceIds)
        : isProjectInWorkspace(project, activeWorkspaceId, knownWorkspaceIds),
    threadInWorkspace: (thread) =>
      compact
        ? compactWorkspaceId === null ||
          isThreadInWorkspace(thread, compactWorkspaceId, knownWorkspaceIds)
        : isThreadInWorkspace(thread, activeWorkspaceId, knownWorkspaceIds),
  };
}
