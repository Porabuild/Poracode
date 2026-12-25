import { useState } from "react";
import { AlertDialog, Button, toast } from "@heroui/react";
import { Minus, Plus, Undo2 } from "lucide-react";
import { Trans, useLingui } from "@lingui/react/macro";
import type { Project } from "@/shared/contracts";
import { friendlyError } from "@/shared/messages";
import { readBridge } from "@/renderer/bridge";
import { useGitStore } from "@/renderer/state/gitStore";
import { reconcileStagingStatus } from "./reconcileStagingStatus";
import { RevertAllBody } from "./RevertAllBody";
import { revertChanges } from "./revertChanges";

/** Stage, unstage or revert a whole group. Shown on hover of its `group/header`. */
export function FileGroupActions(props: {
  staged: boolean;
  project: Project;
  storeKey: string;
  isWorktree: boolean;
  /** Set when the project has several repositories. */
  repositoryName?: string | undefined;
  onRefresh: () => void;
}) {
  const { staged, project, storeKey, isWorktree, onRefresh } = props;
  const { t } = useLingui();
  const [revertAllOpen, setRevertAllOpen] = useState(false);

  async function handleStageAll() {
    useGitStore.getState().optimisticStageAll(storeKey, isWorktree);
    await readBridge()
      .gitStageAll({ projectLocation: project.location })
      .then(
        () => reconcileStagingStatus({ projectLocation: project.location, storeKey, isWorktree }),
        (error: unknown) => {
          toast.danger(friendlyError(error));
          onRefresh();
        },
      );
  }

  async function handleUnstageAll() {
    useGitStore.getState().optimisticUnstageAll(storeKey, isWorktree);
    await readBridge()
      .gitUnstageAll({ projectLocation: project.location })
      .then(
        () => reconcileStagingStatus({ projectLocation: project.location, storeKey, isWorktree }),
        (error: unknown) => {
          toast.danger(friendlyError(error));
          onRefresh();
        },
      );
  }

  function handleRevertAll() {
    setRevertAllOpen(false);
    void revertChanges({ projectLocation: project.location, storeKey, isWorktree, onRefresh });
  }

  return (
    <>
      <span className="flex items-center gap-0.5 opacity-0 group-hover/header:opacity-100 group-focus-within/header:opacity-100 [@media(hover:none)]:opacity-100">
        {staged ? (
          <button
            type="button"
            className="rounded-3xl p-1 text-muted transition-colors hover:bg-[var(--row-hover)] hover:text-foreground"
            title={t`Unstage all`}
            onClick={() => void handleUnstageAll()}
          >
            <Minus className="size-3" />
          </button>
        ) : (
          <>
            <button
              type="button"
              className="rounded-3xl p-1 text-muted transition-colors hover:bg-[var(--row-hover)] hover:text-foreground"
              title={t`Stage all`}
              onClick={() => void handleStageAll()}
            >
              <Plus className="size-3" />
            </button>
            <button
              type="button"
              className="rounded-3xl p-1 text-muted transition-colors hover:bg-danger/10 hover:text-danger"
              title={t`Revert all`}
              onClick={() => setRevertAllOpen(true)}
            >
              <Undo2 className="size-3" />
            </button>
          </>
        )}
      </span>
      {!staged && (
        <AlertDialog.Backdrop isOpen={revertAllOpen} onOpenChange={setRevertAllOpen}>
          <AlertDialog.Container>
            <AlertDialog.Dialog>
              <AlertDialog.Header data-direct-alert-icon="">
                <AlertDialog.Icon status="danger" />
                <AlertDialog.Heading>
                  <Trans>Revert all changes</Trans>
                </AlertDialog.Heading>
              </AlertDialog.Header>
              <AlertDialog.Body>
                <RevertAllBody repositoryName={props.repositoryName} />
              </AlertDialog.Body>
              <AlertDialog.Footer>
                <Button slot="close" variant="tertiary">
                  <Trans>Cancel</Trans>
                </Button>
                <Button variant="danger" onPress={handleRevertAll}>
                  <Trans>Revert all</Trans>
                </Button>
              </AlertDialog.Footer>
            </AlertDialog.Dialog>
          </AlertDialog.Container>
        </AlertDialog.Backdrop>
      )}
    </>
  );
}
