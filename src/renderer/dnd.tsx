import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { Plugins } from "@dnd-kit/abstract";
import {
  AutoScroller,
  Feedback,
  PointerActivationConstraints,
  type DragDropManager,
} from "@dnd-kit/dom";
import {
  DragDropProvider,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  useDragDropManager,
} from "@dnd-kit/react";
import { isSortable } from "@dnd-kit/react/sortable";
import { useCompactLayout } from "@/renderer/adaptiveLayout";
import { canOpenThreadWindow, openThreadWindow } from "@/renderer/actions/threadWindowActions";
import type { PaneLayout, PaneLayoutAxis, PaneLayoutInsertTarget } from "@/shared/paneLayout";
import { findPanePath } from "@/shared/paneLayout";
import { paneInsertZoneId } from "./components/layout/paneInsertZone";
import { readDragWindowScreenBounds, resolveThreadTearOff } from "./dndThreadTearOff";
import type { PanelDockTarget, PanelDockZone, RightPanelTab } from "./state/panelStore";
import { useFileEditorStore } from "./state/fileEditorStore";
import { useAppStore } from "./state/appStore";
import { getThreadMap, useThread } from "./state/useThread";

export type DragSourceData =
  | { type: "project"; projectId: string }
  | {
      type: "thread";
      threadId: string;
      projectId: string;
      worktreePath?: string;
      sortGroup?: string;
      sortIndex?: number;
      /** The row can't move within its list. It can still be dropped on a pane. */
      sortDisabled?: boolean;
    }
  | { type: "worktree-group"; worktreePath: string; projectId: string; threadIds: string[] }
  | {
      type: "pane";
      paneId: string;
      /** Hidden, chat-only and standalone-window panes can still reorder but never detach. */
      tearOffDisabled?: boolean;
    }
  | { type: "new-thread"; projectId: string }
  | {
      type: "sidebar-panel";
      panel: "files" | "git" | "terminal";
      projectId: string;
      worktreePath?: string;
    }
  | { type: "editor-tab"; path: string }
  | { type: "panel-tab"; tab: RightPanelTab };

export type PaneDropIndicator =
  | { kind: "replace"; paneId: string }
  | { kind: "split-pane"; paneId: string; edge: "left" | "right" | "top" | "bottom" }
  | { kind: "insert-split"; target: PaneLayoutInsertTarget; zoneId: string };

type DndSnapshot = {
  source: DragSourceData | null;
  paneIndicator: PaneDropIndicator | null;
  mainPanelDropActive: boolean;
  panelDockIndicator: PanelDockTarget | null;
};
const EMPTY_DND_SNAPSHOT: DndSnapshot = {
  source: null,
  paneIndicator: null,
  mainPanelDropActive: false,
  panelDockIndicator: null,
};

let dndSnapshot: DndSnapshot = EMPTY_DND_SNAPSHOT;
const dndListeners = new Set<() => void>();

function subscribeDndStore(listener: () => void) {
  dndListeners.add(listener);
  return () => dndListeners.delete(listener);
}

function emitDndStore() {
  for (const listener of dndListeners) {
    listener();
  }
}

function updateDndSnapshot(nextSnapshot: DndSnapshot) {
  if (
    dndSnapshot.source === nextSnapshot.source &&
    dndSnapshot.paneIndicator === nextSnapshot.paneIndicator &&
    dndSnapshot.mainPanelDropActive === nextSnapshot.mainPanelDropActive &&
    dndSnapshot.panelDockIndicator === nextSnapshot.panelDockIndicator
  ) {
    return;
  }
  dndSnapshot = nextSnapshot;
  emitDndStore();
}

function setDragSource(source: DragSourceData | null) {
  updateDndSnapshot({ ...dndSnapshot, source });
}

function setPaneIndicatorState(paneIndicator: PaneDropIndicator | null) {
  updateDndSnapshot({ ...dndSnapshot, paneIndicator });
}

function setMainPanelDropActive(mainPanelDropActive: boolean) {
  updateDndSnapshot({ ...dndSnapshot, mainPanelDropActive });
}

function setPanelDockIndicatorState(panelDockIndicator: PanelDockTarget | null) {
  updateDndSnapshot({ ...dndSnapshot, panelDockIndicator });
}

