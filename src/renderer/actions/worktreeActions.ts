import { toast } from "@heroui/react";
import { msg } from "@lingui/core/macro";
import { buildWorktreeLocation, normalizeWorktreePathForComparison } from "@/shared/worktree";
import { errorDetail } from "@/shared/messages";
import { ROOT_REPOSITORY_ID, type Project, type Thread } from "@/shared/contracts";
import { RemoteClientError } from "@/shared/remote/client";
import { readBridge } from "@/renderer/bridge";
import { i18n } from "@/renderer/i18n/i18n";
import { useAppStore } from "@/renderer/state/appStore";
import { presentThreadRemoval } from "@/renderer/state/threadRemovalPresentation";
import { removeConfirmedHostThread } from "@/renderer/state/hostThreadRowRemoval";
import { useDevTerminalStore } from "@/renderer/state/devTerminalStore";
import { findExperimentByThreadId } from "@/renderer/state/experimentStore";
import { useFileEditorStore } from "@/renderer/state/fileEditorStore";
import { useGitStore } from "@/renderer/state/gitStore";
import { usePanelStore } from "@/renderer/state/panelStore";
import { entityHost, intentHost, isSameHost } from "@/renderer/state/entityHost";
import { useWorktreeDeleteStore } from "@/renderer/state/worktreeDeleteStore";
import { resolveWorktreeBranch, worktreeLabel } from "@/renderer/utils/gitHelpers";
import { closeThreads, runShellScriptToCompletion } from "@/renderer/utils/shellUtils";
import { showGitActionError } from "./gitCommandRunner";
import { hasNoRepositoryAtRoot } from "@/renderer/state/projectRepositories/projectRepositoriesStore";
import {
  askAfterRefusal,
  isWorkAtRiskRefusal,
} from "@/renderer/state/projectRepositories/workAtRiskRefusal";
import {
  mayHoldRepositories,
  type RepositoryWorkConsent,
} from "@/renderer/state/projectRepositories/worktreeRemoval";
import {
  loadWorktreeRepositories,
  readWorktreeRepositories,
} from "@/renderer/state/projectRepositories/worktreeRepositoriesStore";
import { cancelQueuedWorktreeSetup } from "./worktreeLaunchActions";

function refreshProjectBranches(project: Project): void {
  if (hasNoRepositoryAtRoot(project.id)) return;
  void readBridge()
    .gitListBranches({ projectLocation: project.location, includeRemote: true })
    .then((branches) => useGitStore.getState().setBranches(project.id, branches))
    .catch(() => undefined);
}

