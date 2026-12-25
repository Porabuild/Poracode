import type { AppView } from "@/shared/contracts";
import { makeDraftPaneId, parseDraftProjectId } from "@/shared/paneId";
import { isCompactLayoutViewport } from "@/renderer/adaptiveLayout";
import { isVisibleUserPromptItem } from "@/shared/runtimeItemVisibility";
import { keepAlivePatch } from "./paneCacheSlice";
import {
  adjustInsertTargetForRemoval,
  buildPaneLayoutFromLegacy,
  collectPaneIds,
  findPaneSlotId,
  insertPaneInLayout,
  removePaneFromLayout,
  splitPaneInLayout,
  swapPaneIdsInLayout,
  type PaneLayoutInsertTarget,
} from "@/shared/paneLayout";
import {
  preservePaneSizeStorageForLayoutChange,
  swapPaneIdsInStorage,
} from "@/renderer/components/layout/paneSizeStorage";
import { reorderIds, type ReorderPlacement } from "../reorder";
import {
  clearFinished,
  currentPaneLayout,
  removePaneFromView,
  replacePaneInView,
  restoreGroupView,
  rowLayoutAfterInsert,
  rowLayoutAfterRemove,
  saveGroupLayout,
} from "./helpers";
import type { SavedGroupLayout } from "./types";
import type { SliceCreator } from "./shared";
import { usePanelStore } from "../panelStore";

let nextChatScrollToPromptToken = 1;

export interface ChatScrollToPromptRequest {
  readonly token: number;
  readonly existingPromptIds: ReadonlySet<string>;
  readonly remaining: number;
}

export interface ViewSlice {
  view: AppView;
  /** Project id of the most recently opened unsubmitted draft, so "New thread" re-opens it. */
  lastDraftProjectId: string | null;
  focusedPaneId: string | null;
  /**
   * Bumped whenever a draft is opened. Client-only surfaces use it to re-roll
   * per-visit content (the news line) even though the draft view stays mounted.
   * Moving the open draft to another project row (`moveDraft`) keeps the visit,
   * so the draft view it remounts resumes that content instead.
   */
  draftVisit: number;
  pendingComposerFocusThreadId: string | null;
  chatScrollToBottomTokens: Record<string, number>;
  chatScrollToPromptRequests: Record<string, ChatScrollToPromptRequest>;
  /** Renderer-only anchors survive pane remounts without persisting scroll state. */
  chatPromptAnchorIds: Record<string, string>;
  /**
   * Optimistic, urgent active-thread id used only for instant sidebar-row
   * highlighting on click. Decoupled from `view.panes` (which drives the heavy
   * pane remount) so the highlight can paint a frame before the blocking mount.
   * Non-null only while an `openThread` switch is in flight.
   */
  pendingActiveThreadId: string | null;
  groupLayouts: Record<string, SavedGroupLayout>;
  setFocusedPane: (paneId: string) => void;
  requestComposerFocus: (threadId: string) => void;
  clearComposerFocusRequest: (threadId: string) => void;
  requestChatScrollToBottom: (threadId: string) => void;
  requestChatScrollToPrompt: (threadId: string, queued?: boolean) => void;
  clearChatPromptAnchor: (threadId: string) => void;
  setPendingActiveThread: (threadId: string | null) => void;
  openDraft: (projectId: string) => void;
  /**
   * Point the open draft at another project row (another project, or the same
   * project on another machine) within the current visit, so per-visit content
   * such as the news line continues. From any other view it opens a draft and
   * starts a visit, like `openDraft`.
   */
  moveDraft: (projectId: string) => void;
  openDraftSideBySide: (projectId: string) => void;
  openHome: () => void;
  openPullRequests: () => void;
  openGitHubActions: (projectId?: string, runId?: number) => void;
  /** A page of its own on phones, a full-window overlay everywhere else. */
  openSchedules: () => void;
  openExperiment: (experimentId: string, projectId: string) => void;
  openThread: (threadId: string) => void;
  openThreadStandalone: (threadId: string) => void;
  openThreadSideBySide: (threadId: string) => void;
  openGroupView: (groupId: string) => void;
  openGroupGrid: (groupId: string) => void;
  closeGroupView: () => void;
  replaceSecondPane: (threadId: string) => void;
  replacePaneAtIndex: (threadId: string, index: number) => void;
  insertPaneAtIndex: (
    threadId: string,
    index: number,
    edge?: "left" | "right" | "top" | "bottom",
  ) => void;
  movePaneToIndex: (
    paneId: string,
    targetIndex: number,
    edge?: "left" | "right" | "top" | "bottom",
  ) => void;
  replacePaneById: (threadId: string, targetPaneId: string) => void;
  splitPaneById: (
    threadId: string,
    targetPaneId: string,
    edge: "left" | "right" | "top" | "bottom",
  ) => void;
  insertPaneAtLayoutTarget: (threadId: string, target: PaneLayoutInsertTarget) => void;
  movePaneToLayoutTarget: (
    paneId: string,
    target: PaneLayoutInsertTarget | { paneId: string; edge: "left" | "right" | "top" | "bottom" },
  ) => void;
  swapPanes: (firstPaneId: string, secondPaneId: string) => void;
  closePane: (threadId: string) => void;
  replacePaneId: (oldId: string, newId: string) => void;
  reorderPanes: (sourceId: string, targetId: string, placement: ReorderPlacement) => void;
}

