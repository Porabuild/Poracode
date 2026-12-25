import { useState } from "react";
import { Trans } from "@lingui/react/macro";
import type { ThreadRepository } from "@/renderer/hooks/useThreadRepositories";
import { refreshRepositoryStatuses } from "@/renderer/state/projectRepositories/repositoryStatuses";
import { DesktopGitReview } from "../../DesktopGitReview";
import type { GitReviewOverlayProps } from "../../GitReviewOverlay";
import { RepositoryFilter } from "./RepositoryFilter";
import { RepositoryGroupsPane, type RepositoryFileSelection } from "./RepositoryGroupsPane";
import { RepositoryHeader } from "./RepositoryHeader";
import { useRepositoryReview } from "./useRepositoryReview";

/**
 * Full-page Git review of a project with several repositories. The sidebar
 * lists all of them; the diffs beside it always belong to one, named in the
 * header.
 */
export function MultiRepositoryGitOverlay(
  props: GitReviewOverlayProps & { repositories: readonly ThreadRepository[] },
) {
  const {
    repositories,
    project,
    // Each repository brings its own checkout and status key, also in a worktree.
    locationOverride: _location,
    statusKey: _statusKey,
    worktreeBranch: _worktreeBranch,
    worktreePath,
    onMergeAndRemove: _onMergeAndRemove,
    ...overlayProps
  } = props;
  const review = useRepositoryReview(project, repositories, true);
  const [selection, setSelection] = useState<RepositoryFileSelection | null>(null);
  const { active } = review;
  const candidates = active ? [active] : review.changed.length > 0 ? review.changed : review.all;
  const viewed =
    candidates.find((entry) => entry.repository.id === selection?.repositoryId) ?? candidates[0];
  const selected = selection?.repositoryId === viewed?.repository.id ? selection : null;

  return (
    <DesktopGitReview
      {...overlayProps}
      project={viewed?.project ?? project}
      repository={{
        filter: (
          <RepositoryFilter
            repositories={review.all}
            value={review.filter}
            onChange={review.setFilter}
          />
        ),
        ...(viewed
          ? {
              name: viewed.repository.name,
              onCommitted: review.onCommitted,
              header: active ? <RepositoryHeader changes={viewed} /> : null,
              selectedFile: selected?.path ?? null,
              selectedStaged: selected?.staged ?? false,
              onSelectFile: (path: string | null, staged: boolean) =>
                setSelection(
                  path === null ? null : { repositoryId: viewed.repository.id, path, staged },
                ),
            }
          : {
              content: (
                <div className="flex h-full items-center justify-center text-sm text-muted">
                  <Trans>No repositories to show</Trans>
                </div>
              ),
            }),
        ...(active
          ? {}
          : {
              sidebar: (
                <RepositoryGroupsPane
                  review={review}
                  mode="overlay"
                  selection={selected}
                  onSelectFile={setSelection}
                  onClose={props.onClose}
                />
              ),
              onRefreshAll: (exceptId?: string) =>
                refreshRepositoryStatuses(project.id, worktreePath, exceptId),
            }),
      }}
    />
  );
}
