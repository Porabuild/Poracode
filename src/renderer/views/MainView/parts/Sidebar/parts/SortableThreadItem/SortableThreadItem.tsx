import { memo } from "react";
import type { Project, Thread } from "@/shared/contracts";
import { useExperimentStore } from "@/renderer/state/experimentStore";
import { useThread } from "@/renderer/state/useThread";
import { useSortable } from "@dnd-kit/react/sortable";
import { useIsDraggingThread, type DragSourceData } from "@/renderer/dnd";
import { SidebarButton } from "@/renderer/components/common/SidebarButton";
import { threadTitleNode } from "@/renderer/components/promptChips/threadTitleNode";
import { useCompactLayout } from "@/renderer/adaptiveLayout";
import { getStatusTone } from "@/renderer/components/providers/statusTone";
import { ThreadProviderIcon } from "@/renderer/components/providers/ThreadProviderIcon";
import { ThreadContextMenu } from "@/renderer/views/MainView/parts/Sidebar/parts/ThreadContextMenu";
import { DraftIndicator } from "../DraftIndicator";
import { InlineRenameInput } from "../InlineRenameInput";
import { ThreadBackgroundTaskIndicator } from "./parts/ThreadBackgroundTaskIndicator";
import {
  ThreadItemBottomSuffix,
  ThreadItemSuffix,
  ThreadItemTopSuffix,
} from "./parts/ThreadItemSuffix";
import {
  useIsCurrentThread,
  useThreadHasBackgroundActivity,
  useThreadHasDraft,
} from "@/renderer/hooks/uiSelectors";
import { openThread, renameThread } from "@/renderer/actions/threadActions";

type ThreadDragSourceData = Extract<DragSourceData, { type: "thread" }>;

