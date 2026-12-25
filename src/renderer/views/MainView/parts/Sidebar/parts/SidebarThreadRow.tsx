import { useState } from "react";
import { Trans, useLingui } from "@lingui/react/macro";
import { Archive, ChevronDown, Trash2 } from "lucide-react";
import type { Project } from "@/shared/contracts";
import { archiveThreads, deleteThreadsAndOwnedWorktrees } from "@/renderer/actions/threadActions";
import { Button } from "@/renderer/components/common/Button";
import { ConfirmationPopover } from "@/renderer/components/common/ConfirmationPopover";
import { CountBadge } from "@/renderer/components/common/CountBadge";
import { SidebarButton } from "@/renderer/components/common/SidebarButton";
import { chatRowRailClass } from "@/renderer/components/thread/ChatPane/parts/items/chatRow";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { useSidebarUiStore } from "@/renderer/state/sidebarUiStore";
import type { SidebarRow } from "./sidebarProjectRows";
import { SidebarThreadGroup } from "./SidebarThreadGroup";
import { SidebarWorktreeGroup } from "./SidebarWorktreeGroup";
import { RepositorySummaryProvider } from "@/renderer/components/repositories/RepositorySummary";
import { SortableThreadItem } from "./SortableThreadItem/SortableThreadItem";

export function SeeMoreThreadsButton(props: { onPress: () => void }) {
  const { t } = useLingui();
  return (
    <SidebarButton
      size="xs"
      icon={<ChevronDown className="size-3.5" />}
      label={t`See more`}
      onPress={props.onPress}
    />
  );
}

function DoneSectionLabel(props: { row: Extract<SidebarRow, { kind: "section-label" }> }) {
  const { row } = props;
  const { t } = useLingui();
  const [isOpen, setIsOpen] = useState(false);
  const toggleWorktreeCollapsed = useSidebarUiStore((state) => state.toggleWorktreeCollapsed);
  const threadRemoveAction = useSharedSettings((state) => state.threadRemoveAction);
  const isArchive = threadRemoveAction === "archive";
  const actionLabel = isArchive ? t`Archive done threads` : t`Delete done threads`;

  const removeDoneThreads = () => {
    if (isArchive) archiveThreads(row.doneThreads);
    else deleteThreadsAndOwnedWorktrees(row.doneThreads);
    setIsOpen(false);
  };

  const hasRemoveAction = row.doneThreads.length > 0;
  if (isOpen && !hasRemoveAction) setIsOpen(false);
  const popoverOpen = hasRemoveAction && isOpen;
  const isHighlighted = !row.collapsed || popoverOpen;
  const removeOpenTone = isArchive ? "bg-warning/10 text-warning" : "bg-danger/10 text-danger";
  const removeHoverTone = isArchive
    ? "hover:bg-warning/10 hover:text-warning"
    : "hover:bg-danger/10 hover:text-danger";
  const removeStateClass = popoverOpen
    ? `pointer-events-auto opacity-100 ${removeOpenTone}`
    : !row.collapsed
      ? "pointer-events-auto text-muted/60 opacity-100 group-hover:text-muted"
      : "pointer-events-none text-muted opacity-0 group-hover:pointer-events-auto group-hover:opacity-100";

  // The toggle button fills the full row underneath; the remove trigger sits
  // above it so clicking Archive/Delete confirms without toggling Done, while
  // clicking the label, badge, or chevron passes straight through to toggle.
  return (
    <div
      className={`group relative flex h-7 w-full items-center gap-1.5 rounded-3xl px-2 transition-colors ${
        popoverOpen ? "bg-[var(--row-hover)]" : "hover:bg-[var(--row-hover)]"
      }`}
    >
      <button
        type="button"
        aria-expanded={!row.collapsed}
        aria-label={t(row.label)}
        className="absolute inset-0 cursor-default rounded-3xl outline-none focus-visible:focus-ring"
        onClick={() => toggleWorktreeCollapsed(row.collapseKey)}
      />
      <span
        aria-hidden="true"
        className={`pointer-events-none min-w-0 flex-1 truncate text-xs font-medium transition-colors group-hover:text-foreground ${
          isHighlighted ? "text-foreground" : "text-muted"
        }`}
      >
        <Trans>Done</Trans>
      </span>
      {hasRemoveAction ? (
        <ConfirmationPopover
          isOpen={popoverOpen}
          onOpenChange={setIsOpen}
          title={actionLabel}
          body={
            row.hasProtectedDoneThreads
              ? isArchive
                ? t`Experiment candidates will remain; all other threads in Done will be archived.`
                : t`Experiment candidates will remain; all other threads in Done will be permanently deleted.`
              : isArchive
                ? t`All threads in Done will be archived.`
                : t`All threads in Done will be permanently deleted.`
          }
          actions={[
            {
              label: isArchive ? t`Archive` : t`Delete`,
              variant: isArchive ? "secondary" : "danger",
              onPress: removeDoneThreads,
            },
          ]}
          trigger={
            <Button
              isIconOnly
              size="sm"
              variant="ghost"
              aria-label={actionLabel}
              className={`relative z-10 size-5 min-w-0 shrink-0 rounded-3xl p-0 transition-[opacity,color,background-color] focus-visible:pointer-events-auto focus-visible:opacity-100 ${removeStateClass} ${removeHoverTone}`}
            >
              {isArchive ? <Archive className="size-3.5" /> : <Trash2 className="size-3.5" />}
            </Button>
          }
        />
      ) : null}
      <CountBadge aria-hidden="true" className="pointer-events-none">
        {row.doneCount}
      </CountBadge>
      <ChevronDown
        aria-hidden="true"
        className={`pointer-events-none size-3.5 shrink-0 transition-[transform,color] duration-200 ease-[cubic-bezier(0.2,0.8,0.2,1)] motion-reduce:transition-none group-hover:text-foreground ${
          isHighlighted ? "text-foreground" : "text-muted/75"
        } ${row.collapsed ? "" : "rotate-180"}`}
      />
    </div>
  );
}

