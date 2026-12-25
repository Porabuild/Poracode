import { useState } from "react";
import { Modal } from "@heroui/react";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { ROOT_REPOSITORY_ID, type Project } from "@/shared/contracts";
import { friendlyError } from "@/shared/messages";
import { moveThreadWithRepositories } from "@/renderer/actions/moveThreadRepositoriesActions";
import { resolveSelections } from "@/renderer/actions/repositoryWorktreeActions";
import { isRemoteCommandOutcomeUncertainError } from "@/renderer/actions/threadCommandOutcomeActions";
import { Button } from "@/renderer/components/common/Button";
import { useProjectRepositories } from "@/renderer/hooks/useProjectRepositories";
import {
  changedFileCount,
  useRepositoryChanges,
  useThreadRepositories,
} from "@/renderer/hooks/useThreadRepositories";
import {
  closeMoveThreadDialog,
  useMoveThreadDialogStore,
} from "@/renderer/state/projectRepositories/moveThreadDialogStore";
import { useProjectRepositoriesStore } from "@/renderer/state/projectRepositories/projectRepositoriesStore";
import {
  defaultSelection,
  launchRepositories,
  namesLabel,
} from "@/renderer/state/projectRepositories/repositorySelection";
import { useProject, useThread } from "@/renderer/state/useThread";
import { RepositoryFact } from "./RepositoryFact";
import { RepositoryPicker } from "./RepositoryPicker";
import { blockedChoices, useLaunchChoices } from "./useRepositoryChoices";

/** Confirms moving a thread of a project with several repositories to a worktree. */
export function MoveThreadDialog() {
  const request = useMoveThreadDialogStore((state) => state.request);
  const thread = useThread(request?.threadId);
  const project = useProject(thread?.projectId);
  const isOpen = request !== null && project !== undefined && !thread?.worktreePath;
  return (
    <Modal.Backdrop isOpen={isOpen} onOpenChange={(open) => !open && closeMoveThreadDialog()}>
      <Modal.Container size="sm">
        <Modal.Dialog>
          <Modal.CloseTrigger />
          <Modal.Header>
            <Modal.Heading>
              <Trans>Move to a worktree?</Trans>
            </Modal.Heading>
          </Modal.Header>
          {isOpen ? (
            <MoveThreadForm
              key={request.threadId}
              project={project}
              threadId={request.threadId}
              withChanges={request.withChanges}
            />
          ) : null}
        </Modal.Dialog>
      </Modal.Container>
    </Modal.Backdrop>
  );
}

function MoveThreadForm(props: { project: Project; threadId: string; withChanges: boolean }) {
  const { project, threadId, withChanges } = props;
  const { t } = useLingui();
  const { data } = useProjectRepositories(project.id);
  const { repositories } = useThreadRepositories(project.id, undefined);
  const statuses = useRepositoryChanges(repositories, withChanges);
  const statusErrors = useProjectRepositoriesStore((state) => state.statusErrors);
  const unread = statuses.filter((entry) => !entry.status);
  const isReading = withChanges && unread.some((entry) => !statusErrors[entry.project.id]);
  const unreadable = withChanges ? unread.filter((entry) => statusErrors[entry.project.id]) : [];
  const changed = withChanges ? statuses.filter((entry) => changedFileCount(entry.status) > 0) : [];
  const changedIds = changed
    .map((entry) => entry.repository.id)
    .filter((id) => id !== ROOT_REPOSITORY_ID);
  // Changes decide which repositories move. Without any, the user does.
  const isChoosing = !isReading && changedIds.length === 0;

  const [chosen, setChosen] = useState<readonly string[]>();
  const [bases, setBases] = useState<Readonly<Record<string, string>>>({});
  const [isMoving, setIsMoving] = useState(false);
  const [error, setError] = useState<string>();
  /** Continues a move whose answer was lost, for as long as it is the same one. */
  const [attemptKey, setAttemptKey] = useState<string>();
  const selected = isChoosing ? (chosen ?? (data ? defaultSelection(data) : [])) : changedIds;
  const choices = useLaunchChoices({ project, data, selected, bases, withChanges });
  const moving = choices.used;
  const blocked = blockedChoices(moving);
  const blockedNames = namesLabel(blocked.map((choice) => choice.repository.name));

  async function move() {
    if (!data) return;
    setIsMoving(true);
    setError(undefined);
    const operationKey = attemptKey ?? crypto.randomUUID();
    try {
      const selections = await resolveSelections(
        project,
        launchRepositories(data, selected),
        bases,
        withChanges,
      );
      await moveThreadWithRepositories(project, {
        threadId,
        selections,
        withChanges,
        operationKey,
      });
      closeMoveThreadDialog();
    } catch (cause) {
      setError(friendlyError(cause));
      setAttemptKey(isRemoteCommandOutcomeUncertainError(cause) ? operationKey : undefined);
      setIsMoving(false);
    }
  }

  return (
    <>
      <Modal.Body className="flex min-h-0 flex-col gap-3">
        {changed.length > 0 ? (
          <>
            <p>
              <Trans>These changes move with the thread.</Trans>
            </p>
            <div
              role="list"
              aria-label={t`Repositories`}
              className="flex max-h-60 flex-col gap-1 overflow-y-auto"
            >
              {changed.map((entry) => (
                <RepositoryFact key={entry.repository.id} name={entry.repository.name}>
                  <Plural
                    value={changedFileCount(entry.status)}
                    one="# changed file"
                    other="# changed files"
                  />
                </RepositoryFact>
              ))}
            </div>
          </>
        ) : null}
        {unreadable.length > 0 ? (
          <p role="alert" className="text-sm text-warning">
            {t({
              message: `${unreadable.map((entry) => entry.repository.name).join(", ")}: couldn't read changes`,
              comment: "One or more repository names, for example: web-app: couldn't read changes",
            })}
          </p>
        ) : null}
        {changed.length > 0 && !isReading && blocked.length > 0 ? (
          <p role="alert" className="text-sm text-warning">
            {t({
              message: `${blockedNames} needs a branch`,
              comment: "One or more repository names, for example: web-app needs a branch",
            })}
          </p>
        ) : null}
        {isChoosing && data ? (
          <div className="-mx-2 flex min-h-0 flex-1 flex-col">
            <RepositoryPicker
              choices={choices.listed}
              footer={null}
              onClose={closeMoveThreadDialog}
              actions={{
                onToggle: (id, isSelected) => {
                  setAttemptKey(undefined);
                  setChosen(
                    isSelected
                      ? [...selected.filter((entry) => entry !== id), id]
                      : selected.filter((entry) => entry !== id),
                  );
                },
                // Changes only fit the branch they were made on.
                ...(withChanges
                  ? {}
                  : {
                      onChooseBase: (ids: readonly string[], branch: string) => {
                        setAttemptKey(undefined);
                        setBases((current) => ({
                          ...current,
                          ...Object.fromEntries(ids.map((id) => [id, branch])),
                        }));
                      },
                    }),
              }}
            />
          </div>
        ) : null}
        {error ? (
          <p role="alert" className="break-words text-sm text-danger">
            {error}
          </p>
        ) : null}
      </Modal.Body>
      <Modal.Footer>
        <Button variant="ghost" className="text-muted" onPress={closeMoveThreadDialog}>
          <Trans>Cancel</Trans>
        </Button>
        <Button
          variant="tertiary"
          isPending={isMoving || isReading}
          isDisabled={isMoving || isReading || moving.length === 0 || blocked.length > 0}
          onPress={() => void move()}
        >
          <Trans>Move thread</Trans>
        </Button>
      </Modal.Footer>
    </>
  );
}