export async function performWorktreeRemoval(
  project: Project,
  worktreePath: string,
  worktreeBranch?: string,
  expectedOwnerToken?: string,
  consent: RepositoryWorkConsent = {},
): Promise<boolean> {
  const isDetached = useGitStore
    .getState()
    .worktrees[project.id]?.some(
      (worktree) => worktree.path === worktreePath && worktree.branch === "",
    );
  // A detached worktree no longer owns the branch its threads remember, which
  // another checkout may be using. An owner token still has to name its branch.
  const resolvedWorktreeBranch =
    isDetached && !expectedOwnerToken
      ? undefined
      : resolveWorktreeBranch(project.id, worktreePath, worktreeBranch);

  if (
    mayHoldRepositories(project.id, worktreePath) &&
    !readWorktreeRepositories(project.id, worktreePath)
  ) {
    await loadWorktreeRepositories(project.id, worktreePath);
  }
  // Its branches are in several repositories, which only the host knows.
  const isRepositorySet =
    readWorktreeRepositories(project.id, worktreePath)?.some(
      (repository) => repository.repositoryId !== ROOT_REPOSITORY_ID,
    ) ?? false;

  await prepareWorktreeRemoval(project, worktreePath);

  try {
    await readBridge().gitRemoveWorktree({
      projectLocation: project.location,
      path: worktreePath,
      force: true,
      deleteBranch: isRepositorySet,
      ...consent,
      ...(resolvedWorktreeBranch ? { expectedBranch: resolvedWorktreeBranch } : {}),
      ...(expectedOwnerToken ? { expectedOwnerToken } : {}),
    });
  } catch (err: unknown) {
    if (isWorkAtRiskRefusal(err)) {
      const threadIds = useAppStore
        .getState()
        .threads.filter(
          (thread) => thread.projectId === project.id && thread.worktreePath === worktreePath,
        )
        .map((thread) => thread.id);
      askAboutWorktree(project.id, worktreePath, threadIds, resolvedWorktreeBranch, err);
      return false;
    }
    const detail = errorDetail(err);
    if (!detail.toLowerCase().includes("not found")) {
      console.warn(`[renderer] failed to remove worktree ${worktreePath}:`, detail);
      toast.danger(detail || i18n._(msg`Unable to remove worktree.`));
      return false;
    }
  }

  if (resolvedWorktreeBranch && !isRepositorySet) {
    // Force-delete unless an unmerged PR exists. A merged PR (the purple badge)
    // is safe to drop even when git's local history doesn't show it as merged
    // (squash/rebase merges), and a branch with no PR at all shouldn't nag the
    // user with a "not fully merged" error. Only an open/draft/closed PR -- work
    // that was meant to land but hasn't -- soft-deletes so the user is prompted
    // before discarding it.
    const prState = useGitStore.getState().prData[worktreePath]?.state;
    const hasUnmergedPr = prState !== undefined && prState !== "merged";
    try {
      await readBridge().gitDeleteBranch({
        projectLocation: project.location,
        branch: resolvedWorktreeBranch,
        force: !hasUnmergedPr,
        ...(expectedOwnerToken ? { expectedOwnerToken } : {}),
      });
    } catch (err: unknown) {
      const detail = errorDetail(err);
      if (detail.includes("not fully merged")) {
        useWorktreeDeleteStore.getState().setDialog({
          kind: "branch-unmerged",
          projectId: project.id,
          worktreeBranch: resolvedWorktreeBranch,
          error: detail,
        });
        return false;
      }
      if (!detail.toLowerCase().includes("not found")) {
        console.warn(`[renderer] failed to delete branch ${resolvedWorktreeBranch}:`, detail);
        return false;
      }
    }

    refreshProjectBranches(project);
  }
  return true;
}

/** The host refused to lose work, so the user decides with the current list. */
function askAboutWorktree(
  projectId: string,
  worktreePath: string,
  threadIds: string[],
  worktreeBranch: string | undefined,
  error: unknown,
): void {
  askAfterRefusal(
    {
      kind: "worktree",
      projectId,
      worktreePath,
      worktreeBranch: worktreeLabel(projectId, worktreePath, worktreeBranch),
      threadIds,
      hasWorkAtRisk: true,
    },
    error,
  );
}

export async function forceDeleteBranch(projectId: string, branch: string): Promise<boolean> {
  const project = useAppStore.getState().projects.find((candidate) => candidate.id === projectId);
  if (!project) return false;

  try {
    await readBridge().gitDeleteBranch({
      projectLocation: project.location,
      branch,
      force: true,
    });
  } catch (error) {
    showGitActionError(error);
    return false;
  }

  refreshProjectBranches(project);
  return true;
}

export async function prepareWorktreeRemoval(
  project: Project,
  worktreePath: string,
): Promise<void> {
  cancelQueuedWorktreeSetup(project, worktreePath);

  const cleanupScript = project.scripts?.cleanupScript;
  if (cleanupScript) {
    const wtLocation = buildWorktreeLocation(project.location, worktreePath);
    const cleanupShellId = `shell:${crypto.randomUUID()}`;
    await runShellScriptToCompletion(cleanupShellId, wtLocation, cleanupScript).catch((error) => {
      console.warn(`[renderer] cleanup script failed for ${worktreePath}:`, error);
    });
  }

  dismissWorktreeUi(worktreePath);
}

