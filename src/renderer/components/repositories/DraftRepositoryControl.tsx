import { useEffect, useEffectEvent } from "react";
import { plural } from "@lingui/core/macro";
import { GitFork } from "lucide-react";
import { Trans, useLingui } from "@lingui/react/macro";
import { loadRepositoryBranches } from "@/renderer/state/projectRepositories/repositoryBranches";
import { namesLabel } from "@/renderer/state/projectRepositories/repositorySelection";
import { RepositoryMenu } from "./RepositoryMenu";
import { RepositoryPicker } from "./RepositoryPicker";
import type { DraftRepositories } from "./useDraftRepositories";
import {
  blockedChoices,
  isUsable,
  unreadableChoices,
  type RepositoryChoice,
} from "./useRepositoryChoices";

/** Stands in for the mode button where a worktree is the only way to work. */
export function WorktreeOnlyLabel() {
  return (
    <span className="poracode-composer-static h-[1.625rem]! gap-1! px-2 text-xs!">
      <GitFork className="size-3 text-muted" aria-hidden />
      <Trans>Worktree</Trans>
    </span>
  );
}

/** Chooses the repositories of a new thread and the branch each starts from. */
export function DraftRepositoryControl(props: {
  repositories: DraftRepositories;
  mode: "branch" | "worktree";
  isDisabled?: boolean;
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
}) {
  const { repositories, mode, isOpen, onOpenChange } = props;
  const { t } = useLingui();
  const { choices } = repositories;
  const inWorktree = mode === "worktree";
  const selectionText = useSelectionText(choices.used);
  const branchText = useBranchText(choices.all);
  const readFailedAgain = useEffectEvent(() => {
    const failed = inWorktree ? unreadableChoices(choices.used) : [];
    if (failed.length > 0) void loadRepositoryBranches(failed.map((choice) => choice.project));
  });
  useEffect(() => {
    if (isOpen) readFailedAgain();
  }, [isOpen]);
  return (
    <RepositoryMenu
      projectId={repositories.data?.projectId}
      label={t`Repositories`}
      text={inWorktree ? selectionText : branchText}
      isDanger={inWorktree && blockedChoices(choices.used).length > 0}
      isDisabled={props.isDisabled ?? false}
      isOpen={isOpen}
      onOpenChange={onOpenChange}
    >
      <RepositoryPicker
        choices={inWorktree ? choices.listed : choices.all}
        {...(inWorktree ? { actions: repositories.actions } : {})}
        onClose={() => onOpenChange(false)}
      />
    </RepositoryMenu>
  );
}

/** `api, web-app +5 from main`. */
function useSelectionText(choices: readonly RepositoryChoice[]): string {
  const { t } = useLingui();
  const selected = choices.filter((choice) => choice.isSelected && isUsable(choice));
  if (selected.length === 0) return t`Choose repositories`;
  const blocked = blockedChoices(selected);
  if (blocked.length > 0) {
    const blockedNames = namesLabel(blocked.map((choice) => choice.repository.name));
    return t({
      message: `${blockedNames} needs a branch`,
      comment: "One or more repository names, for example: web-app needs a branch",
    });
  }
  const unreadable = unreadableChoices(selected);
  if (unreadable.length > 0) {
    const name = namesLabel(unreadable.map((choice) => choice.repository.name));
    return t`${name}: couldn't read the branches`;
  }
  const names = namesLabel(selected.map((choice) => choice.repository.name));
  const bases = new Set(selected.map((choice) => choice.base.name).filter(Boolean));
  if (bases.size === 0) return names;
  if (bases.size === 1) {
    const [branch] = bases;
    return t({
      message: `${names} from ${branch}`,
      comment: "Repository names and the branch their worktrees start from",
    });
  }
  const count = bases.size;
  return t({
    message: `${names} from ${count} branches`,
    comment: "Repository names; count is always 2 or more",
  });
}

/** One branch name when all repositories are on it, else how many are on how many. */
function useBranchText(choices: readonly RepositoryChoice[]): string {
  const { t } = useLingui();
  const usable = choices.filter(isUsable);
  const onBranch = usable.filter((choice) => choice.base.name);
  const branches = new Set(onBranch.map((choice) => choice.base.name));
  const [branch] = branches;
  if (branch === undefined) return namesLabel(usable.map((choice) => choice.repository.name));
  // A repository with a detached HEAD is on no branch, so it is not counted.
  const repositoryCount = onBranch.length;
  const branchCount = branches.size;
  if (branchCount > 1) {
    return t({
      message: `${repositoryCount} repos on ${branchCount} branches`,
      comment: "Both counts are always 2 or more",
    });
  }
  if (repositoryCount === usable.length) return branch;
  return t`${plural(repositoryCount, { one: `# repo on ${branch}`, other: `# repos on ${branch}` })}`;
}