/**
 * Renders one prebuilt sidebar row (thread, group, or section label). Shared by
 * the per-project list and the flat cross-project list — the caller resolves
 * the row's project and, in flat mode, its trailing project tag.
 */
export function SidebarThreadRow(props: {
  row: Exclude<SidebarRow, { kind: "see-more" }>;
  project: Project;
  editingThreadId: string | null;
  setEditingThreadId: (id: string | null) => void;
  /** Trailing project label for cross-project (flat) lists. */
  projectTag?: React.ReactNode;
  /** Extra space above, setting the first unpinned row apart from the pinned ones. */
  gapBefore?: boolean;
}) {
  const {
    row,
    project,
    editingThreadId,
    setEditingThreadId,
    projectTag,
    gapBefore = false,
  } = props;

  if (row.kind === "thread") {
    const item = (
      <RepositorySummaryProvider
        projectId={project.id}
        worktreePath={row.thread.worktreePath}
        version={row.thread.status}
      >
        <SortableThreadItem
          thread={row.thread}
          threadIndex={row.threadIndex}
          project={project}
          showWorktreeBadge={row.showWorktreeBadge}
          {...(row.showWorktreeFilesButton !== undefined
            ? { showWorktreeFilesButton: row.showWorktreeFilesButton }
            : {})}
          editingThreadId={editingThreadId}
          setEditingThreadId={setEditingThreadId}
          group={row.group}
          gapBefore={gapBefore}
          {...(row.sortDisabled !== undefined ? { sortDisabled: row.sortDisabled } : {})}
          {...(projectTag !== undefined ? { projectTag } : {})}
        />
      </RepositorySummaryProvider>
    );
    // Group children hang off the same dashed rail as the chat tool-call group
    // (shared recipe). `ml-3.5` drops the rail down the centerline of the group
    // header's icon; no left padding keeps the child hugging the rail so the
    // nesting reads without a wide indent. The first child starts slightly
    // lower so the rail does not run into the group row.
    if (row.inGroup) {
      return (
        <div
          className={`ml-3.5 pl-1 ${row.firstInGroup ? "poracode-sidebar-group-first-thread mt-1.5" : ""} ${row.lastInGroup ? "poracode-sidebar-group-last-thread" : ""} ${chatRowRailClass}`}
        >
          {item}
        </div>
      );
    }
    return item;
  }

  return (
    <div
      className={`w-full pb-0.5 ${row.kind === "section-label" ? "pt-1" : gapBefore ? "pt-4" : ""}`}
    >
      {row.kind === "worktree-group" ? (
        <RepositorySummaryProvider
          projectId={project.id}
          worktreePath={row.group.worktreePath}
          version={row.group.threads.map((thread) => thread.status).join()}
        >
          <SidebarWorktreeGroup
            group={row.group}
            entryIndex={row.entryIndex}
            project={project}
            sortableGroup={row.sortableGroup}
            sortDisabled={row.sortDisabled}
            liveBackgroundThreadIds={row.liveBackgroundThreadIds}
            {...(projectTag !== undefined ? { projectTag } : {})}
          />
        </RepositorySummaryProvider>
      ) : row.kind === "thread-group" ? (
        <SidebarThreadGroup
          entry={row.entry}
          project={project}
          editingThreadId={editingThreadId}
          setEditingThreadId={setEditingThreadId}
          {...(projectTag !== undefined ? { projectTag } : {})}
        />
      ) : (
        <DoneSectionLabel row={row} />
      )}
    </div>
  );
}
