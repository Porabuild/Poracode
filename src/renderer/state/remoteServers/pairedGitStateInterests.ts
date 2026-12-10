import type { AppStoreState } from "@/renderer/state/appStore";
import { useAppStore } from "@/renderer/state/appStore";
import {
  parseProjectedRemoteEntityId,
  unprojectRemoteThreadId,
} from "@/renderer/state/remoteProjection";
import type { GitStateInterest } from "@/shared/gitState";
import { buildRemoteGitTargetInterests } from "@/shared/gitStateInterestPolicy";
import { setRemoteServerGitStateInterests } from "./eventSocketRegistry";

/**
 * Paired hosts as wire consumers of the renderer's git demand, matching the
 * native clients: the focused thread plus every remote thread mid-turn form a
 * small bounded set of `git-state-interests`. The remote host's authoritative
 * `GitStateService` polls exactly those targets at full detail, so selected and
 * active threads no longer depend on the desktop renderer's supplemental
 * summaries.
 */

/** Selected thread of the focused thread pane (projected id), mirroring the
 * renderer's own active-chat resolution: focused pane, else the first pane. */
function activeThreadId(state: AppStoreState): string | undefined {
  if (state.view?.kind !== "thread") return undefined;
  const focused = state.focusedPaneId;
  const paneId = focused && state.view.panes.includes(focused) ? focused : state.view.panes[0];
  if (!paneId) return undefined;
  return state.threads.some((thread) => thread.id === paneId) ? paneId : undefined;
}

export function pairedGitStateInterests(connectionKey: string): GitStateInterest[] {
  const state = useAppStore.getState();
  const projectsById = new Map((state.projects ?? []).map((project) => [project.id, project]));
  const hostThreads = (state.threads ?? []).flatMap((thread) => {
    if (thread.remoteServerId !== connectionKey || !thread.remoteId) return [];
    // Stubs and partial persisted rows may omit fields the target policy
    // requires; an incomplete row cannot name an orderable git target.
    if (typeof thread.projectId !== "string" || typeof thread.updatedAt !== "string") return [];
    const hostProjectId =
      projectsById.get(thread.projectId)?.remoteId ??
      parseProjectedRemoteEntityId(thread.projectId, "project")?.remoteId;
    // A host thread whose project row is gone cannot name a git target.
    if (!hostProjectId) return [];
    return [
      {
        id: thread.remoteId,
        projectId: hostProjectId,
        ...(thread.worktreePath ? { worktreePath: thread.worktreePath } : {}),
        status: thread.status ?? "idle",
        archived: thread.archived ?? false,
        updatedAt: thread.updatedAt,
      },
    ];
  });
  const selectedThreadId = activeThreadId(state);
  const unprojected = selectedThreadId
    ? unprojectRemoteThreadId(connectionKey, selectedThreadId)
    : undefined;
  return buildRemoteGitTargetInterests(hostThreads, {
    ...(unprojected ? { selectedThreadId: unprojected } : {}),
  });
}

/** Keeps every paired connection's git interests in step with selection and turns. */
export function installPairedGitStateInterests(
  connectionKeys: () => readonly string[],
): () => void {
  // The remote-servers store installs this at module load, and a few renderer
  // tests stub the app store with only getState/setState. A partial stub must
  // not break their module graph.
  if (typeof useAppStore.subscribe !== "function") return () => {};
  const unsubscribe = useAppStore.subscribe((state, prev) => {
    if (
      activeThreadId(state) === activeThreadId(prev) &&
      state.threads === prev.threads &&
      state.projects === prev.projects
    ) {
      return;
    }
    for (const connectionKey of connectionKeys()) {
      setRemoteServerGitStateInterests(connectionKey, pairedGitStateInterests(connectionKey));
    }
  });
  return typeof unsubscribe === "function" ? unsubscribe : () => {};
}