/** Drop renderer-only surfaces for a worktree the host has already removed. */
export function dismissWorktreeUi(worktreePath: string): void {
  const termStore = useDevTerminalStore.getState();
  const removedTabIds = termStore.removeTabsForWorktree(worktreePath);
  void closeThreads(removedTabIds);

  if (termStore.source === "project" && termStore.activeWorktreePath === worktreePath) {
    termStore.closePanel();
  }

  useGitStore.getState().clearWorktreeStatus(worktreePath);

  const panelStore = usePanelStore.getState();
  const { gitReviewContext, filesPanelContext } = panelStore;
  if (gitReviewContext?.worktreePath === worktreePath) {
    panelStore.setGitOverlayOpen(false);
    panelStore.setGitReviewContext(null);
  }
  if (filesPanelContext?.worktreePath === worktreePath) {
    panelStore.setFilesPanelContext(null);
    useFileEditorStore.getState().clearSession();
  }
}

export interface OwnedWorktreeGroup {
  readonly projectId: string;
  readonly worktreePath: string;
  readonly threadIds: readonly string[];
}

/**
 * Collect every thread ID linked to `(projectId, worktreePath)` — including
 * archived threads — preserving any leading `seedIds` order without duplicates.
 */
export function linkedWorktreeThreadIds(
  allThreads: readonly Thread[],
  projectId: string,
  worktreePath: string,
  seedIds: readonly string[] = [],
  caseInsensitive?: boolean,
): string[] {
  const ids = new Set<string>(seedIds);
  if (!worktreePath) return [...ids];
  const isCaseInsensitive =
    caseInsensitive ??
    useAppStore.getState().projects.find((project) => project.id === projectId)?.location.kind ===
      "windows";
  const targetKey = normalizeWorktreePathForComparison(worktreePath, isCaseInsensitive);
  for (const thread of allThreads) {
    if (
      thread.projectId === projectId &&
      thread.worktreePath &&
      normalizeWorktreePathForComparison(thread.worktreePath, isCaseInsensitive) === targetKey
    ) {
      ids.add(thread.id);
    }
  }
  return [...ids];
}

/**
 * Identify worktrees whose every visible thread in `allThreads` belongs to
 * `targetThreads`. Used when bulk-removing threads with owned worktrees.
 */
export function collectOwnedWorktrees(
  targetThreads: readonly Thread[],
  allThreads: readonly Thread[],
): OwnedWorktreeGroup[] {
  const targetIds = new Set(targetThreads.map((thread) => thread.id));
  const owned = new Map<string, OwnedWorktreeGroup>();
  for (const thread of targetThreads) {
    if (!thread.worktreePath) continue;
    const isCaseInsensitive =
      useAppStore.getState().projects.find((project) => project.id === thread.projectId)?.location
        .kind === "windows";
    const key = `${thread.projectId}\0${normalizeWorktreePathForComparison(thread.worktreePath, isCaseInsensitive)}`;
    if (owned.has(key)) continue;
    const siblingIds = linkedWorktreeThreadIds(
      allThreads,
      thread.projectId,
      thread.worktreePath,
      [],
      isCaseInsensitive,
    );
    if (siblingIds.length > 0 && siblingIds.every((id) => targetIds.has(id))) {
      owned.set(key, {
        projectId: thread.projectId,
        worktreePath: thread.worktreePath,
        threadIds: siblingIds,
      });
    }
  }
  return [...owned.values()];
}

export function cleanupRemovedWorktreeUi(
  worktrees: ReadonlyArray<{ readonly projectId: string; readonly worktreePath: string }>,
): void {
  if (worktrees.length === 0) return;
  const projects = useAppStore.getState().projects;
  for (const { projectId, worktreePath } of worktrees) {
    const project = projects.find((entry) => entry.id === projectId);
    if (project) cancelQueuedWorktreeSetup(project, worktreePath);
    dismissWorktreeUi(worktreePath);
  }
}

