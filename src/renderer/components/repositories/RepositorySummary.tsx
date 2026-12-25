import { createContext, useContext, useEffect, useRef, type ReactNode } from "react";
import { DiffStat } from "@/renderer/components/common/DiffStat";
import {
  useRepositoryChanges,
  useThreadRepositories,
  type ThreadRepository,
} from "@/renderer/hooks/useThreadRepositories";
import { useGitStore } from "@/renderer/state/gitStore";
import { useProjectRepositoriesStore } from "@/renderer/state/projectRepositories/projectRepositoriesStore";
import { refreshRepositoryStatuses } from "@/renderer/state/projectRepositories/repositoryStatuses";

interface RepositoryDiff {
  readonly id: string;
  readonly name: string;
  readonly insertions: number;
  readonly deletions: number;
}

export interface RepositorySummary {
  /** The repositories of the thread's worktree. Empty for the project's own checkout. */
  readonly names: string;
  readonly insertions: number;
  readonly deletions: number;
  readonly changed: readonly RepositoryDiff[];
}

const RepositorySummaryContext = createContext<RepositorySummary | undefined>(undefined);

/** Undefined where one repository is shown, which then looks as it always has. */
export function useRepositorySummary(): RepositorySummary | undefined {
  return useContext(RepositorySummaryContext);
}

function joinNames(repositories: readonly ThreadRepository[]): string {
  return repositories.map((entry) => entry.repository.name).join(", ");
}

export function useWorktreeRepositoryNames(
  projectId: string,
  worktreePath: string | undefined,
): string {
  const thread = useThreadRepositories(worktreePath ? projectId : undefined, worktreePath);
  return joinNames(thread.named);
}

/**
 * Adds up the repositories of one sidebar row for the badges and labels inside
 * it. A project's own checkout is looked at only when its list is already known
 * or its folder is no repository, so a list of ordinary projects asks nothing.
 */
export function RepositorySummaryProvider(props: {
  projectId: string;
  worktreePath: string | undefined;
  /** A change in it, such as a finished turn, reads the statuses again. */
  version?: string;
  children: ReactNode;
}) {
  const { projectId, worktreePath, version } = props;
  const isPlainFolder = useGitStore((state) => state.statuses[projectId]?.isRepo === false);
  const isKnownMulti = useProjectRepositoriesStore((state) => {
    const layout = state.entries[projectId]?.data?.layout;
    return layout !== undefined && layout !== "single";
  });
  const applies = worktreePath !== undefined || isPlainFolder || isKnownMulti;
  const thread = useThreadRepositories(applies ? projectId : undefined, worktreePath);
  const changes = useRepositoryChanges(thread.repositories, thread.isMulti, { isPassive: true });
  const seenVersion = useRef(version);
  useEffect(() => {
    if (seenVersion.current === version) return;
    seenVersion.current = version;
    void refreshRepositoryStatuses(projectId, worktreePath);
  }, [projectId, version, worktreePath]);

  let summary: RepositorySummary | undefined;
  if (thread.isMulti) {
    const changed = changes.flatMap(({ repository, status }) => {
      const insertions = status?.totalInsertions ?? 0;
      const deletions = status?.totalDeletions ?? 0;
      return insertions || deletions
        ? [{ id: repository.id, name: repository.name, insertions, deletions }]
        : [];
    });
    summary = {
      names: worktreePath ? joinNames(thread.named) : "",
      insertions: changed.reduce((sum, entry) => sum + entry.insertions, 0),
      deletions: changed.reduce((sum, entry) => sum + entry.deletions, 0),
      changed,
    };
  }
  return (
    <RepositorySummaryContext.Provider value={summary}>
      {props.children}
    </RepositorySummaryContext.Provider>
  );
}

/** The combined total, split by repository. */
export function RepositoryDiffs(props: { repositories: readonly RepositoryDiff[] }) {
  return (
    <span className="flex flex-col gap-0.5">
      {props.repositories.map((entry) => (
        <span key={entry.id} className="flex items-center justify-between gap-3">
          <span className="truncate">{entry.name}</span>
          <DiffStat insertions={entry.insertions} deletions={entry.deletions} />
        </span>
      ))}
    </span>
  );
}

export function RepositoryNames(props: { className?: string }) {
  const names = useRepositorySummary()?.names;
  if (!names) return null;
  return <span className={`truncate text-muted/70 ${props.className ?? ""}`}>{names}</span>;
}
