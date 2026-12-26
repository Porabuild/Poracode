import { useCallback, useRef, useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { Button, Dropdown } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import { PixelLoader } from "@/renderer/components/common/PixelLoader";
import {
  gitReviewColumnClass,
  gitReviewSidebarListScrollClass,
} from "@/renderer/components/layout/sidebarChrome";
import { useGitReviewActionStore } from "@/renderer/state/gitReviewActionStore";
import { useScrollFade } from "@/renderer/hooks/useScrollFade";
import { DiffStat } from "@/renderer/components/common/DiffStat";
import { changedFileCount, type RepositoryChanges } from "@/renderer/hooks/useThreadRepositories";
import {
  owningProject,
  repositoryScopeOf,
} from "@/renderer/state/projectRepositories/repositoryScope";
import { useSidebar } from "@/renderer/views/MainView/parts/AppShell/AppShell";
import { SIDEBAR_MIN_WIDTH } from "@/renderer/views/MainView/parts/AppShell/parts/useResizablePanels";
import { useDiffTheme } from "../diffBuildClient";
import { GitReviewTouchMenus } from "../GitReviewTouchMenus";
import {
  GitReviewPadXProvider,
  useGitReviewRowPadX,
} from "../GitReviewSidebar/gitReviewPadXContext";
import { useGitTouch } from "../GitReviewSidebar/gitTouchContext";
import { ConflictGroup } from "../GitReviewSidebar/parts/ConflictGroup";
import { FileGroup } from "../GitReviewSidebar/parts/FileGroup";
import { GitReviewSection } from "../GitReviewSidebar/parts/GitReviewSection";
import {
  GitReviewFooterNav,
  GitReviewIconRail,
} from "../GitReviewSidebar/parts/GitReviewSidebarNav";
import { PanelActionPopover } from "../GitReviewSidebar/parts/PanelActionPopover";
import { withRepositoryName } from "../GitReviewSidebar/parts/repositoryActionLabel";
import {
  hasOnlyOneGroup,
  RepositoryBranchWarning,
  RepositoryHeader,
  RepositoryReadError,
} from "./RepositoryHeader";
import { publishCommand, publishRepository, refreshReviewedRepository } from "./publishRepository";
import type { RepositoryReview } from "./useRepositoryReview";

export interface RepositoryFileSelection {
  readonly repositoryId: string;
  readonly path: string;
  readonly staged: boolean;
}

/**
 * Changes of every repository that has some, each under its own header. Nothing
 * here commits: that needs one repository, which the footer asks for.
 */
export function RepositoryGroupsPane(props: {
  review: RepositoryReview;
  mode: "panel" | "overlay";
  toolbar?: ReactNode;
  wrapLines?: boolean;
  touchMode?: boolean;
  selection?: RepositoryFileSelection | null;
  onSelectFile?: (selection: RepositoryFileSelection) => void;
  onClose: () => void;
}) {
  const { review, mode, touchMode, selection } = props;
  const { t } = useLingui();
  const { isCollapsed } = useSidebar();
  const diffTheme = useDiffTheme();
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const scrollContentRef = useRef<HTMLDivElement>(null);
  const [scrollContentElement, setScrollContentElement] = useState<HTMLDivElement | null>(null);
  const setScrollContent = useCallback((element: HTMLDivElement | null) => {
    scrollContentRef.current = element;
    setScrollContentElement(element);
  }, []);
  const { setScrollContainer, scrollEl, scrollFadeStyle } = useScrollFade<HTMLDivElement>({
    contentRef: scrollContentRef,
    maxFadePx: 10,
  });

  function toggle(repositoryId: string) {
    setCollapsed((current) => {
      const next = new Set(current);
      if (!next.delete(repositoryId)) next.add(repositoryId);
      return next;
    });
  }

  function renderGroup(entry: RepositoryChanges) {
    const { status, project, repository } = entry;
    if (!status) return null;
    const isExpanded = !collapsed.has(repository.id);
    const onRefresh = () => void refreshReviewedRepository(entry);
    const selected = selection?.repositoryId === repository.id ? selection : null;
    const shared = {
      project,
      onRefresh,
      storeKey: project.id,
      repositoryName: repository.name,
      isWorktree: false,
      worktreePath: undefined,
      worktreeBranch: undefined,
      mode,
      diffTheme,
      wrapLines: props.wrapLines ?? false,
      scrollElement: scrollEl,
      scrollContentElement,
      onSelectFile: (path: string, staged: boolean) =>
        props.onSelectFile?.({ repositoryId: repository.id, path, staged }),
    };
    const conflicts = status.conflictFiles ?? [];
    const hasStaged = status.staged.length > 0;
    const hasUnstaged = status.unstaged.length > 0;
    // One kind of change needs no label of its own under the repository's name.
    const single = hasOnlyOneGroup(status);
    const checkout = repositoryScopeOf(project)?.checkout;
    const group = (
      <section aria-label={repository.name}>
        <RepositoryHeader
          changes={entry}
          // Every repository of a thread is on the branch named above the list.
          showBranch={!checkout}
          isExpanded={isExpanded}
          onToggle={() => toggle(repository.id)}
          {...(single ? { onRefreshOnlyGroup: onRefresh } : {})}
        />
        {checkout && review.drifted.includes(entry) ? (
          <RepositoryBranchWarning
            project={owningProject(project)}
            repositoryId={repository.id}
            checkout={checkout}
            currentBranch={status.branch}
          />
        ) : null}
        {isExpanded ? (
          // Starts the files under the repository's name: past its chevron and gap.
          <div className="pl-[18px]">
            {conflicts.length > 0 ? (
              <ConflictGroup
                {...shared}
                files={conflicts}
                selectedFile={selected && !selected.staged ? selected.path : null}
              />
            ) : null}
            {hasStaged ? (
              <FileGroup
                {...shared}
                title={t`Staged`}
                count={status.staged.length}
                staged
                files={status.staged}
                selectedFile={selected?.staged ? selected.path : null}
                hideHeader={single}
              />
            ) : null}
            {hasUnstaged ? (
              <FileGroup
                {...shared}
                title={t`Changes`}
                count={status.unstaged.length}
                staged={false}
                files={status.unstaged}
                selectedFile={selected && !selected.staged ? selected.path : null}
                hideHeader={single}
              />
            ) : null}
          </div>
        ) : null}
      </section>
    );
    return touchMode ? (
      <GitReviewTouchMenus
        key={repository.id}
        project={project}
        storeKey={project.id}
        isWorktree={false}
        repositoryName={repository.name}
        onRefresh={onRefresh}
      >
        {group}
      </GitReviewTouchMenus>
    ) : (
      <div key={repository.id}>{group}</div>
    );
  }

  const { next } = review;
  const pending = review.pending.filter((entry) => entry !== next);
  const isEmpty = review.listed.length === 0;
  const hasNoChanges = !pending.some((entry) => review.changed.includes(entry));
  const chooseLabel = hasNoChanges
    ? t`Choose a repository to push`
    : t`Choose a repository to commit`;
  return (
    <GitReviewPadXProvider rowPadX="px-2" sectionPadX={mode === "panel" ? "px-2" : "px-0"}>
      <div className="relative h-full">
        {isCollapsed && <GitReviewIconRail showNav={mode !== "panel"} onClose={props.onClose} />}
        <div
          className={`${gitReviewColumnClass(mode)} m-git-review-column transition-opacity duration-150 ${isCollapsed ? "invisible opacity-0" : "opacity-100 delay-100"}`}
          {...(mode === "overlay" ? { style: { minWidth: SIDEBAR_MIN_WIDTH } } : {})}
        >
          {props.toolbar}
          <div
            ref={setScrollContainer}
            className={gitReviewSidebarListScrollClass(mode)}
            style={scrollFadeStyle}
          >
            <div ref={setScrollContent} className="relative min-h-full space-y-2">
              {review.listed.some((entry) => review.changed.includes(entry)) ? (
                <ChangesTotal entries={review.listed} />
              ) : null}
              {review.listed.map(renderGroup)}
              {review.failed.map((entry) => {
                const name = entry.repository.name;
                return (
                  <RepositoryReadError
                    key={entry.repository.id}
                    message={t`Couldn't read changes in ${name}.`}
                    onRetry={() => void refreshReviewedRepository(entry)}
                  />
                );
              })}
              {isEmpty && (review.loading || review.failed.length === 0) ? (
                <div className="absolute inset-0 flex items-center justify-center px-4 text-center text-xs text-muted/60">
                  {review.loading ? (
                    <PixelLoader size="md" />
                  ) : review.all.length === 0 ? (
                    <Trans>No repositories to show</Trans>
                  ) : (
                    <Trans>No changes in any repository</Trans>
                  )}
                </div>
              ) : null}
            </div>
          </div>
          {review.filter === null && next ? <PublishButton entry={next} /> : null}
          {review.filter === null && pending.length === 1 ? (
            hasNoChanges ? (
              <PublishButton entry={pending[0]!} />
            ) : (
              <GitReviewSection>
                <Button
                  variant="tertiary"
                  className="w-full"
                  onPress={() => review.pickToCommit(pending[0]!.repository.id)}
                >
                  <span className="min-w-0 truncate">
                    {withRepositoryName(t`Commit`, pending[0]!.repository.name)}
                  </span>
                </Button>
              </GitReviewSection>
            )
          ) : null}
          {review.filter === null && pending.length > 1 ? (
            <GitReviewSection>
              <Dropdown>
                <Button variant="tertiary" className="w-full">
                  <span className="min-w-0 truncate">{chooseLabel}</span>
                  <ChevronDown className="size-3.5 shrink-0" />
                </Button>
                <PanelActionPopover
                  label={chooseLabel}
                  placement="top end"
                  groups={[
                    pending.map((entry) => ({
                      id: `repo:${entry.repository.id}`,
                      label: entry.repository.name,
                      icon: null,
                      onAction: () => review.pickToCommit(entry.repository.id),
                    })),
                  ]}
                />
              </Dropdown>
            </GitReviewSection>
          ) : null}
          {mode !== "panel" && <GitReviewFooterNav onClose={props.onClose} />}
        </div>
      </div>
    </GitReviewPadXProvider>
  );
}

/** Pushes one repository, by name, without leaving the list. */
function PublishButton(props: { entry: RepositoryChanges }) {
  const { entry } = props;
  const { t } = useLingui();
  const isPending = useGitReviewActionStore(
    (state) => state.panels[entry.project.id]?.isSyncing ?? false,
  );
  const label = publishCommand(entry) === "sync" ? t`Sync` : t`Push`;
  return (
    <GitReviewSection>
      <Button
        variant="tertiary"
        className="w-full"
        isPending={isPending}
        onPress={() => publishRepository(entry)}
      >
        {isPending ? <PixelLoader size="xs" /> : null}
        <span className="min-w-0 truncate">{withRepositoryName(label, entry.repository.name)}</span>
      </Button>
    </GitReviewSection>
  );
}

/** All changed files of the listed repositories, counted once. */
function ChangesTotal(props: { entries: readonly RepositoryChanges[] }) {
  const rowPadX = useGitReviewRowPadX();
  const touch = useGitTouch();
  const sum = (read: (entry: RepositoryChanges) => number | undefined) =>
    props.entries.reduce((total, entry) => total + (read(entry) ?? 0), 0);
  return (
    <div
      className={`flex items-center gap-1.5 text-muted ${rowPadX} ${touch ? "min-h-11 text-sm" : "min-h-7 text-xs"}`}
    >
      <Trans>Changes</Trans>
      <span className="tabular-nums text-muted/60">
        {sum((entry) => changedFileCount(entry.status))}
      </span>
      <DiffStat
        animated
        className="ml-auto flex shrink-0 items-center gap-0.5 text-[10px] leading-4 font-medium tabular-nums"
        insertions={sum((entry) => entry.status?.totalInsertions)}
        deletions={sum((entry) => entry.status?.totalDeletions)}
      />
    </div>
  );
}
