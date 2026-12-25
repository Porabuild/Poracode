import type { Project, ProjectRepositories } from "@/shared/contracts";
import { useProjectRepositories } from "@/renderer/hooks/useProjectRepositories";
import { changedFileCount, useRepositoryChanges } from "@/renderer/hooks/useThreadRepositories";
import { useGitStore } from "@/renderer/state/gitStore";
import {
  defaultSelection,
  MAX_PRESELECTED_REPOSITORIES,
  repositoryControlKind,
  type RepositoryControlKind,
} from "@/renderer/state/projectRepositories/repositorySelection";
import {
  repositoryDraft,
  updateRepositoryDraft,
  useRepositorySelectionStore,
} from "@/renderer/state/projectRepositories/repositorySelectionStore";
import type { RepositoryPickerActions } from "./RepositoryPicker";
import {
  blockedChoices,
  isUsable,
  useLaunchChoices,
  type LaunchChoices,
} from "./useRepositoryChoices";

export interface DraftRepositories {
  readonly kind: RepositoryControlKind;
  readonly data: ProjectRepositories | undefined;
  /** The folder has no checkout of its own, so there is no Branch mode. */
  readonly worktreeOnly: boolean;
  readonly choices: LaunchChoices;
  /** A selected repository, or the project's own, has uncommitted changes to copy. */
  readonly canBringChanges: boolean;
  /** A new worktree cannot start with this selection. */
  readonly isBlocked: boolean;
  readonly actions: Required<RepositoryPickerActions>;
}

/** What the next thread of a project with several repositories will use. */
export function useDraftRepositories(
  project: Project,
  input: { enabled: boolean; mode: "branch" | "worktree"; bringChanges: boolean },
): DraftRepositories {
  const { data } = useProjectRepositories(input.enabled ? project.id : undefined);
  const known = input.enabled ? data : undefined;
  const kind = repositoryControlKind(known);
  const draft = useRepositorySelectionStore((state) => repositoryDraft(state.drafts, project.id));
  const inUse = kind === "none" ? undefined : known;
  const selected = draft.selected ?? (inUse ? defaultSelection(inUse) : []);
  const worktreeOnly = inUse?.layout === "separate";
  const inBranchMode = kind === "branch-only" || (input.mode === "branch" && !worktreeOnly);
  const choices = useLaunchChoices({
    project,
    data: inUse,
    selected,
    bases: draft.bases,
    withChanges: inBranchMode || input.bringChanges,
  });

  // The project's own status is read without asking.
  const usable = choices.all.filter((choice) => isUsable(choice) && !choice.isRequired);
  const watched = inBranchMode
    ? usable.length <= MAX_PRESELECTED_REPOSITORIES
      ? usable
      : []
    : usable.filter((choice) => choice.isSelected);
  const changes = useRepositoryChanges(watched, watched.length > 0);
  const ownStatus = useGitStore((state) => state.statuses[project.id]);
  const hasOwnChanges = inUse?.layout === "superproject" && changedFileCount(ownStatus) > 0;

  return {
    kind,
    data: inUse,
    worktreeOnly,
    choices,
    canBringChanges: hasOwnChanges || changes.some((entry) => changedFileCount(entry.status) > 0),
    isBlocked: choices.used.length === 0 || blockedChoices(choices.used).length > 0,
    actions: {
      onToggle: (repositoryId, isSelected) =>
        updateRepositoryDraft(project.id, {
          selected: isSelected
            ? [...selected.filter((id) => id !== repositoryId), repositoryId]
            : selected.filter((id) => id !== repositoryId),
        }),
      onChooseBase: (repositoryIds, branch) =>
        updateRepositoryDraft(project.id, {
          bases: {
            ...draft.bases,
            ...Object.fromEntries(repositoryIds.map((id) => [id, branch])),
          },
        }),
    },
  };
}
