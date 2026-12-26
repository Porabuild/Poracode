import { useState } from "react";
import { Maximize2, PanelRightClose, RefreshCw, WrapText } from "lucide-react";
import { useLingui } from "@lingui/react/macro";
import {
  overlaySidebarSurfaceClass,
  panelHeaderIconButtonClass,
} from "@/renderer/components/layout/sidebarChrome";
import { MobilePageHeaderActions } from "@/renderer/components/layout/MobilePageHeaderActions";
import { MobileCircleButton } from "@/renderer/components/mobileComposer/MobileCircleButton";
import type { ThreadRepository } from "@/renderer/hooks/useThreadRepositories";
import { refreshRepositoryStatuses } from "@/renderer/state/projectRepositories/repositoryStatuses";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { SidebarContext } from "@/renderer/views/MainView/parts/AppShell/AppShell";
import { alwaysExpandedSidebar } from "../alwaysExpandedSidebar";
import { PanelMenu } from "../GitReviewSidebar/parts/PanelMenu";
import { RepositoryGitPanel, type GitPanelProps } from "../RepositoryGitPanel";
import { useGitPanelVisible } from "../useGitPanelVisible";
import { RepositoryFilter } from "./RepositoryFilter";
import { refreshReviewedRepository } from "./publishRepository";
import { RepositoryGroupsPane } from "./RepositoryGroupsPane";
import { hasOnlyOneGroup, RepositoryHeader, RepositoryReadError } from "./RepositoryHeader";
import { useRepositoryReview } from "./useRepositoryReview";

/**
 * The Git panel of a project with several repositories. One repository, chosen
 * or the only one with changes, gets the ordinary panel; several get a grouped
 * list until the user picks one to act on.
 */
export function MultiRepositoryGitPanel(
  props: GitPanelProps & { repositories: readonly ThreadRepository[] },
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
    ...panelProps
  } = props;
  const { t } = useLingui();
  const review = useRepositoryReview(project, repositories, useGitPanelVisible());
  const [refreshing, setRefreshing] = useState(false);
  const defaultWrapLines = useSharedSettings((s) => s.codeWordWrap);
  const [wrapOverride, setWrapOverride] = useState<boolean | null>(null);
  const wrapLines = wrapOverride ?? defaultWrapLines;
  const { active } = review;
  const filter = (
    <RepositoryFilter repositories={review.all} value={review.filter} onChange={review.setFilter} />
  );

  if (active) {
    const activeName = active.repository.name;
    const failed = review.failed.filter((entry) => entry === active || review.filter === null);
    return (
      <RepositoryGitPanel
        {...panelProps}
        // A new repository starts with no open files or half-typed dialogs.
        key={active.project.id}
        project={active.project}
        repository={{
          name: activeName,
          filter,
          onCommitted: review.onCommitted,
          isChosen: review.filter !== null,
          nameOnBranch: review.filter === null && !review.changed.includes(active),
          headsFiles: review.changed.includes(active),
          header: (
            <>
              {review.changed.includes(active) ? (
                <RepositoryHeader
                  changes={active}
                  {...(active.status && hasOnlyOneGroup(active.status)
                    ? { onRefreshOnlyGroup: () => void refreshReviewedRepository(active) }
                    : {})}
                />
              ) : null}
              {failed.map((entry) => {
                const name = entry.repository.name;
                return (
                  <RepositoryReadError
                    key={entry.repository.id}
                    message={t`Couldn't read changes in ${name}.`}
                    onRetry={() => void refreshReviewedRepository(entry)}
                  />
                );
              })}
            </>
          ),
        }}
      />
    );
  }

  async function refresh() {
    setRefreshing(true);
    await refreshRepositoryStatuses(project.id, worktreePath);
    setRefreshing(false);
  }

  const { hideHeader, touchMode, compactHeaderActions, onExpandToOverlay, onClose } = panelProps;
  const toolbar = (
    <div
      className={`flex h-8 shrink-0 items-center justify-end gap-1.5 text-xs leading-tight ${hideHeader ? "pl-2 pr-2.5" : "pl-2.5 pr-2"}`}
    >
      {filter}
      <PanelMenu
        label={t`More options`}
        isBusy={refreshing}
        groups={[
          [
            {
              id: "refresh",
              label: t`Refresh`,
              icon: <RefreshCw className="size-3.5" />,
              isDisabled: refreshing,
              onAction: () => void refresh(),
            },
            {
              id: "wrap",
              label: wrapLines ? t`No wrap` : t`Wrap lines`,
              icon: <WrapText className="size-3.5" />,
              onAction: () => setWrapOverride(!wrapLines),
            },
          ],
        ]}
      />
      {hideHeader ? null : (
        <>
          <button
            type="button"
            className={panelHeaderIconButtonClass}
            title={t`Open as page`}
            onClick={onExpandToOverlay}
          >
            <Maximize2 className="size-3.5" />
          </button>
          <button
            type="button"
            className={panelHeaderIconButtonClass}
            title={t`Hide`}
            onClick={onClose}
          >
            <PanelRightClose className="size-3.5" />
          </button>
        </>
      )}
    </div>
  );

  return (
    <SidebarContext.Provider value={alwaysExpandedSidebar}>
      <div
        className={`poracode-git-review-panel flex h-full min-h-0 flex-col ${hideHeader ? overlaySidebarSurfaceClass : ""}`}
      >
        {compactHeaderActions ? (
          <MobilePageHeaderActions>
            <MobileCircleButton
              surface="header"
              aria-label={t`Refresh`}
              className="text-muted"
              onPress={() => void refresh()}
            >
              <RefreshCw className={`size-4 ${refreshing ? "animate-spin" : ""}`} />
            </MobileCircleButton>
          </MobilePageHeaderActions>
        ) : null}
        <div className="min-h-0 flex-1 overflow-hidden">
          <RepositoryGroupsPane
            review={review}
            mode="panel"
            toolbar={toolbar}
            wrapLines={wrapLines}
            onClose={onClose}
            {...(touchMode ? { touchMode: true } : {})}
          />
        </div>
      </div>
    </SidebarContext.Provider>
  );
}
