import { useEffect, useRef, useState, type ReactNode } from "react";
import { DragDropProvider, type DragEndEvent } from "@dnd-kit/react";
import { isSortable, useSortable } from "@dnd-kit/react/sortable";
import { GripVertical } from "lucide-react";
import { Trans, useLingui } from "@lingui/react/macro";
import { Button } from "@/renderer/components/common/Button";
import type { ProjectLocation } from "@/shared/contracts";
import { threadCrewBinding } from "@/shared/crew";
import {
  normalizeThreadDocksOrder,
  reorderVisibleThreadDocks,
  type ThreadDockKind,
} from "@/shared/settings";
import { useAppStore } from "@/renderer/state/appStore";
import { useThread } from "@/renderer/state/useThread";
import { usePanelStore, type ThreadDockFocus } from "@/renderer/state/panelStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { useThreadGoalDockStore } from "@/renderer/state/threadGoalDockStore";
import { useThreadTodoDockStore } from "@/renderer/state/threadTodoDockStore";
import {
  ActiveSubAgentTile,
  useRightPanelAgentKindCounts,
} from "./ChatPane/parts/items/ActiveSubAgentTile";
import { ThreadArtifactsDock, ThreadFilesDock } from "./ThreadArtifactsDock";
import { ThreadBackgroundTasksDock } from "./ThreadBackgroundTasksDock";
import { ThreadGoalDock } from "./ThreadGoalDock";
import { ThreadImagesDock } from "./ThreadImagesDock";
import { ThreadAgentVisionDock, useThreadAgentVision } from "./ThreadAgentVisionDock";
import { ThreadContextWindowDock } from "./ThreadContextWindowDock";
import { ThreadDockSortableScope } from "./ThreadDockUI";
import {
  ThreadAgentUsageDock,
  ThreadWorkspaceDock,
  useThreadAgentUsage,
} from "./ThreadDetailsDocks";
import { useThreadFilesAndArtifacts } from "./threadArtifacts";
import { ThreadTodoDock } from "./ThreadTodoDock";
import { PanelActivity } from "@/renderer/components/layout/panelMotion";
import { useThreadVideos } from "./threadVideos";
import { useThreadGalleryImages } from "./useThreadGalleryImages";
import {
  ensureThreadHistoryIndexLoaded,
  useThreadHistoryIndexEntry,
} from "@/renderer/state/threadHistoryIndex";
import { selectThreadGoalDockItem } from "./threadGoalState";
import {
  useVisibleThreadBackgroundTasks,
  useVisibleThreadGoalDockState,
  useVisibleThreadTodoDockState,
} from "./useThreadDocksSummary";

const SUBAGENT_DOCK_KINDS = ["subagent"] as const;
const CROSSAGENT_DOCK_KINDS = ["crossagent"] as const;
const WORKFLOW_DOCK_KINDS = ["workflow"] as const;

/**
 * Right-panel "Docks" tab: the thread's informational docks, media gallery, and
 * files & artifacts stacked as sortable sections in one panel.
 */
export function ThreadDocksPanel(props: {
  threadId: string;
  projectLocation?: ProjectLocation;
  visible?: boolean;
}) {
  return (
    <PanelActivity visible={props.visible ?? true}>
      <ThreadDocksContent {...props} />
    </PanelActivity>
  );
}