function SortableThreadItemInner(props: {
  thread: Thread;
  threadIndex: number;
  project: Project;
  showWorktreeBadge: boolean;
  showWorktreeFilesButton?: boolean;
  editingThreadId: string | null;
  setEditingThreadId: (id: string | null) => void;
  group: string;
  sortDisabled?: boolean;
  /**
   * Extra space above the row. Padding on the sortable element itself, since a
   * separate spacer would be left behind when dnd-kit restores a canceled drag.
   */
  gapBefore?: boolean;
  /** Trailing project label for cross-project (flat) lists. */
  projectTag?: React.ReactNode;
}) {
  const {
    project,
    showWorktreeBadge,
    showWorktreeFilesButton = false,
    editingThreadId,
    sortDisabled = false,
    projectTag,
  } = props;
  const thread = useThread(props.thread.id) ?? props.thread;
  const isExperimentCandidate = useExperimentStore(
    (state) => thread.groupId !== undefined && state.experiments[thread.groupId] !== undefined,
  );
  const isCurrentThread = useIsCurrentThread(thread.id);
  const hasDraft = useThreadHasDraft(thread.id);
  const compactLayout = useCompactLayout();

  // dnd-kit brands the sortable's activator (`handle ?? element`) as a
  // keyboard-draggable control — `aria-roledescription="draggable"`, drag
  // instructions, and `aria-disabled=String(disabled)` — and never reverts
  // those attributes. For a row that cannot drag that would paint an
  // operable `SidebarButton` as a disabled draggable. Experiment candidates
  // cannot drag (the experiment owns their order) and the compact provider
  // ships no sensors, so those rows register without elements: no activator,
  // no branding, and the button keeps sole ownership of the row's semantics.
  // A row being renamed registers the same way: its title is a text input
  // inside the row-wide handle, where dnd-kit skips its interactive-element
  // guard, so a drag from the input would move the row instead of selecting
  // text. The registration itself stays so the sidebar's reorder handling
  // still sees every row's id/index/group.
  const isEditing = editingThreadId === thread.id;
  const rowCanDrag = !compactLayout && !isExperimentCandidate && !isEditing;

  const { ref, handleRef } = useSortable({
    id: `thread:${thread.id}`,
    index: props.threadIndex,
    type: "thread",
    // A locked row never takes a drop, and a locked source never shifts the
    // rows it passes over.
    accept:
      !rowCanDrag || sortDisabled || isExperimentCandidate
        ? []
        : (source) =>
            source.type === "worktree-group" ||
            (source.type === "thread" && !(source.data as ThreadDragSourceData).sortDisabled),
    group: props.group,
    // Automatic sort modes only disable reordering within the sidebar. Keep
    // ordinary threads draggable so they can still be dropped onto a pane.
    disabled: isExperimentCandidate,
    data: {
      type: "thread",
      threadId: thread.id,
      projectId: thread.projectId,
      ...(thread.worktreePath != null ? { worktreePath: thread.worktreePath } : {}),
      sortGroup: props.group,
      sortIndex: props.threadIndex,
      ...(sortDisabled ? { sortDisabled: true } : {}),
    } satisfies DragSourceData,
  });

  const isDragging = useIsDraggingThread(thread.id);

  const hasBackgroundActivity = useThreadHasBackgroundActivity(thread.id);
  const statusTone = getStatusTone(thread, { hasBackgroundActivity });

  const stacked = projectTag != null;
  const titleNode = thread.done ? (
    <span className="opacity-50 line-through [&_.poracode-slash-chip__name]:line-through">
      {threadTitleNode(thread.title)}
    </span>
  ) : (
    threadTitleNode(thread.title)
  );
  const suffixProps = {
    thread,
    showWorktreeBadge,
    showWorktreeFilesButton,
    isExperimentCandidate,
    // Stacked rows are flat cross-project list rows: no project header carries
    // files/terminal/git chrome, so a main-branch thread shows them inline.
    showProjectBadge: stacked,
    projectName: project.name,
  };
  const titleContent = isEditing ? (
    <InlineRenameInput
      initialValue={thread.title}
      onCommit={(newTitle) => {
        renameThread(thread.id, newTitle);
        props.setEditingThreadId(null);
      }}
      onCancel={() => props.setEditingThreadId(null)}
    />
  ) : (
    titleNode
  );

  return (
    <div
      {...(rowCanDrag ? { ref } : {})}
      className={`relative w-full pb-0.5 ${props.gapBefore ? "pt-4" : ""}`}
    >
      <ThreadContextMenu
        thread={thread}
        project={project}
        onRename={() => props.setEditingThreadId(thread.id)}
        showProjectActions={stacked}
      >
        <SidebarButton
          {...(rowCanDrag ? { ref: handleRef } : {})}
          className="poracode-sidebar-thread-row"
          size="xs"
          density={stacked ? "compact" : "default"}
          statusTone={statusTone}
          icon={
            <ThreadProviderIcon thread={thread} tone={statusTone} className="size-3.5 shrink-0" />
          }
          label={
            stacked ? (
              // Two-line flat-list row: each line owns its right-side cluster,
              // so the bottom badges never reserve width from the title line.
              // Line heights match the text (16px title, 14px meta).
              // pr-0.5 keeps the badges' hover background clear of the label's
              // overflow clip — SidebarButton wraps the label in a `truncate`
              // span, so anything flush with its right edge gets cut.
              <span className="flex flex-col gap-0.5 pr-0.5">
                <span className="flex h-[18px] items-center gap-1.5">
                  <span className="min-w-0 flex-1 truncate">{titleContent}</span>
                  {hasDraft && <DraftIndicator />}
                  <ThreadBackgroundTaskIndicator
                    threadId={thread.id}
                    isWorking={statusTone === "working"}
                  />
                  <span className="flex shrink-0 items-center gap-1 text-muted">
                    <ThreadItemTopSuffix {...suffixProps} mobileControls={compactLayout} />
                  </span>
                </span>
                <span className="flex h-[18px] items-center gap-1.5">
                  {projectTag}
                  <span className="flex shrink-0 items-center gap-[3px]">
                    <ThreadItemBottomSuffix {...suffixProps} mobileControls={compactLayout} />
                  </span>
                </span>
              </span>
            ) : isEditing ? (
              titleContent
            ) : (
              <span className="flex items-center gap-1.5">
                <span className="min-w-0 flex-1 truncate">{titleNode}</span>
                {hasDraft && <DraftIndicator />}
                <ThreadBackgroundTaskIndicator
                  threadId={thread.id}
                  isWorking={statusTone === "working"}
                />
                {compactLayout ? (
                  <span className="flex shrink-0 items-center text-muted">
                    <ThreadItemTopSuffix {...suffixProps} mobileControls />
                  </span>
                ) : null}
              </span>
            )
          }
          tooltip={
            isEditing ? undefined : stacked ? `${thread.title} — ${project.name}` : thread.title
          }
          isActive={isCurrentThread}
          // A text-selection drag that ends over the row would otherwise open
          // the thread and blur (commit) the rename input.
          {...(isEditing ? {} : { onPress: () => openThread(thread.id) })}
          onDoubleClick={() => props.setEditingThreadId(thread.id)}
          isDragging={isDragging}
          {...(stacked || compactLayout ? {} : { suffix: <ThreadItemSuffix {...suffixProps} /> })}
        />
      </ThreadContextMenu>
    </div>
  );
}

export const SortableThreadItem = memo(
  SortableThreadItemInner,
  (prev, next) =>
    prev.thread === next.thread &&
    prev.threadIndex === next.threadIndex &&
    prev.project === next.project &&
    prev.showWorktreeBadge === next.showWorktreeBadge &&
    prev.showWorktreeFilesButton === next.showWorktreeFilesButton &&
    prev.group === next.group &&
    prev.sortDisabled === next.sortDisabled &&
    prev.setEditingThreadId === next.setEditingThreadId &&
    (prev.editingThreadId === prev.thread.id) === (next.editingThreadId === next.thread.id) &&
    prev.gapBefore === next.gapBefore &&
    prev.projectTag === next.projectTag,
);