function useDndSelector<T>(selector: (snapshot: DndSnapshot) => T) {
  return useSyncExternalStore(
    subscribeDndStore,
    () => selector(dndSnapshot),
    () => selector(EMPTY_DND_SNAPSHOT),
  );
}

export function useDragSource() {
  return useDndSelector((snapshot) => snapshot.source);
}

export function useIsDraggingPane(paneId: string) {
  return useDndSelector(
    (snapshot) => snapshot.source?.type === "pane" && snapshot.source.paneId === paneId,
  );
}

export function useIsDraggingThread(threadId: string) {
  return useDndSelector(
    (snapshot) => snapshot.source?.type === "thread" && snapshot.source.threadId === threadId,
  );
}

export function useIsDraggingProject(projectId: string) {
  return useDndSelector(
    (snapshot) => snapshot.source?.type === "project" && snapshot.source.projectId === projectId,
  );
}

export function useIsDraggingWorktreeGroup(worktreePath: string) {
  return useDndSelector(
    (snapshot) =>
      snapshot.source?.type === "worktree-group" && snapshot.source.worktreePath === worktreePath,
  );
}

export function useIsDraggingEditorTab(path: string) {
  return useDndSelector(
    (snapshot) => snapshot.source?.type === "editor-tab" && snapshot.source.path === path,
  );
}

export function useIsAnyEditorTabDragging() {
  return useDndSelector((snapshot) => snapshot.source?.type === "editor-tab");
}

export function useIsMainPanelDropActive() {
  return useDndSelector((snapshot) => snapshot.mainPanelDropActive);
}

/** The dragged panel-tab's projected placement in this zone, or null when not hovering it. */
export function usePanelDockPlacement(zone: PanelDockZone) {
  return useDndSelector((snapshot) =>
    snapshot.panelDockIndicator?.zone === zone ? snapshot.panelDockIndicator.placement : null,
  );
}

export function usePaneDropIndicatorState(paneId: string) {
  return useDndSelector((snapshot) => {
    const paneIndicator = snapshot.paneIndicator;
    if (!paneIndicator) return false as const;
    if (paneIndicator.kind === "replace" && paneIndicator.paneId === paneId)
      return "replace" as const;
    if (paneIndicator.kind !== "split-pane" || paneIndicator.paneId !== paneId)
      return false as const;
    if (paneIndicator.edge === "left") return "insert-left" as const;
    if (paneIndicator.edge === "right") return "insert-right" as const;
    if (paneIndicator.edge === "top") return "insert-top" as const;
    return "insert-bottom" as const;
  });
}

export function useIsInsertSplitHighlighted(zoneId: string) {
  return useDndSelector((snapshot) => {
    const paneIndicator = snapshot.paneIndicator;
    return paneIndicator?.kind === "insert-split" && paneIndicator.zoneId === zoneId;
  });
}

export function useIsRootInsertHighlighted(zoneId: string) {
  return useDndSelector((snapshot) => {
    const paneIndicator = snapshot.paneIndicator;
    return paneIndicator?.kind === "insert-split" && paneIndicator.zoneId === zoneId;
  });
}

const EDGE_THRESHOLD = 0.15;

export type MainPanelDropSource = Extract<
  DragSourceData,
  { type: "project" | "worktree-group" | "sidebar-panel" }
>;

let mainPanelDropZoneElement: HTMLElement | null = null;

/**
 * Registered by `MainPanelDropZone` via a ref callback. Module-level so the
 * dnd handlers can hit-test pointer position against the live element rect
 * without doing a `document.querySelector` on every drag move.
 */
export function setMainPanelDropZoneElement(element: HTMLElement | null): void {
  mainPanelDropZoneElement = element;
}

function isMainPanelDropSource(source: DragSourceData | undefined): source is MainPanelDropSource {
  return (
    source?.type === "sidebar-panel" ||
    source?.type === "project" ||
    source?.type === "worktree-group"
  );
}

type PaneDragSource = Extract<DragSourceData, { type: "pane" }>;

function isPaneDragSource(source: DragSourceData | undefined): source is PaneDragSource {
  return source?.type === "pane";
}

export type PanelTabDragSource = Extract<DragSourceData, { type: "panel-tab" }>;

const panelDockZoneElements = new Map<string, { zone: PanelDockZone; element: HTMLElement }>();

/** Below this the zone is a collapsed panel (or an exit animation) — not a real target. */
const MIN_DOCK_ZONE_SIZE_PX = 24;