export const createViewSlice: SliceCreator<ViewSlice> = (set) => ({
  view: { kind: "home" },
  lastDraftProjectId: null,
  focusedPaneId: null,
  draftVisit: 0,
  pendingComposerFocusThreadId: null,
  chatScrollToBottomTokens: {},
  chatScrollToPromptRequests: {},
  chatPromptAnchorIds: {},
  pendingActiveThreadId: null,
  groupLayouts: {},
  setFocusedPane: (paneId) => set({ focusedPaneId: paneId }),
  requestComposerFocus: (threadId) => set({ pendingComposerFocusThreadId: threadId }),
  clearComposerFocusRequest: (threadId) =>
    set((state) =>
      state.pendingComposerFocusThreadId === threadId ? { pendingComposerFocusThreadId: null } : {},
    ),
  requestChatScrollToBottom: (threadId) =>
    set((state) => ({
      chatScrollToBottomTokens: {
        ...state.chatScrollToBottomTokens,
        [threadId]: (state.chatScrollToBottomTokens[threadId] ?? 0) + 1,
      },
      chatScrollToPromptRequests: Object.fromEntries(
        Object.entries(state.chatScrollToPromptRequests).filter(([id]) => id !== threadId),
      ),
    })),
  requestChatScrollToPrompt: (threadId, queued = false) =>
    set((state) => {
      const previous = state.chatScrollToPromptRequests[threadId];
      if (queued && previous) {
        return {
          chatScrollToPromptRequests: {
            ...state.chatScrollToPromptRequests,
            [threadId]: {
              ...previous,
              remaining: previous.remaining + 1,
            },
          },
        };
      }
      const ids = state.runtimeItemIdsByThread[threadId] ?? [];
      const items = state.runtimeItemsByIdByThread[threadId];
      const existingPromptIds = new Set<string>();
      for (const id of ids) {
        if (isVisibleUserPromptItem(items?.[id])) existingPromptIds.add(id);
      }
      return {
        chatScrollToPromptRequests: {
          ...state.chatScrollToPromptRequests,
          [threadId]: {
            token: nextChatScrollToPromptToken++,
            existingPromptIds,
            remaining: 1,
          },
        },
      };
    }),
  clearChatPromptAnchor: (threadId) =>
    set((state) => {
      if (!state.chatPromptAnchorIds[threadId]) return {};
      const anchors = { ...state.chatPromptAnchorIds };
      delete anchors[threadId];
      return { chatPromptAnchorIds: anchors };
    }),
  setPendingActiveThread: (threadId) => set({ pendingActiveThreadId: threadId }),
  openDraft: (projectId) =>
    set((state) => ({
      view: { kind: "draft", projectId },
      lastDraftProjectId: projectId,
      draftVisit: state.draftVisit + 1,
    })),
  moveDraft: (projectId) =>
    set((state) => ({
      view: { kind: "draft", projectId },
      lastDraftProjectId: projectId,
      ...(state.view.kind === "draft" ? {} : { draftVisit: state.draftVisit + 1 }),
    })),
  openDraftSideBySide: (projectId) =>
    set((state) => {
      const draftVisit = state.draftVisit + 1;
      if (state.view.kind !== "thread") {
        return { view: { kind: "draft", projectId }, lastDraftProjectId: projectId, draftVisit };
      }
      if (state.view.activeGroupId) {
        return {
          groupLayouts: saveGroupLayout(state),
          view: { kind: "draft", projectId },
          lastDraftProjectId: projectId,
          draftVisit,
        };
      }
      const draftPaneId = makeDraftPaneId(projectId);
      const existing = state.view.panes;
      if (state.view.paneLayout) {
        const previousLayout = currentPaneLayout(state.view);
        const layout = insertPaneInLayout(
          state.view.paneLayout,
          {
            path: [],
            axis: "vertical",
            index:
              state.view.paneLayout.kind === "split" && state.view.paneLayout.axis === "vertical"
                ? state.view.paneLayout.children.length
                : 1,
          },
          draftPaneId,
        );
        preservePaneSizeStorageForLayoutChange(previousLayout, layout);
        return {
          view: {
            kind: "thread",
            panes: collectPaneIds(layout),
            paneLayout: layout,
          },
          lastDraftProjectId: projectId,
          draftVisit,
        };
      }
      const rl = state.view.rowLayout;
      const newRl = rl ? [...rl.slice(0, -1), rl[rl.length - 1]! + 1] : undefined;
      const nextPanes = [...existing, draftPaneId] as [string, ...string[]];
      const nextView: AppView = {
        ...state.view,
        panes: nextPanes,
        ...(newRl ? { rowLayout: newRl } : {}),
      };
      preservePaneSizeStorageForLayoutChange(
        currentPaneLayout(state.view),
        currentPaneLayout(nextView),
      );
      return {
        view: nextView,
        lastDraftProjectId: projectId,
        draftVisit,
      };
    }),
  openHome: () => set({ view: { kind: "home" } }),
  openPullRequests: () => set({ view: { kind: "pullRequests" } }),
  openGitHubActions: (projectId, runId) =>
    usePanelStore.getState().setGitHubActionsContext({
      ...(projectId ? { projectId } : {}),
      ...(runId ? { runId } : {}),
    }),
  openSchedules: () => {
    if (isCompactLayoutViewport()) set({ view: { kind: "schedules" } });
    else usePanelStore.getState().openAutomationsOverlay();
  },
  openExperiment: (experimentId, projectId) =>
    set((state) => ({
      ...(state.view.kind === "thread" && state.view.activeGroupId
        ? { groupLayouts: saveGroupLayout(state) }
        : {}),
      view: { kind: "experiment", experimentId, projectId },
    })),
  openThreadStandalone: (threadId) =>
    set((state) => {
      const nextView: AppView = { kind: "thread", panes: [threadId] };
      const cleared = clearFinished(state.threads, [threadId]);
      return {
        ...(state.view.kind === "thread" && state.view.activeGroupId
          ? { groupLayouts: saveGroupLayout(state) }
          : {}),
        view: nextView,
        ...(cleared ? { threads: cleared } : {}),
        ...keepAlivePatch(state, threadId),
      };
    }),
  openThread: (threadId) =>
    set((state) => {
      if (state.view.kind === "thread" && state.view.activeGroupId) {
        const thread = state.threads.find((t) => t.id === threadId);
        if (thread?.groupId === state.view.activeGroupId) {
          if (state.view.panes.includes(threadId)) {
            const cleared = clearFinished(state.threads, [threadId]);
            return {
              focusedPaneId: threadId,
              ...(cleared ? { threads: cleared } : {}),
              ...keepAlivePatch(state, threadId),
            };
          }
          const layout = currentPaneLayout(state.view);
          const insertTarget =
            layout.kind === "split" && layout.axis === "vertical"
              ? {
                  path: [] as number[],
                  axis: "vertical" as const,
                  index: layout.children.length,
                }
              : { path: [] as number[], axis: "vertical" as const, index: 1 };
          const newLayout = insertPaneInLayout(layout, insertTarget, threadId);
          preservePaneSizeStorageForLayoutChange(layout, newLayout);
          const nextView: AppView = {
            kind: "thread",
            panes: collectPaneIds(newLayout),
            paneLayout: newLayout,
            activeGroupId: state.view.activeGroupId,
          };
          const cleared = clearFinished(state.threads, nextView.panes);
          return {
            focusedPaneId: threadId,
            ...(cleared ? { view: nextView, threads: cleared } : { view: nextView }),
            ...keepAlivePatch(state, threadId),
          };
        }
        const nextView: AppView = { kind: "thread", panes: [threadId] };
        const cleared = clearFinished(state.threads, [threadId]);
        const gl = saveGroupLayout(state);
        return {
          focusedPaneId: threadId,
          groupLayouts: gl,
          view: nextView,
          ...(cleared ? { threads: cleared } : {}),
          ...keepAlivePatch(state, threadId),
        };
      }

      const clickedThread = state.threads.find((t) => t.id === threadId);
      if (clickedThread?.groupId) {
        const gl = state.view.kind === "thread" ? saveGroupLayout(state) : state.groupLayouts;
        const groupId = clickedThread.groupId;
        const groupThreads = state.threads.filter(
          (t) => t.groupId === groupId && !t.done && !t.archived,
        );
        if (groupThreads.length >= 2) {
          const nextView = restoreGroupView(groupId, groupThreads, gl[groupId]);
          if (nextView) {
            const cleared = clearFinished(state.threads, nextView.panes);
            return {
              focusedPaneId: threadId,
              groupLayouts: gl,
              view: nextView,
              ...(cleared ? { threads: cleared } : {}),
              ...keepAlivePatch(state, threadId),
            };
          }
        }
      }

      if (state.view.kind === "thread") {
        if (state.view.panes.includes(threadId)) {
          const cleared = clearFinished(state.threads, [threadId]);
          return {
            focusedPaneId: threadId,
            ...(cleared ? { threads: cleared } : {}),
            ...keepAlivePatch(state, threadId),
          };
        }
        const nextView = replacePaneInView(state.view, state.view.panes[0]!, threadId);
        const nextPanes = nextView.kind === "thread" ? nextView.panes : [threadId];
        const cleared = clearFinished(state.threads, nextPanes);
        return {
          focusedPaneId: threadId,
          ...(cleared ? { view: nextView, threads: cleared } : { view: nextView }),
          ...keepAlivePatch(state, threadId),
        };
      }
      const nextView: AppView = { kind: "thread", panes: [threadId] };
      const cleared = clearFinished(state.threads, [threadId]);
      return {
        focusedPaneId: threadId,
        ...(cleared ? { view: nextView, threads: cleared } : { view: nextView }),
        ...keepAlivePatch(state, threadId),
      };
    }),
  openThreadSideBySide: (threadId) =>
    set((state) => {
      if (state.view.kind !== "thread") {
        const nextView: AppView = { kind: "thread", panes: [threadId] };
        const cleared = clearFinished(state.threads, [threadId]);
        return {
          ...(cleared ? { view: nextView, threads: cleared } : { view: nextView }),
          ...keepAlivePatch(state, threadId),
        };
      }
      const existing = state.view.panes;
      if (existing.includes(threadId)) {
        const cleared = clearFinished(state.threads, [threadId]);
        return cleared ? { threads: cleared } : {};
      }
      if (state.view.paneLayout) {
        const previousLayout = currentPaneLayout(state.view);
        const layout = insertPaneInLayout(
          state.view.paneLayout,
          {
            path: [],
            axis: "vertical",
            index:
              state.view.paneLayout.kind === "split" && state.view.paneLayout.axis === "vertical"
                ? state.view.paneLayout.children.length
                : 1,
          },
          threadId,
        );
        preservePaneSizeStorageForLayoutChange(previousLayout, layout);
        const panes = collectPaneIds(layout);
        const nextView: AppView = {
          kind: "thread",
          panes,
          paneLayout: layout,
          ...(state.view.activeGroupId ? { activeGroupId: state.view.activeGroupId } : {}),
        };
        const cleared = clearFinished(state.threads, panes);
        return {
          ...(cleared ? { view: nextView, threads: cleared } : { view: nextView }),
          ...keepAlivePatch(state, threadId),
        };
      }
      const nextPanes = [...existing, threadId] as [string, ...string[]];
      const rl = state.view.rowLayout;
      const newRl = rl ? [...rl.slice(0, -1), rl[rl.length - 1]! + 1] : undefined;
      const nextView: AppView = {
        ...state.view,
        panes: nextPanes,
        ...(newRl ? { rowLayout: newRl } : {}),
      };
      preservePaneSizeStorageForLayoutChange(
        currentPaneLayout(state.view),
        currentPaneLayout(nextView),
      );
      const cleared = clearFinished(state.threads, nextPanes);
      return {
        ...(cleared ? { view: nextView, threads: cleared } : { view: nextView }),
        ...keepAlivePatch(state, threadId),
      };
    }),
  openGroupView: (groupId) =>
    set((state) => {
      const gl = saveGroupLayout(state);
      const groupThreads = state.threads.filter(
        (t) => t.groupId === groupId && !t.done && !t.archived,
      );
      const nextView = restoreGroupView(
        groupId,
        groupThreads,
        gl[groupId] ?? state.groupLayouts[groupId],
      );
      if (!nextView) return {};
      const cleared = clearFinished(state.threads, nextView.panes);
      return {
        ...(cleared
          ? { groupLayouts: gl, view: nextView, threads: cleared }
          : { groupLayouts: gl, view: nextView }),
        ...keepAlivePatch(state, nextView.panes),
      };
    }),
  openGroupGrid: (groupId) =>
    set((state) => {
      const groupLayouts = saveGroupLayout(state);
      const panes = state.threads
        .filter((thread) => thread.groupId === groupId && !thread.done && !thread.archived)
        .map((thread) => thread.id);
      if (panes.length === 0) return {};
      const rowLayout =
        panes.length > 3 ? [Math.ceil(panes.length / 2), Math.floor(panes.length / 2)] : undefined;
      const paneLayout = buildPaneLayoutFromLegacy(panes, rowLayout);
      const nonEmptyPanes = panes as [string, ...string[]];
      const view: AppView = {
        kind: "thread",
        panes: nonEmptyPanes,
        paneLayout,
        activeGroupId: groupId,
      };
      const threads = clearFinished(state.threads, nonEmptyPanes);
      return {
        ...(threads ? { groupLayouts, view, threads } : { groupLayouts, view }),
        ...keepAlivePatch(state, nonEmptyPanes),
      };
    }),
  closeGroupView: () =>
    set((state) => {
      if (state.view.kind !== "thread" || !state.view.activeGroupId) return {};
      return { groupLayouts: saveGroupLayout(state), view: { kind: "home" } };
    }),
  replaceSecondPane: (threadId) =>
    set((state) => {
      if (state.view.kind !== "thread" || state.view.panes.length < 2) {
        return {};
      }
      if (state.view.panes.includes(threadId)) {
        return {};
      }
      const nextView = replacePaneInView(state.view, state.view.panes[1]!, threadId);
      const nextPanes = nextView.kind === "thread" ? nextView.panes : [threadId];
      const cleared = clearFinished(state.threads, nextPanes);
      return {
        ...(cleared ? { view: nextView, threads: cleared } : { view: nextView }),
        ...keepAlivePatch(state, threadId),
      };
    }),
  replacePaneAtIndex: (threadId, index) =>
    set((state) => {
      if (state.view.kind !== "thread") {
        const nextView: AppView = { kind: "thread", panes: [threadId] };
        const cleared = clearFinished(state.threads, [threadId]);
        return {
          ...(cleared ? { view: nextView, threads: cleared } : { view: nextView }),
          ...keepAlivePatch(state, threadId),
        };
      }
      const existing = state.view.panes;
      if (existing.includes(threadId) || index < 0 || index >= existing.length) {
        return {};
      }
      const nextView = replacePaneInView(state.view, existing[index]!, threadId);
      const nextPanes = nextView.panes;
      const cleared = clearFinished(state.threads, nextPanes);
      return {
        ...(cleared ? { view: nextView, threads: cleared } : { view: nextView }),
        ...keepAlivePatch(state, threadId),
      };
    }),
  insertPaneAtIndex: (threadId, index, edge) =>
    set((state) => {
      if (state.view.kind !== "thread") {
        const nextView: AppView = { kind: "thread", panes: [threadId] };
        const cleared = clearFinished(state.threads, [threadId]);
        return {
          ...(cleared ? { view: nextView, threads: cleared } : { view: nextView }),
          ...keepAlivePatch(state, threadId),
        };
      }
      const existing = state.view.panes;
      if (existing.includes(threadId)) {
        return {};
      }
      const clampedIndex = Math.max(0, Math.min(existing.length, index));
      const nextPanes = [...existing];
      nextPanes.splice(clampedIndex, 0, threadId);
      const newRl = rowLayoutAfterInsert(state.view.rowLayout, existing.length, clampedIndex, edge);

      const nextView: AppView = {
        ...state.view,
        panes: nextPanes as [string, ...string[]],
        ...(newRl ? { rowLayout: newRl } : {}),
      };
      preservePaneSizeStorageForLayoutChange(
        currentPaneLayout(state.view),
        currentPaneLayout(nextView),
      );
      const cleared = clearFinished(state.threads, nextPanes);
      return {
        ...(cleared ? { view: nextView, threads: cleared } : { view: nextView }),
        ...keepAlivePatch(state, threadId),
      };
    }),
  movePaneToIndex: (paneId, targetIndex, edge) =>
    set((state) => {
      if (state.view.kind !== "thread") return {};
      const existing = state.view.panes;
      const sourceIndex = existing.indexOf(paneId);
      if (sourceIndex === -1) return {};
      const nextPanes = [...existing];
      nextPanes.splice(sourceIndex, 1);
      const adjustedIndex = sourceIndex < targetIndex ? targetIndex - 1 : targetIndex;
      const clampedIndex = Math.max(0, Math.min(nextPanes.length, adjustedIndex));
      nextPanes.splice(clampedIndex, 0, paneId);
      const remainingLayout = rowLayoutAfterRemove(state.view, new Set([sourceIndex]));
      const nextRowLayout = rowLayoutAfterInsert(
        remainingLayout,
        nextPanes.length - 1,
        clampedIndex,
        edge,
      );
      const nextView: AppView = {
        ...state.view,
        panes: nextPanes as [string, ...string[]],
        ...(nextRowLayout ? { rowLayout: nextRowLayout } : {}),
      };
      preservePaneSizeStorageForLayoutChange(
        currentPaneLayout(state.view),
        currentPaneLayout(nextView),
      );
      return {
        view: nextView,
      };
    }),
  replacePaneById: (threadId, targetPaneId) =>
    set((state) => {
      if (state.view.kind !== "thread") {
        const nextView: AppView = { kind: "thread", panes: [threadId] };
        const cleared = clearFinished(state.threads, [threadId]);
        return {
          ...(cleared ? { view: nextView, threads: cleared } : { view: nextView }),
          ...keepAlivePatch(state, threadId),
        };
      }
      if (state.view.panes.includes(threadId) || !state.view.panes.includes(targetPaneId)) {
        return {};
      }
      const nextView = replacePaneInView(state.view, targetPaneId, threadId);
      const panes = nextView.kind === "thread" ? nextView.panes : [threadId];
      const cleared = clearFinished(state.threads, panes);
      return {
        ...(cleared ? { view: nextView, threads: cleared } : { view: nextView }),
        ...keepAlivePatch(state, threadId),
      };
    }),
  splitPaneById: (threadId, targetPaneId, edge) =>
    set((state) => {
      if (state.view.kind !== "thread") {
        const nextView: AppView = { kind: "thread", panes: [threadId] };
        const cleared = clearFinished(state.threads, [threadId]);
        return {
          ...(cleared ? { view: nextView, threads: cleared } : { view: nextView }),
          ...keepAlivePatch(state, threadId),
        };
      }
      if (state.view.panes.includes(threadId) || !state.view.panes.includes(targetPaneId)) {
        return {};
      }
      const previousLayout = currentPaneLayout(state.view);
      const layout = splitPaneInLayout(previousLayout, targetPaneId, threadId, edge);
      preservePaneSizeStorageForLayoutChange(previousLayout, layout);
      const panes = collectPaneIds(layout);
      const nextView: AppView = {
        kind: "thread",
        panes,
        paneLayout: layout,
        ...(state.view.activeGroupId ? { activeGroupId: state.view.activeGroupId } : {}),
      };
      const cleared = clearFinished(state.threads, panes);
      return {
        ...(cleared ? { view: nextView, threads: cleared } : { view: nextView }),
        ...keepAlivePatch(state, threadId),
      };
    }),
  insertPaneAtLayoutTarget: (threadId, target) =>
    set((state) => {
      if (state.view.kind !== "thread") {
        const nextView: AppView = { kind: "thread", panes: [threadId] };
        const cleared = clearFinished(state.threads, [threadId]);
        return {
          ...(cleared ? { view: nextView, threads: cleared } : { view: nextView }),
          ...keepAlivePatch(state, threadId),
        };
      }
      if (state.view.panes.includes(threadId)) return {};
      const previousLayout = currentPaneLayout(state.view);
      const layout = insertPaneInLayout(previousLayout, target, threadId);
      preservePaneSizeStorageForLayoutChange(previousLayout, layout);
      const panes = collectPaneIds(layout);
      const nextView: AppView = {
        kind: "thread",
        panes,
        paneLayout: layout,
        ...(state.view.activeGroupId ? { activeGroupId: state.view.activeGroupId } : {}),
      };
      const cleared = clearFinished(state.threads, panes);
      return {
        ...(cleared ? { view: nextView, threads: cleared } : { view: nextView }),
        ...keepAlivePatch(state, threadId),
      };
    }),
  movePaneToLayoutTarget: (paneId, target) =>
    set((state) => {
      if (state.view.kind !== "thread") return {};
      if (!state.view.panes.includes(paneId)) return {};
      if ("paneId" in target && target.paneId === paneId) return {};

      const layout = currentPaneLayout(state.view);
      const slotId = findPaneSlotId(layout, paneId) ?? paneId;
      const layoutWithoutPane = removePaneFromLayout(layout, paneId);
      if (!layoutWithoutPane) {
        return {};
      }

      const nextLayout =
        "paneId" in target
          ? splitPaneInLayout(layoutWithoutPane, target.paneId, paneId, target.edge, slotId)
          : insertPaneInLayout(
              layoutWithoutPane,
              adjustInsertTargetForRemoval(layout, paneId, target),
              paneId,
              slotId,
            );
      preservePaneSizeStorageForLayoutChange(layout, nextLayout);
      return {
        view: {
          kind: "thread",
          panes: collectPaneIds(nextLayout),
          paneLayout: nextLayout,
          ...(state.view.activeGroupId ? { activeGroupId: state.view.activeGroupId } : {}),
        },
      };
    }),
  swapPanes: (firstPaneId, secondPaneId) =>
    set((state) => {
      if (state.view.kind !== "thread") return {};
      if (
        !state.view.panes.includes(firstPaneId) ||
        !state.view.panes.includes(secondPaneId) ||
        firstPaneId === secondPaneId
      ) {
        return {};
      }
      // Rewrite stored split sizes so each slot keeps its width after the swap.
      // The storage key is derived from the pane id list, so the layout swap
      // alone would shift the key and lose the user's custom proportions.
      swapPaneIdsInStorage(firstPaneId, secondPaneId);
      const layout = swapPaneIdsInLayout(currentPaneLayout(state.view), firstPaneId, secondPaneId);
      return {
        view: {
          kind: "thread",
          panes: collectPaneIds(layout),
          paneLayout: layout,
          ...(state.view.activeGroupId ? { activeGroupId: state.view.activeGroupId } : {}),
        },
      };
    }),
  closePane: (threadId) =>
    set((state) => {
      if (state.view.kind !== "thread") {
        return {};
      }
      const closedDraftProjectId = parseDraftProjectId(threadId);
      const lastDraftPatch =
        closedDraftProjectId !== undefined &&
        closedDraftProjectId === state.lastDraftProjectId &&
        !(closedDraftProjectId in state.draftContents)
          ? { lastDraftProjectId: null }
          : {};
      const activeGid = state.view.activeGroupId;
      if (activeGid) {
        const threads = state.threads.map((t) =>
          t.id === threadId && t.groupId === activeGid
            ? { ...t, groupId: undefined, groupName: undefined }
            : t,
        );
        const nextView = removePaneFromView(state.view, threadId);
        if (nextView.kind === "thread" && nextView.panes.length <= 1) {
          const lastId = nextView.panes[0];
          const dissolvedThreads = threads.map((t) =>
            t.id === lastId && t.groupId === activeGid
              ? { ...t, groupId: undefined, groupName: undefined }
              : t,
          );
          return {
            threads: dissolvedThreads,
            view: { kind: "thread" as const, panes: nextView.panes } satisfies AppView,
            ...lastDraftPatch,
          };
        }
        return {
          threads,
          view: nextView,
          ...lastDraftPatch,
        };
      }
      // Closing a pane does NOT kill the thread, so its terminal stays alive
      // (keep-alive). The cache entry survives; re-opening is instant.
      return {
        view: removePaneFromView(state.view, threadId),
        ...lastDraftPatch,
      };
    }),
  replacePaneId: (oldId, newId) =>
    set((state) => {
      if (state.view.kind !== "thread") {
        return {};
      }
      const idx = state.view.panes.indexOf(oldId);
      if (idx === -1) return {};
      const nextView = replacePaneInView(state.view, oldId, newId);
      const nextPanes = nextView.kind === "thread" ? nextView.panes : [newId];
      const cleared = clearFinished(state.threads, nextPanes);
      const nextDraftProjectId = parseDraftProjectId(newId);
      return {
        ...(cleared ? { view: nextView, threads: cleared } : { view: nextView }),
        ...(nextDraftProjectId ? { lastDraftProjectId: nextDraftProjectId } : {}),
        // A draft pane is replaced by the real thread it started; touch the
        // new thread so its terminal gets keep-alive treatment.
        ...keepAlivePatch(state, newId),
      };
    }),
  reorderPanes: (sourceId, targetId, placement) =>
    set((state) => {
      if (state.view.kind !== "thread") return {};
      const reordered = reorderIds(state.view.panes, sourceId, targetId, placement);
      if (reordered === state.view.panes) return {};
      return { view: { ...state.view, panes: reordered as [string, ...string[]] } };
    }),
});