function ThreadDocksContent({
  threadId,
  projectLocation,
  visible = true,
}: {
  threadId: string;
  projectLocation?: ProjectLocation;
  visible?: boolean;
}) {
  const { t } = useLingui();
  const goalDockState = useVisibleThreadGoalDockState(threadId);
  const goalDockItem = useAppStore((s) => selectThreadGoalDockItem(s, threadId));
  const todoDockState = useVisibleThreadTodoDockState(threadId);
  const todoDockCollapsed = useThreadTodoDockStore(
    (s) => s.byThreadId[threadId]?.collapsed ?? s.defaultCollapsed,
  );
  const savedOrder = useSharedSettings((s) => s.threadDocksOrder);
  const order = normalizeThreadDocksOrder(savedOrder);
  const setOrder = useSharedSettings((s) => s.setThreadDocksOrder);
  const agentKindCounts = useRightPanelAgentKindCounts(threadId);
  const backgroundTaskCount = useVisibleThreadBackgroundTasks(threadId).length;
  const docksShowing = usePanelStore((s) => s.threadDocksPanelOpen && s.rightPanelTab === "docks");
  const [visionCollapse, setVisionCollapse] = useState({ threadId, collapsed: false });
  const visionCollapsed = visionCollapse.threadId === threadId && visionCollapse.collapsed;
  const vision = useThreadAgentVision(threadId, visible, !visionCollapsed);
  const gallery = useThreadGalleryImages(threadId, { lightbox: true, requestPending: visible });
  const videos = useThreadVideos(threadId);
  const { files, artifacts } = useThreadFilesAndArtifacts(threadId);
  const historyIndex = useThreadHistoryIndexEntry(threadId);
  const loadedItemIds = useAppStore((s) => s.runtimeItemIdsByThread[threadId]);
  const thread = useThread(threadId);
  const crewBinding = threadCrewBinding(thread?.config);
  const threadExists = thread !== undefined;
  const usage = useThreadAgentUsage(threadId);
  const focus = usePanelStore((s) => s.threadDocksFocus);
  const containerRef = useRef<HTMLDivElement>(null);
  const lastScrolledFocusRef = useRef<ThreadDockFocus | null>(null);

  const agentTileProps = {
    threadId,
    placement: "right" as const,
    ...(projectLocation ? { projectLocation } : {}),
  };

  const content: Record<ThreadDockKind, ReactNode> = {
    vision: vision ? (
      <ThreadAgentVisionDock
        threadId={threadId}
        vision={vision}
        collapsed={visionCollapsed}
        onCollapsedChange={(collapsed) => setVisionCollapse({ threadId, collapsed })}
      />
    ) : null,
    goal: goalDockState ? (
      <ThreadGoalDock
        threadId={threadId}
        state={goalDockState}
        placement="right"
        onDismiss={() => {
          if (goalDockItem) useThreadGoalDockStore.getState().dismiss(threadId, goalDockItem);
        }}
      />
    ) : null,
    plan: todoDockState ? (
      <ThreadTodoDock
        collapsed={todoDockCollapsed}
        placement="right"
        state={todoDockState}
        onCollapsedChange={(collapsed) =>
          useThreadTodoDockStore.getState().setCollapsed(threadId, collapsed)
        }
        onRetire={() =>
          useThreadTodoDockStore.getState().retire(threadId, todoDockState.sourceItemId)
        }
      />
    ) : null,
    agents:
      agentKindCounts.subagent > 0 ? (
        <ActiveSubAgentTile {...agentTileProps} kinds={SUBAGENT_DOCK_KINDS} />
      ) : null,
    crossagents:
      agentKindCounts.crossagent > 0 || crewBinding !== undefined ? (
        <ActiveSubAgentTile
          {...agentTileProps}
          kinds={CROSSAGENT_DOCK_KINDS}
          {...(crewBinding ? { crewBinding } : {})}
          {...(thread ? { thread } : {})}
        />
      ) : null,
    workflows:
      agentKindCounts.workflow > 0 ? (
        <ActiveSubAgentTile {...agentTileProps} kinds={WORKFLOW_DOCK_KINDS} />
      ) : null,
    backgroundTasks:
      backgroundTaskCount > 0 ? (
        <ThreadBackgroundTasksDock threadId={threadId} placement="right" />
      ) : null,
    images:
      gallery.length > 0 || videos.length > 0 ? (
        <ThreadImagesDock
          key={threadId}
          gallery={gallery}
          videos={videos}
          threadId={threadId}
          visible={visible}
        />
      ) : null,
    files:
      files.length > 0 ? (
        <ThreadFilesDock key={threadId} files={files} threadId={threadId} />
      ) : null,
    artifacts:
      artifacts.length > 0 ? (
        <ThreadArtifactsDock key={threadId} artifacts={artifacts} threadId={threadId} />
      ) : null,
    info: threadExists ? <ThreadWorkspaceDock key={threadId} threadId={threadId} /> : null,
    context: threadExists ? <ThreadContextWindowDock key={threadId} threadId={threadId} /> : null,
    usage: usage ? <ThreadAgentUsageDock key={threadId} usage={usage} /> : null,
  };

  // The layer stays mounted while another right-panel tab shows; forgetting
  // the last scroll target when hidden lets the same bubble scroll again on
  // reopen.
  useEffect(() => {
    if (!docksShowing) lastScrolledFocusRef.current = null;
  }, [docksShowing]);

  const indexMissing = historyIndex === undefined;
  useEffect(() => {
    if (visible && loadedItemIds !== undefined && indexMissing)
      ensureThreadHistoryIndexLoaded(threadId);
  }, [visible, threadId, loadedItemIds, indexMissing]);

  const visibleOrder = order.filter((kind) => content[kind] !== null);

  // A bubble click names the active section. Scroll only when that selection
  // changes (once its members mount) so later updates do not fight scrolling.
  const resolvedFocus: ThreadDockKind | null =
    focus === null
      ? null
      : focus === "agents"
        ? (visibleOrder.find(
            (kind) => kind === "agents" || kind === "crossagents" || kind === "workflows",
          ) ?? null)
        : content[focus] !== null
          ? focus
          : null;
  useEffect(() => {
    if (!focus || !resolvedFocus || lastScrolledFocusRef.current === focus) return;
    const target = containerRef.current?.querySelector<HTMLElement>(
      `[data-dock-kind="${resolvedFocus}"]`,
    );
    if (typeof target?.scrollIntoView === "function") {
      target.scrollIntoView({ block: "start" });
      lastScrolledFocusRef.current = focus;
    }
  }, [focus, resolvedFocus]);

  const labels: Record<ThreadDockKind, string> = {
    vision: t`Agent vision`,
    goal: t`Goal`,
    plan: t`Plan`,
    agents: t`Subagents`,
    crossagents: crewBinding ? (crewBinding.name ?? t`Crew`) : t`Crossagents`,
    workflows: t`Workflows`,
    backgroundTasks: t`Background tasks`,
    images: t`Media`,
    files: t`Files`,
    artifacts: t`Artifacts`,
    info: t`Thread info`,
    context: t`Context window`,
    usage: t`Usage`,
  };

  function handleDragEnd(event: DragEndEvent) {
    if (event.canceled) return;
    const source = event.operation.source;
    if (!source || !isSortable(source)) return;
    const next = reorderVisibleThreadDocks(order, visibleOrder, source.initialIndex, source.index);
    setOrder(next);
  }

  return (
    <div
      role="region"
      aria-label={t`Thread docks`}
      className="flex h-full min-h-0 flex-col bg-[var(--content-background)]"
    >
      <div
        ref={containerRef}
        className="min-h-0 flex-1 overflow-y-auto p-2.5 [scrollbar-gutter:stable]"
      >
        {visibleOrder.length === 0 && !threadExists ? (
          <p className="px-1 py-2 text-xs text-foreground-muted">
            <Trans>No active tasks.</Trans>
          </p>
        ) : null}
        <DragDropProvider onDragEnd={handleDragEnd}>
          <div className="flex flex-col gap-2">
            {visibleOrder.map((kind, index) => (
              <DockSection key={kind} kind={kind} index={index} label={labels[kind]}>
                {content[kind]}
              </DockSection>
            ))}
          </div>
        </DragDropProvider>
        {historyIndex?.status === "loading" ? (
          <p role="status" className="px-1 py-2 text-xs text-foreground-muted">
            <Trans>Loading earlier messages…</Trans>
          </p>
        ) : null}
        {historyIndex?.status === "failed" ? (
          <div className="flex items-center gap-2 px-1 py-2">
            <p role="status" className="min-w-0 flex-1 text-xs text-foreground-muted">
              <Trans>Failed to load earlier messages.</Trans>
            </p>
            <Button
              size="sm"
              variant="ghost"
              className="h-6 min-w-0 px-2 text-xs text-foreground"
              onPress={() => ensureThreadHistoryIndexLoaded(threadId)}
            >
              <Trans>Retry</Trans>
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function DockSection({
  kind,
  index,
  label,
  children,
}: {
  kind: ThreadDockKind;
  index: number;
  label: string;
  children: ReactNode;
}) {
  const { t } = useLingui();
  const { ref, handleRef, isDragging } = useSortable({
    id: `thread-dock:${kind}`,
    index,
    type: "thread-dock-order",
    accept: ["thread-dock-order"],
    group: "thread-dock-order",
    data: { kind },
  });
  return (
    <div
      ref={ref}
      data-dock-kind={kind}
      className={`group/dock relative scroll-mt-2 ${isDragging ? "opacity-40" : ""}`}
    >
      <button
        ref={handleRef}
        type="button"
        aria-label={t`Reorder ${label}`}
        className="absolute left-2 top-[7px] z-10 flex h-6 w-4 cursor-grab items-center justify-center rounded-2xl text-muted/40 transition-colors hover:text-foreground outline-none focus-visible:focus-ring active:cursor-grabbing"
      >
        <GripVertical className="size-3.5" />
      </button>
      <ThreadDockSortableScope>
        <div className="flex min-w-0 flex-col gap-2">{children}</div>
      </ThreadDockSortableScope>
    </div>
  );
}