/**
 * Registered by `PanelDockDropZone` via a ref callback, keyed per instance so a
 * collapsing panel and the drag-time drop strip can both be registered for the
 * same zone. Like the main-panel drop zone, panel-tab drags are hit-tested
 * manually against the live rects so droppables nested inside panel content
 * (usage sortables, editor tabs, …) cannot steal the drop target.
 */
export function setPanelDockZoneElement(
  id: string,
  zone: PanelDockZone,
  element: HTMLElement | null,
): void {
  if (element) panelDockZoneElements.set(id, { zone, element });
  else panelDockZoneElements.delete(id);
}

function hitTestPanelDockZones(pointerX: number, pointerY: number): PanelDockTarget | null {
  for (const { zone, element } of panelDockZoneElements.values()) {
    const rect = element.getBoundingClientRect();
    if (rect.width < MIN_DOCK_ZONE_SIZE_PX || rect.height < MIN_DOCK_ZONE_SIZE_PX) continue;
    if (
      pointerX < rect.left ||
      pointerX > rect.right ||
      pointerY < rect.top ||
      pointerY > rect.bottom
    ) {
      continue;
    }
    if (zone === "right-panel") {
      return { zone, placement: pointerY < rect.top + rect.height / 2 ? "top" : "bottom" };
    }
    return { zone, placement: pointerX < rect.left + rect.width / 2 ? "left" : "right" };
  }
  return null;
}

function isPointerInMainPanelDropZone(pointerX: number, pointerY: number): boolean {
  const element = mainPanelDropZoneElement;
  if (!element) return false;
  const rect = element.getBoundingClientRect();
  return (
    pointerX >= rect.left &&
    pointerX <= rect.right &&
    pointerY >= rect.top &&
    pointerY <= rect.bottom
  );
}

function getEdgeZone(
  element: Element,
  pointerX: number,
  pointerY: number,
): "left" | "right" | "top" | "bottom" | "center" {
  const rect = element.getBoundingClientRect();
  const xFrac = (pointerX - rect.left) / rect.width;
  const yFrac = (pointerY - rect.top) / rect.height;

  const distLeft = xFrac;
  const distRight = 1 - xFrac;
  const distTop = yFrac;
  const distBottom = 1 - yFrac;
  const minDist = Math.min(distLeft, distRight, distTop, distBottom);

  if (minDist > EDGE_THRESHOLD) return "center";
  if (minDist === distLeft) return "left";
  if (minDist === distRight) return "right";
  if (minDist === distTop) return "top";
  return "bottom";
}

function computePaneIndicator(
  sourceType: string,
  paneId: string,
  layout: PaneLayout,
  element: Element,
  pointerX: number,
  pointerY: number,
  sourcePaneId?: string,
): PaneDropIndicator | null {
  const zone = getEdgeZone(element, pointerX, pointerY);
  if (sourceType === "pane" && sourcePaneId === paneId) return null;
  if (zone === "center") {
    return { kind: "replace", paneId };
  }
  const siblingInsert = resolveSiblingInsertTarget(layout, paneId, zone);
  if (siblingInsert) {
    return siblingInsert;
  }
  return { kind: "split-pane", paneId, edge: zone };
}

function getNodeAtPath(layout: PaneLayout, path: number[]): PaneLayout | null {
  let current: PaneLayout = layout;
  for (const index of path) {
    if (current.kind !== "split") return null;
    const next = current.children[index];
    if (!next) return null;
    current = next;
  }
  return current;
}

/**
 * The divider between a pane and its sibling, when a drag hovers the pane's
 * inner edge. Dropping there inserts between the two panes instead of splitting
 * the hovered one, so the indicator must be the divider's own zone — the ids are
 * built through the shared helper for exactly that reason.
 */
export function resolveSiblingInsertTarget(
  layout: PaneLayout,
  paneId: string,
  zone: "left" | "right" | "top" | "bottom",
): Extract<PaneDropIndicator, { kind: "insert-split" }> | null {
  const panePath = findPanePath(layout, paneId);
  if (!panePath || panePath.length === 0) return null;

  const parentPath = panePath.slice(0, -1);
  const parent = getNodeAtPath(layout, parentPath);
  if (parent?.kind !== "split") return null;

  const childIndex = panePath[panePath.length - 1]!;
  const axis: PaneLayoutAxis = zone === "left" || zone === "right" ? "vertical" : "horizontal";
  if (parent.axis !== axis) return null;

  const isBefore = zone === "left" || zone === "top";
  if (isBefore && childIndex === 0) return null;
  if (!isBefore && childIndex === parent.children.length - 1) return null;

  const index = isBefore ? childIndex : childIndex + 1;
  return {
    kind: "insert-split",
    target: { path: parentPath, axis, index },
    zoneId: paneInsertZoneId({ axis, path: parentPath, index }),
  };
}

