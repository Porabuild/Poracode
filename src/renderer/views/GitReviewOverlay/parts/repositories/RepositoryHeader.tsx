import { useState } from "react";
import { ChevronDown, ChevronRight, TriangleAlert } from "lucide-react";
import { Button, toast } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import type { GitStatusResult, Project } from "@/shared/contracts";
import { friendlyError } from "@/shared/messages";
import { DiffStat } from "@/renderer/components/common/DiffStat";
import { changedFileCount, type RepositoryChanges } from "@/renderer/hooks/useThreadRepositories";
import { useLongPress } from "@/renderer/hooks/useLongPress";
import type { RepositoryCheckout } from "@/renderer/state/projectRepositories/repositoryScope";
import { checkedOutBranch } from "@/renderer/state/projectRepositories/repositorySelection";
import { refreshRepositoryStatuses } from "@/renderer/state/projectRepositories/repositoryStatuses";
import { restoreWorktreeBranch } from "@/renderer/state/projectRepositories/worktreeRepositoriesStore";
import { useGitReviewRowPadX } from "../GitReviewSidebar/gitReviewPadXContext";
import { useGitTouch } from "../GitReviewSidebar/gitTouchContext";
import { FileGroupActions } from "../GitReviewSidebar/parts/FileGroupActions";

/** Heads one repository's changed files. Collapsible when several are listed. */
export function RepositoryHeader(props: {
  changes: RepositoryChanges;
  showBranch?: boolean;
  isExpanded?: boolean;
  onToggle?: () => void;
  /** Set when the files below form one group, whose own header is left out. */
  onRefreshOnlyGroup?: () => void;
}) {
  const { changes, isExpanded, onToggle, onRefreshOnlyGroup } = props;
  const { t } = useLingui();
  const rowPadX = useGitReviewRowPadX();
  const touch = useGitTouch();
  const { status, project } = changes;
  const staged = (status?.staged.length ?? 0) > 0;
  const longPressHandlers = useLongPress(
    touch && onRefreshOnlyGroup
      ? () => touch.openGroupMenu({ title: staged ? t`Staged` : t`Changes`, staged })
      : null,
  );
  const count = changedFileCount(status);
  const name = (
    <>
      <span className="min-w-0 truncate font-medium text-foreground">
        {changes.repository.name}
      </span>
      {count > 0 ? <span className="shrink-0 tabular-nums text-muted/60">{count}</span> : null}
      {props.showBranch && status?.branch ? (
        <span className="min-w-0 flex-1 truncate text-left text-muted/60">{status.branch}</span>
      ) : null}
    </>
  );
  const stat = (
    <DiffStat
      animated
      className={`flex shrink-0 items-center gap-0.5 text-[10px] leading-4 font-medium tabular-nums ${
        onRefreshOnlyGroup && !touch
          ? "pointer-events-none group-hover/header:opacity-0 group-focus-within/header:opacity-0 [@media(hover:none)]:opacity-100!"
          : ""
      }`}
      insertions={status?.totalInsertions ?? 0}
      deletions={status?.totalDeletions ?? 0}
    />
  );
  const size = touch ? "min-h-11 text-sm" : "min-h-7 text-xs";
  const Chevron = isExpanded ? ChevronDown : ChevronRight;
  return (
    <div
      className={`group/header flex w-full min-w-0 items-center gap-1.5 rounded-3xl ${rowPadX} ${size} ${
        onToggle ? "transition-colors hover:bg-[var(--row-hover)]" : ""
      }`}
      {...longPressHandlers}
    >
      {onToggle ? (
        <button
          type="button"
          aria-expanded={Boolean(isExpanded)}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 self-stretch"
          onClick={onToggle}
        >
          <Chevron className="size-3 shrink-0 text-muted" aria-hidden />
          {name}
        </button>
      ) : (
        <div className="flex min-w-0 flex-1 items-center gap-1.5">{name}</div>
      )}
      {onRefreshOnlyGroup && !touch ? (
        <span className="grid shrink-0 items-center justify-items-end gap-0.5 *:[grid-area:1/1] [@media(hover:none)]:flex">
          {stat}
          <FileGroupActions
            staged={staged}
            project={project}
            storeKey={project.id}
            isWorktree={false}
            repositoryName={changes.repository.name}
            onRefresh={onRefreshOnlyGroup}
          />
        </span>
      ) : (
        stat
      )}
    </div>
  );
}

/** Whether the changed files form one group: all staged or none, and no conflicts. */
export function hasOnlyOneGroup(status: GitStatusResult): boolean {
  return (
    (status.conflictFiles?.length ?? 0) === 0 &&
    status.staged.length > 0 !== status.unstaged.length > 0
  );
}

/** A repository on another branch than its thread. Nothing in it can be committed from here. */
export function RepositoryBranchWarning(props: {
  project: Project;
  repositoryId: string;
  checkout: RepositoryCheckout;
  currentBranch: string;
}) {
  const { t } = useLingui();
  const [isRestoring, setIsRestoring] = useState(false);
  const { branch, worktreePath } = props.checkout;
  const { currentBranch } = props;
  const isDetached = checkedOutBranch(currentBranch) === undefined;

  async function restore() {
    setIsRestoring(true);
    try {
      await restoreWorktreeBranch(props.project.id, worktreePath, props.repositoryId);
      await refreshRepositoryStatuses(props.project.id, worktreePath);
    } catch (error) {
      toast.danger(friendlyError(error));
    }
    setIsRestoring(false);
  }

  return (
    <div
      role="alert"
      className="relative z-10 mx-2 mb-1 flex items-center gap-2 rounded-lg bg-[var(--row-hover)] px-2.5 py-1.5 text-xs text-foreground"
    >
      <TriangleAlert className="size-3.5 shrink-0 text-warning" aria-hidden />
      <span className="min-w-0 flex-1">
        {isDetached
          ? t`On a detached HEAD instead of ${branch}.`
          : t`On ${currentBranch} instead of ${branch}.`}
      </span>
      <Button
        size="sm"
        variant="tertiary"
        className="h-6 min-h-0 shrink-0 px-2 text-xs"
        isPending={isRestoring}
        onPress={() => void restore()}
      >
        <Trans>Restore branch</Trans>
      </Button>
    </div>
  );
}

/** A repository that could not be read. It must not look like one without changes. */
export function RepositoryReadError(props: { message: string; onRetry: () => void }) {
  const rowPadX = useGitReviewRowPadX();
  return (
    <div
      role="alert"
      className={`relative z-10 flex min-h-7 items-center gap-1.5 text-xs text-muted ${rowPadX}`}
    >
      <TriangleAlert className="size-3 shrink-0 text-warning" aria-hidden />
      <span className="min-w-0 flex-1">{props.message}</span>
      <Button
        size="sm"
        variant="ghost"
        className="h-6 min-h-0 px-2 text-xs"
        onPress={props.onRetry}
      >
        <Trans>Retry</Trans>
      </Button>
    </div>
  );
}
