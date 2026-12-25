import { useState } from "react";
import { useLingui } from "@lingui/react/macro";
import type { Project } from "@/shared/contracts";
import { friendlyError } from "@/shared/messages";
import {
  addRepositoriesToThread,
  resolveSelections,
} from "@/renderer/actions/repositoryWorktreeActions";
import { isRemoteCommandOutcomeUncertainError } from "@/renderer/actions/threadCommandOutcomeActions";
import { Button } from "@/renderer/components/common/Button";
import { useProjectRepositories } from "@/renderer/hooks/useProjectRepositories";
import {
  choosableRepositories,
  namesLabel,
} from "@/renderer/state/projectRepositories/repositorySelection";
import { RepositoryMenu } from "./RepositoryMenu";
import { RepositoryPicker } from "./RepositoryPicker";
import { blockedChoices, isUsable, useRepositoryChoices } from "./useRepositoryChoices";
import { useWorktreeControl } from "./useWorktreeControl";

/**
 * The repositories of a worktree. Those in use stay; others can be added while
 * the thread runs. Closing the menu adds nothing. Renders nothing for a
 * project with one repository.
 */
export function WorktreeRepositoryControl(props: {
  project: Project;
  worktreePath: string;
  branch: string | undefined;
}) {
  const { project, worktreePath } = props;
  const { t } = useLingui();
  const [isOpen, setIsOpen] = useState(false);
  const control = useWorktreeControl(project.id, worktreePath);
  if (!control) return null;
  const { names } = control;
  const { branch } = props;
  const text = branch
    ? t({
        message: `${names} on ${branch}`,
        comment: "Repository names and the branch the thread works on",
      })
    : names;
  return (
    <RepositoryMenu
      projectId={project.id}
      label={t`Repositories`}
      text={text}
      isOpen={isOpen}
      onOpenChange={setIsOpen}
    >
      <AddRepositoriesPicker
        project={project}
        worktreePath={worktreePath}
        locked={new Map([...control.locked].map(([id, own]) => [id, own ?? branch ?? ""]))}
        onClose={() => setIsOpen(false)}
      />
    </RepositoryMenu>
  );
}

/** Mounted with the open menu, so what was ticked is forgotten when it closes. */
function AddRepositoriesPicker(props: {
  project: Project;
  worktreePath: string;
  locked: ReadonlyMap<string, string>;
  onClose: () => void;
}) {
  const { project, worktreePath, locked, onClose } = props;
  const { t } = useLingui();
  const { data } = useProjectRepositories(project.id);
  const [selected, setSelected] = useState<readonly string[]>([]);
  const [bases, setBases] = useState<Readonly<Record<string, string>>>({});
  const [isAdding, setIsAdding] = useState(false);
  const [error, setError] = useState<string>();
  /** Continues an addition whose answer was lost, for as long as it is the same one. */
  const [attemptKey, setAttemptKey] = useState<string>();
  const choices = useRepositoryChoices({
    project,
    repositories: choosableRepositories(data),
    selected,
    bases,
    locked,
  });
  const adding = choices.filter((choice) => choice.isSelected && isUsable(choice));

  async function add() {
    setIsAdding(true);
    setError(undefined);
    const operationKey = attemptKey ?? crypto.randomUUID();
    try {
      const selections = await resolveSelections(
        project,
        adding.map((choice) => choice.repository),
        bases,
        false,
      );
      await addRepositoriesToThread(project, worktreePath, selections, operationKey);
      onClose();
    } catch (cause) {
      setError(friendlyError(cause));
      setAttemptKey(isRemoteCommandOutcomeUncertainError(cause) ? operationKey : undefined);
      setIsAdding(false);
    }
  }

  const names = namesLabel(adding.map((choice) => choice.repository.name));
  return (
    <RepositoryPicker
      choices={choices}
      onClose={onClose}
      actions={{
        onToggle: (id, isSelected) => {
          setAttemptKey(undefined);
          setSelected((current) =>
            isSelected
              ? [...current.filter((entry) => entry !== id), id]
              : current.filter((entry) => entry !== id),
          );
        },
        onChooseBase: (ids, branch) => {
          setAttemptKey(undefined);
          setBases((current) => ({
            ...current,
            ...Object.fromEntries(ids.map((id) => [id, branch])),
          }));
        },
      }}
      {...(adding.length > 0
        ? {
            footer: (
              <div className="flex shrink-0 flex-col gap-1.5">
                {error ? (
                  <p role="alert" className="break-words px-2 text-xs text-danger">
                    {error}
                  </p>
                ) : null}
                <Button
                  variant="tertiary"
                  className="w-full"
                  isPending={isAdding}
                  isDisabled={isAdding || blockedChoices(adding).length > 0}
                  onPress={() => void add()}
                >
                  <span className="min-w-0 truncate">{t`Add ${names}`}</span>
                </Button>
              </div>
            ),
          }
        : {})}
    />
  );
}