/**
 * Publishes the manager instance so drag handlers can reach its plugin registry
 * synchronously. `useDragDropManager` only resolves inside the provider, so this
 * runs as a child of it.
 */
function DndManagerBridge({ managerRef }: { managerRef: React.RefObject<DragDropManager | null> }) {
  const manager = useDragDropManager();
  useEffect(() => {
    managerRef.current = (manager as DragDropManager | null) ?? null;
    return () => {
      managerRef.current = null;
    };
  }, [manager, managerRef]);
  return null;
}

interface AppDndProviderProps {
  children: React.ReactNode;
  onSidebarSortEnd: (
    source: DragSourceData,
    initialIndex: number,
    finalIndex: number,
    initialGroup: string | undefined,
    finalGroup: string | undefined,
    target: DragSourceData | null,
  ) => void;
  onPaneDrop: (source: DragSourceData, target: PaneDropIndicator | null) => void;
  onMainPanelDrop: (source: MainPanelDropSource) => void;
  onPanelDockDrop: (source: PanelTabDragSource, target: PanelDockTarget) => void;
  paneLayout: PaneLayout;
}

export function AppDndProvider(props: AppDndProviderProps) {
  const compactLayout = useCompactLayout();

  if (compactLayout) {
    return <CompactDndProvider>{props.children}</CompactDndProvider>;
  }

  return <DesktopAppDndProvider {...props} />;
}

export function CompactDndProvider(props: { children: React.ReactNode }) {
  return <DragDropProvider sensors={[]}>{props.children}</DragDropProvider>;
}

