import { useEffect } from "react";
import { isHomeProjectId } from "@/shared/homeScope";
import type { ProjectRepositories } from "@/shared/contracts";
import {
  loadProjectRepositories,
  useProjectRepositoriesStore,
  watchProjectRepositories,
} from "@/renderer/state/projectRepositories/projectRepositoriesStore";
import { isRemoteProjectStatusUnreachable } from "@/renderer/state/remoteServers/reachabilityStatus";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { useProject } from "@/renderer/state/useThread";

interface ProjectRepositoriesView {
  readonly data: ProjectRepositories | undefined;
  readonly error: unknown;
  readonly loading: boolean;
  /** The host is too old to know repositories. */
  readonly isUnsupported: boolean;
  /** Searches the folder again. */
  readonly retry: () => void;
}

/** The repositories of a project as its host reports them. No project, no request. */
export function useProjectRepositories(projectId: string | undefined): ProjectRepositoriesView {
  const project = useProject(projectId);
  const entry = useProjectRepositoriesStore((state) =>
    projectId ? state.entries[projectId] : undefined,
  );
  const reachable = useRemoteServersStore(
    (state) =>
      project !== undefined &&
      !isRemoteProjectStatusUnreachable(
        project,
        project.remoteServerId ? state.runtime[project.remoteServerId]?.status : undefined,
      ),
  );
  const watchedId =
    projectId && reachable && !isHomeProjectId(projectId) && !isHomeProjectId(project?.remoteId)
      ? projectId
      : undefined;
  useEffect(() => (watchedId ? watchProjectRepositories(watchedId) : undefined), [watchedId]);
  return {
    data: entry?.data,
    error: entry?.error,
    loading: watchedId !== undefined && (entry === undefined || entry.loading),
    isUnsupported: entry?.isUnsupported ?? false,
    retry: () => {
      if (projectId) void loadProjectRepositories(projectId, { refresh: true });
    },
  };
}
