import { runGitActionWithFeedback } from "@/renderer/actions/gitActionFeedback";
import { runGitSyncCommand, showGitActionError } from "@/renderer/actions/gitCommandRunner";
import type { RepositoryChanges } from "@/renderer/hooks/useThreadRepositories";
import {
  readRepositoryDetails,
  readRepositoryStatus,
} from "@/renderer/state/projectRepositories/repositoryStatuses";
import { repositoryScopeOf } from "@/renderer/state/projectRepositories/repositoryScope";

export function refreshReviewedRepository(entry: RepositoryChanges): Promise<void> {
  return repositoryScopeOf(entry.project)
    ? readRepositoryDetails(entry.project)
    : readRepositoryStatus(entry.project);
}

/** Commits that its remote does not have, or a branch that was never pushed. */
export function hasUnpushedBranch({ status }: RepositoryChanges): boolean {
  return Boolean(status?.hasRemote && (status.ahead > 0 || !status.tracking));
}

/**
 * Commits to push, for repositories the user has not just committed in. A new
 * thread's branch was never pushed either, but holds nothing until it moves on.
 */
export function hasCommitsToPush({ project, status }: RepositoryChanges): boolean {
  if (!status?.hasRemote) return false;
  if (status.tracking) return status.ahead > 0;
  const baseCommit = repositoryScopeOf(project)?.checkout?.baseCommit;
  return Boolean(baseCommit && status.headSha && status.headSha !== baseCommit);
}

/** A branch that is also behind has to pull first. */
export function publishCommand({ status }: RepositoryChanges): "push" | "sync" {
  return status?.tracking && status.behind > 0 ? "sync" : "push";
}

/** Pushes this one repository from the grouped list. */
export function publishRepository(entry: RepositoryChanges): void {
  const command = publishCommand(entry);
  const projectLocation = entry.project.location;
  runGitActionWithFeedback({
    projectId: entry.project.id,
    flag: "isSyncing",
    phase: command === "push" ? "pushing" : "syncing",
    run: async () => {
      try {
        await runGitSyncCommand(
          command === "push"
            ? { command, projectLocation, setUpstream: !entry.status?.tracking }
            : { command, projectLocation },
        );
      } catch (error) {
        showGitActionError(error, { logPrefix: "[git] repository push failed" });
      }
      await refreshReviewedRepository(entry);
    },
  });
}