function DesktopAppDndProvider(props: AppDndProviderProps) {
  const pointer = useRef({ x: 0, y: 0 });
  const paneIndicatorRef = useRef<PaneDropIndicator | null>(null);
  const mainPanelDropActiveRef = useRef(false);
  const panelDockIndicatorRef = useRef<PanelDockTarget | null>(null);
  const sidebarSortTargetRef = useRef<DragSourceData | null>(null);
  const managerRef = useRef<DragDropManager | null>(null);

  /**
   * Panel-tab drops target whole panes, not positions inside a list, so
   * dnd-kit's edge auto-scrolling only jerks the chat and panel scrollers out
   * from under the pointer. Sortable drags (sidebar threads, editor tabs) still
   * need it, so it is toggled per drag instead of configured away.
   */
  function setAutoScrollEnabled(enabled: boolean) {
    const autoScroller = managerRef.current?.registry.plugins.get(AutoScroller);
    if (!autoScroller) return;
    if (enabled) autoScroller.enable();
    else autoScroller.disable();
  }

  const activePaneTarget = useRef<{
    paneId: string;
    element: Element;
    sourceType: string;
    sourcePaneId?: string;
  } | null>(null);

  useEffect(() => {
    function onPointerMove(event: PointerEvent) {
      pointer.current.x = event.clientX;
      pointer.current.y = event.clientY;
    }
    document.addEventListener("pointermove", onPointerMove, { capture: true, passive: true });
    return () => document.removeEventListener("pointermove", onPointerMove, { capture: true });
  }, []);

  function updatePaneIndicator() {
    const target = activePaneTarget.current;
    if (!target) return;
    const next = computePaneIndicator(
      target.sourceType,
      target.paneId,
      props.paneLayout,
      target.element,
      pointer.current.x,
      pointer.current.y,
      target.sourcePaneId,
    );
    setPaneIndicatorState(next);
    paneIndicatorRef.current = next;
  }

  function updatePanelDockIndicator() {
    const next = hitTestPanelDockZones(pointer.current.x, pointer.current.y);
    const prev = panelDockIndicatorRef.current;
    if (prev && next && prev.zone === next.zone && prev.placement === next.placement) return;
    panelDockIndicatorRef.current = next;
    setPanelDockIndicatorState(next);
  }

  function updateMainPanelDropState(source: DragSourceData | undefined) {
    const isActive =
      isMainPanelDropSource(source) &&
      isPointerInMainPanelDropZone(pointer.current.x, pointer.current.y);
    mainPanelDropActiveRef.current = isActive;
    setMainPanelDropActive(isActive);
    return isActive;
  }

  const sensors = useMemo(
    () => [
      PointerSensor.configure({
        activationConstraints: [new PointerActivationConstraints.Distance({ value: 5 })],
      }),
      KeyboardSensor.configure({
        preventActivation: (event, source) => {
          const target = source.handle ?? source.element;
          if (event.target !== target) return true;
          if (target?.hasAttribute("data-poracode-header-prompt")) {
            return true;
          }
          // Menu-trigger drag activators (e.g. the thread header breadcrumb button)
          // reserve Enter for opening their menu and keep Space for keyboard drag.
          if (target?.getAttribute("aria-haspopup") === "menu" && event.key === "Enter") {
            return true;
          }
          return false;
        },
      }),
    ],
    [],
  );

  // Pane drags use a separate overlay (below), so disable the default tween:
  // moving the real pane element would reparent its chat scroller and reset
  // `scrollTop`. Sidebar sortables keep default feedback.
  const plugins = useMemo(
    () => (defaults: Plugins) =>
      defaults.map((plugin) =>
        plugin === Feedback ? Feedback.configure({ dropAnimation: null }) : plugin,
      ),
    [],
  );

  return (
    <DragDropProvider
      sensors={sensors}
      plugins={plugins}
      onDragStart={(event) => {
        const data = event.operation.source?.data as DragSourceData | undefined;
        if (data) setDragSource(data);
        sidebarSortTargetRef.current = null;
        mainPanelDropActiveRef.current = false;
        setAutoScrollEnabled(data?.type !== "panel-tab");
        // Lets CSS opt chat scrollers out of dnd-kit's AutoScroller ancestor scan.
        document.documentElement.dataset.poracodeDragActive = "true";
      }}
      onDragMove={(event) => {
        const data = event.operation.source?.data as DragSourceData | undefined;
        if (data?.type === "panel-tab") {
          updatePanelDockIndicator();
          return;
        }
        if (isMainPanelDropSource(data)) {
          updateMainPanelDropState(data);
          return;
        }
        if (activePaneTarget.current) {
          updatePaneIndicator();
        }
      }}
      onDragOver={(event) => {
        const target = event.operation.target;
        const data = event.operation.source?.data as DragSourceData | undefined;
        if (data?.type === "panel-tab") {
          updatePanelDockIndicator();
          return;
        }
        if (isMainPanelDropSource(data) && updateMainPanelDropState(data)) {
          activePaneTarget.current = null;
          setPaneIndicatorState(null);
          paneIndicatorRef.current = null;
          return;
        }
        if (!data || !target) {
          activePaneTarget.current = null;
          setPaneIndicatorState(null);
          paneIndicatorRef.current = null;
          mainPanelDropActiveRef.current = false;
          setMainPanelDropActive(false);
          return;
        }

        const targetData = target.data as Record<string, unknown> | undefined;
        const targetType = targetData?.type as string | undefined;

        mainPanelDropActiveRef.current = false;
        setMainPanelDropActive(false);

        if (
          (data.type === "project" || data.type === "thread" || data.type === "worktree-group") &&
          (targetType === "project" || targetType === "thread" || targetType === "worktree-group")
        ) {
          const sidebarTarget = target.data as DragSourceData;
          const isSameTarget =
            (data.type === "project" &&
              sidebarTarget.type === "project" &&
              data.projectId === sidebarTarget.projectId) ||
            (data.type === "thread" &&
              sidebarTarget.type === "thread" &&
              data.threadId === sidebarTarget.threadId) ||
            (data.type === "worktree-group" &&
              sidebarTarget.type === "worktree-group" &&
              data.worktreePath === sidebarTarget.worktreePath);
          if (!isSameTarget) {
            sidebarSortTargetRef.current = sidebarTarget;
          }
        }

        if (
          targetType === "pane-drop-zone" &&
          (data.type === "thread" || data.type === "pane" || data.type === "new-thread")
        ) {
          const paneId = targetData?.paneId as string | undefined;
          const element = target.element;
          if (paneId && element) {
            const sourcePaneId =
              data.type === "thread"
                ? data.threadId
                : data.type === "pane"
                  ? data.paneId
                  : undefined;
            activePaneTarget.current = {
              paneId,
              element,
              sourceType: data.type,
              ...(sourcePaneId ? { sourcePaneId } : {}),
            };
            updatePaneIndicator();
          }
          return;
        }

        if (
          targetType === "pane-insert-zone" &&
          (data.type === "thread" || data.type === "pane" || data.type === "new-thread")
        ) {
          activePaneTarget.current = null;
          const axis = targetData?.axis as PaneLayoutAxis | undefined;
          const index = targetData?.index as number | undefined;
          const zoneId = targetData?.zoneId as string | undefined;
          const path = Array.isArray(targetData?.path) ? (targetData?.path as number[]) : undefined;
          if (
            path &&
            index !== undefined &&
            zoneId &&
            (axis === "horizontal" || axis === "vertical")
          ) {
            const next: PaneDropIndicator = {
              kind: "insert-split",
              target: { path, axis, index },
              zoneId,
            };
            setPaneIndicatorState(next);
            paneIndicatorRef.current = next;
          } else {
            setPaneIndicatorState(null);
            paneIndicatorRef.current = null;
          }
          return;
        }

        activePaneTarget.current = null;
        setPaneIndicatorState(null);
        paneIndicatorRef.current = null;
      }}
      onDragEnd={(event) => {
        const src = event.operation.source;
        const data = src?.data as DragSourceData | undefined;

        // A release outside the window is physical intent to detach, so it is
        // resolved before the pane/sidebar indicators. Those can still hold the
        // last target from inside the window when the pointer leaves it.
        const tearOff = resolveThreadTearOff({
          source: data,
          canceled: event.canceled,
          activatorEvent: event.operation.activatorEvent,
          endEvent: event.nativeEvent,
          capability: canOpenThreadWindow(),
          bounds: readDragWindowScreenBounds(),
        });
        if (tearOff) {
          const thread = tearOff.detach
            ? getThreadMap(useAppStore.getState().threads).get(tearOff.threadId)
            : undefined;
          if (thread) openThreadWindow(thread);
        } else if (!event.canceled && data) {
          if (data.type === "panel-tab") {
            if (panelDockIndicatorRef.current) {
              props.onPanelDockDrop(data, panelDockIndicatorRef.current);
            }
          } else if (
            (data.type === "pane" || data.type === "thread" || data.type === "new-thread") &&
            paneIndicatorRef.current
          ) {
            props.onPaneDrop(data, paneIndicatorRef.current);
          } else if (isMainPanelDropSource(data) && updateMainPanelDropState(data)) {
            props.onMainPanelDrop(data);
          } else if (data.type === "editor-tab" && src && isSortable(src)) {
            useFileEditorStore.getState().reorderTabs(src.initialIndex, src.index);
          } else if (src && isSortable(src) && data.type !== "pane") {
            props.onSidebarSortEnd(
              data,
              src.initialIndex,
              src.index,
              src.initialGroup as string | undefined,
              src.group as string | undefined,
              sidebarSortTargetRef.current,
            );
          }
        }

        activePaneTarget.current = null;
        setDragSource(null);
        setPaneIndicatorState(null);
        setMainPanelDropActive(false);
        setPanelDockIndicatorState(null);
        paneIndicatorRef.current = null;
        mainPanelDropActiveRef.current = false;
        panelDockIndicatorRef.current = null;
        sidebarSortTargetRef.current = null;
        setAutoScrollEnabled(true);
        delete document.documentElement.dataset.poracodeDragActive;
      }}
    >
      <DndManagerBridge managerRef={managerRef} />
      {props.children}
      <DragOverlay
        disabled={(source) => !isPaneDragSource(source?.data as DragSourceData | undefined)}
      >
        {(source) => <PaneDragPreview paneId={(source.data as PaneDragSource).paneId} />}
      </DragOverlay>
    </DragDropProvider>
  );
}

function PaneDragPreview({ paneId }: { paneId: string }) {
  const thread = useThread(paneId);
  return (
    <div className="pointer-events-none flex h-12 min-w-[180px] max-w-[280px] items-center gap-2 rounded-lg border border-[color:var(--border)] bg-[color:var(--surface)] px-3 text-xs shadow-lg">
      <span className="truncate font-medium text-foreground">{thread?.title ?? "Pane"}</span>
    </div>
  );
}