export function forgetRemovedWorktreeGroup(
  projectId: string,
  worktreePath: string,
  threadIds: readonly string[],
): void {
  const project = useAppStore.getState().projects.find((entry) => entry.id === projectId);
  if (project) cancelQueuedWorktreeSetup(project, worktreePath);
  // Through the owning host's catalog: a paired host keeps its own copy of the
  // rows, which would mirror a store-only removal straight back into view.
  const host = entityHost(project);
  if (host) host.removeConfirmedThreads(threadIds);
  else
    for (const threadId of threadIds)
      removeConfirmedHostThread({
        viewThreadId: threadId,
        hostThreadId: threadId,
        visualHostId: undefined,
      });
  dismissWorktreeUi(worktreePath);
}

export interface WorktreeGroupRemovalOptions extends RepositoryWorkConsent {
  /** Thread deletion can proceed without the checkout on a pre-cleanup refusal. */
  readonly onThreadsChanged?: () => void;
}

export function deleteWorktreeGroup(
  projectId: string,
  worktreePath: string,
  threadIds: string[],
  options: WorktreeGroupRemovalOptions = {},
): void {
  const { onThreadsChanged, ...consent } = options;
  if (threadIds.some((threadId) => findExperimentByThreadId(threadId))) return;
  const app = useAppStore.getState();
  const project = app.projects.find((p) => p.id === projectId);
  if (!project) {
    onThreadsChanged?.();
    return;
  }

  const threadIdSet = new Set(threadIds);
  const groupThreads = app.threads.filter((thread) => threadIdSet.has(thread.id));
  const sampleThread = groupThreads.find((thread) => thread.worktreeBranch);
  const onRejected = (error: unknown) => {
    if (
      onThreadsChanged &&
      error instanceof RemoteClientError &&
      error.status === 409 &&
      (error.code === "worktree_threads_changed" || error.code === "thread_stop_unconfirmed")
    ) {
      onThreadsChanged();
      return;
    }
    if (isWorkAtRiskRefusal(error)) {
      askAboutWorktree(projectId, worktreePath, threadIds, sampleThread?.worktreeBranch, error);
      return;
    }
    toast.danger(errorDetail(error) || i18n._(msg`Unable to remove worktree.`));
  };

  // The host that owns the project removes the group: it closes the threads,
  // runs cleanup and removes the worktree and branch. This client only
  // dismisses its own surfaces on the host's confirmation; a client-only
  // delete would leave durable rows pointing at a deleted worktree.
  const host = intentHost(project);
  // The group command needs a thread. A folder of several repositories without
  // one is removed as a worktree, which the host checks the same way.
  const isEmptyFolder =
    threadIds.length === 0 && mayHoldRepositories(projectId, worktreePath) === true;
  if (host && !isEmptyFolder) {
    const hostThreadIds = groupThreads.flatMap((thread) => {
      const threadHost = entityHost(thread);
      return threadHost && isSameHost(threadHost, host) ? [threadHost.hostId] : [];
    });
    if (hostThreadIds.length !== threadIds.length) {
      if (onThreadsChanged) {
        onThreadsChanged();
      } else {
        toast.danger(
          i18n._(msg`The threads linked to this worktree changed. Refresh and try again.`),
        );
      }
      return;
    }
    const releases = threadIds.map((threadId) => host.pinThread(threadId));
    void presentThreadRemoval(threadIds, () =>
      host.sendThreadCommand({
        kind: "delete-worktree-group",
        threadId: hostThreadIds[0]!,
        projectId: host.hostId,
        worktreePath,
        threadIds: hostThreadIds,
        ...consent,
      }),
    )
      .then(() => forgetRemovedWorktreeGroup(projectId, worktreePath, threadIds))
      .catch(onRejected)
      .finally(() => {
        for (const release of releases) release();
      });
    return;
  }
  for (const threadId of threadIds) {
    app.deleteThread(threadId);
  }

  void (async () => {
    await closeThreads(threadIds);
    await performWorktreeRemoval(
      project,
      worktreePath,
      sampleThread?.worktreeBranch,
      undefined,
      // Stated even when empty: the host then refuses to delete work that
      // nobody was shown, and the user is asked.
      { confirmedRepositoryWork: [], ...consent },
    );
  })();
}
