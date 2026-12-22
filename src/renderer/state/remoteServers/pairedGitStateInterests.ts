import { useFileEditorStore } from "../fileEditorStore";
import type { AppStoreState } from "@/renderer/state/appStore";
import { useAppStore } from "@/renderer/state/appStore";
import {
  parseProjectedRemoteEntityId,
  unprojectRemoteThreadId,
} from "@/renderer/state/remoteProjection";
import type { GitStateInterest } from "@/shared/gitState";
import { buildRemoteGitTargetInterests } from "@/shared/gitStateInterestPolicy";
import {
  pairedProjectWatches as watches,
  setRemoteServerGitStateInterests,
} from "./eventSocketRegistry";

// Combine the desktop's visible checkouts with selected and active threads.
// Replacing one connection's interests never clears another client's watches.

export function setPairedGitWatch(
  connectionKey: string,
  projectId: string,
  paths: readonly string[] | null,
): void {
  const projects = watches.get(connectionKey) ?? new Map<string, readonly string[]>();
  if (paths === null) projects.delete(projectId);
  else projects.set(projectId, paths);
  if (projects.size) watches.set(connectionKey, projects);
  else watches.delete(connectionKey);
  if (pending.has(connectionKey)) return;
  pending.add(connectionKey);
  queueMicrotask(() => {
    pending.delete(connectionKey);
    setRemoteServerGitStateInterests(connectionKey, pairedGitStateInterests(connectionKey));
  });
}
const pending = new Set<string>();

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
  const interests = buildRemoteGitTargetInterests(hostThreads, {
    ...(unprojected ? { selectedThreadId: unprojected } : {}),
  });
  const seen = new Set(
    interests.map((item) =>
      JSON.stringify([item.projectId, item.kind === "target" ? item.worktreePath : undefined]),
    ),
  );
  const root = useFileEditorStore.getState().rootContext;
  if (root?.remoteServerId === connectionKey) {
    const projectId =
      projectsById.get(root.projectId)?.remoteId ??
      parseProjectedRemoteEntityId(root.projectId, "project")?.remoteId;
    const key = JSON.stringify([projectId, root.worktreePath]);
    if (projectId && !seen.has(key) && interests.length < 500) {
      seen.add(key);
      interests.push({
        kind: "target",
        projectId,
        ...(root.worktreePath ? { worktreePath: root.worktreePath } : {}),
      });
    }
  }
  for (const [projectId, paths] of watches.get(connectionKey) ?? []) {
    for (const worktreePath of [undefined, ...paths]) {
      if (interests.length >= 500) return interests;
      const key = JSON.stringify([projectId, worktreePath]);
      if (seen.has(key)) continue;
      seen.add(key);
      interests.push({ kind: "target", projectId, ...(worktreePath ? { worktreePath } : {}) });
    }
  }
  return interests;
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
  const stopEditor = useFileEditorStore.subscribe((state, prev) => {
    if (state.rootContext === prev.rootContext) return;
    for (const key of new Set([
      state.rootContext?.remoteServerId,
      prev.rootContext?.remoteServerId,
    ])) {
      if (key && connectionKeys().includes(key))
        setRemoteServerGitStateInterests(key, pairedGitStateInterests(key));
    }
  });
  return () => {
    stopEditor();
    unsubscribe?.();
  };
}
