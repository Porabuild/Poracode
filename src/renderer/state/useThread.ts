import { useState } from "react";
import { useShallow } from "zustand/shallow";
import { useAppStore } from "./appStore";
import type { Project, ProjectDraftConfig, Thread } from "@/shared/contracts";

const threadMapCache = new WeakMap<readonly Thread[], Map<string, Thread>>();
const projectMapCache = new WeakMap<readonly Project[], Map<string, Project>>();
const getAppState = useAppStore.getState;

export function getThreadMap(threads: readonly Thread[]): ReadonlyMap<string, Thread> {
  let threadMap = threadMapCache.get(threads);
  if (!threadMap) {
    threadMap = new Map(threads.map((thread) => [thread.id, thread]));
    threadMapCache.set(threads, threadMap);
  }
  return threadMap;
}

export function getProjectMap(projects: readonly Project[]): ReadonlyMap<string, Project> {
  let projectMap = projectMapCache.get(projects);
  if (!projectMap) {
    projectMap = new Map(projects.map((project) => [project.id, project]));
    projectMapCache.set(projects, projectMap);
  }
  return projectMap;
}

/**
 * Subscribe to a single thread by ID.
 *
 * The appStore's `updateThreadRuntime` preserves object identity for threads
 * that were not modified, so Zustand's default `Object.is` check will skip
 * re-renders for components whose thread did not change.
 */
export function useThread(threadId: string | undefined) {
  return useAppStore((s) => (threadId ? getThreadMap(s.threads).get(threadId) : undefined));
}

export function useProject(projectId: string | undefined) {
  return useAppStore((s) => (projectId ? getProjectMap(s.projects).get(projectId) : undefined));
}

// Copies every field but `lastDraftConfig`: a field allowlist here silently
// hid later-loaded project data (such as `mcpServers`) from draft composers.
function withoutDraftConfig(project: Project): Project {
  const draftPaneProject = { ...project };
  delete draftPaneProject.lastDraftConfig;
  return draftPaneProject;
}

/**
 * Subscribe to project fields used by live draft panes, excluding
 * `lastDraftConfig`. Draft config writes happen on every composer selection;
 * they should persist settings without redrawing the active composer.
 */
export function useProjectWithoutDraftConfig(projectId: string | undefined) {
  return useAppStore(
    useShallow((s) => {
      const project = projectId ? getProjectMap(s.projects).get(projectId) : undefined;
      return project ? withoutDraftConfig(project) : undefined;
    }),
  );
}

export function useInitialProjectDraftConfig(
  projectId: string | undefined,
): ProjectDraftConfig | undefined {
  const [snapshot, setSnapshot] = useState<{
    projectId: string | undefined;
    hasProject: boolean;
    value: ProjectDraftConfig | undefined;
  }>({ projectId: undefined, hasProject: false, value: undefined });

  if (snapshot.projectId !== projectId || !snapshot.hasProject) {
    const project = projectId ? getProjectMap(getAppState().projects).get(projectId) : undefined;
    if (snapshot.projectId !== projectId || project) {
      setSnapshot({
        projectId,
        hasProject: Boolean(project),
        value: project?.lastDraftConfig,
      });
    }
  }

  return snapshot.projectId === projectId ? snapshot.value : undefined;
}

export function useProjectIds() {
  return useAppStore(useShallow((s) => s.projects.map((project) => project.id)));
}

/**
 * Subscribe to the ordered list of thread IDs.
 *
 * Uses `useShallow` so the selector only triggers a re-render when threads
 * are added, removed, or reordered — not when an existing thread's status
 * changes.
 */
export function useThreadIds() {
  return useAppStore(useShallow((s) => s.threads.map((t) => t.id)));
}

/** True while a newly launched thread is still provisioning its initial git worktree. */
export function useThreadWorktreePending(
  thread: Pick<Thread, "id" | "status" | "worktreePath">,
): boolean {
  const awaitingWorktree = useAppStore(
    (state) =>
      state.provisioningWorktreeThreadIds[thread.id] === true &&
      (getThreadMap(state.threads).get(thread.id)?.status ?? thread.status) === "launching",
  );
  return awaitingWorktree && !thread.worktreePath;
}
