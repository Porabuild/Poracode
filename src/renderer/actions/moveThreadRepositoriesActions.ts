import { toast } from "@heroui/react";
import { msg } from "@lingui/core/macro";
import type { Project, RepositorySelection } from "@/shared/contracts";
import { friendlyError } from "@/shared/messages";
import { i18n } from "@/renderer/i18n/i18n";
import { useAppStore } from "@/renderer/state/appStore";
import { useMoveThreadDialogStore } from "@/renderer/state/projectRepositories/moveThreadDialogStore";
import {
  hasKnownRepositories,
  loadProjectRepositories,
  useProjectRepositoriesStore,
} from "@/renderer/state/projectRepositories/projectRepositoriesStore";
import { repositoryControlKind } from "@/renderer/state/projectRepositories/repositorySelection";
import { refreshRepositoryStatuses } from "@/renderer/state/projectRepositories/repositoryStatuses";
import { moveThreadToRepositoryWorktree } from "@/renderer/state/projectRepositories/repositoryWorktreeBridge";
import {
  loadWorktreeRepositories,
  readWorktreeRepositories,
  useWorktreeRepositoriesStore,
  worktreeRepositoriesKey,
} from "@/renderer/state/projectRepositories/worktreeRepositoriesStore";
import { moveThreadToWorktree } from "./moveThreadToWorktreeActions";
import { initializeRepositoryWorktree } from "./repositoryWorktreeActions";

/**
 * Moves a thread to a worktree. A project with several repositories first asks
 * which of them move; any other project moves as it always has.
 */
export async function requestMoveThreadToWorktree(
  threadId: string,
  withChanges: boolean,
): Promise<void> {
  const { threads } = useAppStore.getState();
  const thread = threads.find((entry) => entry.id === threadId);
  if (!thread || thread.worktreePath) return;
  const read = () => useProjectRepositoriesStore.getState().entries[thread.projectId];
  if (!read()?.data) await loadProjectRepositories(thread.projectId);
  const entry = read();
  if (!entry?.data && hasKnownRepositories(thread.projectId)) {
    // Moving only the project's own repository would leave the others behind.
    toast.danger(
      friendlyError(
        entry?.error ?? new Error(i18n._(msg`Couldn't look for repositories in this folder.`)),
      ),
    );
    return;
  }
  if (repositoryControlKind(entry?.data) === "none") {
    await moveThreadToWorktree(threadId, withChanges);
    return;
  }
  if (thread.status === "launching") {
    toast.info(i18n._(msg`Wait for the thread to finish starting before moving it to a worktree.`));
    return;
  }
  useMoveThreadDialogStore.setState({ request: { threadId, withChanges } });
}

/** The host stops the agent, makes the worktrees, moves the changes and resumes. */
export async function moveThreadWithRepositories(
  project: Project,
  input: {
    threadId: string;
    selections: readonly RepositorySelection[];
    withChanges: boolean;
    operationKey: string;
  },
): Promise<void> {
  const { worktreePath, branch, changesTransferred, changesKeptIn } =
    await moveThreadToRepositoryWorktree({ ...input, selections: [...input.selections] });
  useAppStore.getState().setThreadWorktree(input.threadId, worktreePath, branch);
  void setUpMovedThread(project, worktreePath);
  void refreshRepositoryStatuses(project.id);
  const names = changesKeptIn?.join(", ");
  const options = names
    ? { description: i18n._(msg`Changes also remain in the original folder of ${names}.`) }
    : undefined;
  if (input.withChanges && changesTransferred === false) {
    const newBranch = branch;
    toast.danger(
      i18n._(
        msg`Created a worktree on "${newBranch}", but the changes conflicted and remain in a git stash — resolve them in the worktree.`,
      ),
      options,
    );
  } else {
    toast.success(i18n._(msg`Moved the thread to a new worktree on "${branch}".`), options);
  }
}

/** The host leaves the setup scripts of a move to the client that asked for it. */
async function setUpMovedThread(project: Project, worktreePath: string): Promise<void> {
  await loadWorktreeRepositories(project.id, worktreePath);
  const repositories = readWorktreeRepositories(project.id, worktreePath);
  if (repositories) {
    initializeRepositoryWorktree(project, worktreePath, repositories);
    return;
  }
  const { entries } = useWorktreeRepositoriesStore.getState();
  toast.danger(friendlyError(entries[worktreeRepositoriesKey(project.id, worktreePath)]?.error));
}
