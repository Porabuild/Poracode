import {
  dropPendingThreadLaunch,
  peekPendingThreadLaunch,
  trackPendingThreadRemoval,
} from "@/renderer/state/threadLaunchIntents";
import { startTransition } from "react";
import { toast } from "@heroui/react";
import {
  isProjectInWorkspace,
  isThreadInWorkspace,
  type Project,
  type RemoteThreadCommand,
  type Thread,
} from "@/shared/contracts";
import { isHomeProject } from "@/shared/homeScope";
import { friendlyError } from "@/shared/messages";
import { isDraftPaneId, parseDraftProjectId } from "@/shared/paneId";
import { shouldRelaunchThreadOnOpen } from "@/shared/threadRelaunch";
import { isCompactLayoutViewport } from "@/renderer/adaptiveLayout";
import { readBridge } from "@/renderer/bridge";
import { useAppStore } from "@/renderer/state/appStore";
import { readNativeVisualHostId } from "@/renderer/state/nativeVisualOwner";
import { useNativeVisualUiStore } from "@/renderer/state/nativeVisualUiStore";
import { forgetRecentRuntimeWireInterest } from "@/renderer/state/rendererEventInterests";
import { prepareRuntimeThreadReader } from "@/renderer/state/runtimeInterestHydration";
import { pendingRemoteHistoryLookup } from "@/renderer/state/remoteServers/pendingRemoteThreadOpens";
import { readThreadPromptIndex } from "@/renderer/state/threadPromptIndex";
import { findExperimentByThreadId, useExperimentStore } from "@/renderer/state/experimentStore";
import { useDevTerminalStore } from "@/renderer/state/devTerminalStore";
import { usePanelStore } from "@/renderer/state/panelStore";
import { isApplyingHostOriginatedManagedRootMutation } from "@/renderer/state/managedRootCatalog/rootCatalogCommands";
import { entityHost, intentHost, type EntityHost } from "@/renderer/state/entityHost";
import { presentThreadRemoval } from "@/renderer/state/threadRemovalPresentation";
import { isRemoteProjectUnreachable } from "@/renderer/state/remoteServers/reachability";
import { readPairedHostSettings } from "@/renderer/state/pairedHostSettings";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { useSidebarUiStore } from "@/renderer/state/sidebarUiStore";
import { shouldConfirmThreadDelete } from "@/renderer/state/threadDeletePreference";
import {
  getActiveWorkspaceId,
  getKnownWorkspaceIds,
  getLastWorkspaceProjectId,
} from "@/renderer/state/workspaceStore";
import { removeUnlessAtRisk } from "./worktreeRemovalActions";
import { useWorktreeDeleteStore } from "@/renderer/state/worktreeDeleteStore";
import { useContinueInProviderStore } from "@/renderer/state/continueInProviderStore";
import { buildSidebarProjectRows } from "@/renderer/views/MainView/parts/Sidebar/parts/sidebarProjectRows";
import { buildWorkspaceThreadOrder } from "@/renderer/views/MainView/parts/Sidebar/parts/workspaceThreadOrder";
import { resolveWorktreeBranch } from "@/renderer/utils/gitHelpers";
import { closeThreads } from "@/renderer/utils/shellUtils";
import {
  auxiliaryThreadIds,
  hasOwnWindow,
  livesInAnotherWindow,
  useAuxiliaryThreadWindows,
} from "@/renderer/state/auxiliaryThreadWindows";
import { closePanelsForUnloadedThread } from "./panelActions";
import {
  dismissThreadWindow,
  openInMainWindowFromThread,
  returnThreadToMainWindow,
} from "./threadWindowActions";
import { getCurrentProjectId } from "./currentProject";
import { switchWorkspaceForProject } from "./workspaceActions";
import {
  cleanupRemovedWorktreeUi,
  collectOwnedWorktrees,
  deleteWorktreeGroup,
  type OwnedWorktreeGroup,
} from "./worktreeActions";
import {
  askAfterRefusal,
  isWorkAtRiskRefusal,
} from "@/renderer/state/projectRepositories/workAtRiskRefusal";
import {
  consentTo,
  findWorkAtRisk,
  needsAttention,
  type RepositoryWorkConsent,
  type WorktreeAtRisk,
} from "@/renderer/state/projectRepositories/worktreeRemoval";
import {
  catalogEditPatch,
  applyCatalogPatchFields,
  dispatchOptimisticCatalogEdit,
} from "@/renderer/state/pendingCatalogEdits";

let openThreadRequestId = 0;
let threadRuntimeReopenEnabled = true;
const suppressedAutomaticThreadReopens = new Map<string, () => void>();
let cancelPendingThreadOpen: (() => void) | null = null;

function allowAutomaticThreadReopen(threadId: string): void {
  suppressedAutomaticThreadReopens.get(threadId)?.();
  suppressedAutomaticThreadReopens.delete(threadId);
}

/** Browsing saved history must not trigger the restored-pane reconnect pass. */
export function suppressAutomaticThreadReopen(threadId: string): void {
  allowAutomaticThreadReopen(threadId);
  suppressedAutomaticThreadReopens.set(
    threadId,
    useAppStore.subscribe((state, previous) => {
      if (
        state.view.kind !== "thread" ||
        !state.view.panes.includes(threadId) ||
        state.pendingThreadLaunches[threadId] !== undefined ||
        state.connectingThreadIds[threadId] !== undefined ||
        (state.threads !== previous.threads &&
          state.threads.find((thread) => thread.id === threadId)?.status !== "inactive")
      )
        allowAutomaticThreadReopen(threadId);
    }),
  );
}

function nextThreadOpenRequest(): number {
  cancelPendingThreadOpen?.();
  cancelPendingThreadOpen = null;
  return ++openThreadRequestId;
}

/** Reserve navigation while an unopened search result resolves its host row. */
export function claimThreadNavigation(): () => boolean {
  const requestId = nextThreadOpenRequest();
  useAppStore.getState().setPendingActiveThread(null);
  return () => requestId === openThreadRequestId;
}

/**
 * Routes one thread content intent to the host that owns the row, as an
 * explicit host command (the renderer never writes catalog rows locally, so a
 * local-only apply would be display-only). A command the host forwarded back
 * for local mirroring never echoes: the caller's local path applies it.
 */
function dispatchHostThreadMutation(
  thread: Thread,
  command: (remoteThreadId: string) => RemoteThreadCommand,
  apply: () => void,
  onConfirmed?: () => void,
  onRejected?: (error: unknown) => void,
): boolean {
  const host = intentHost(thread);
  if (!host) return false;
  const oldView = useAppStore.getState().view;
  apply();
  const painted = useAppStore.getState().threads.find((row) => row.id === thread.id) ?? thread;
  const paintedView = useAppStore.getState().view;
  const rollbackPatch = catalogEditPatch(thread, painted);
  // Runtime status is live authority, even while a content command is pending.
  // Acknowledging a finished turn must never mask the next turn's working event.
  const { status: _status, ...patch } = rollbackPatch;
  const release = host.pinThread(thread.id);
  void dispatchOptimisticCatalogEdit({
    kind: "thread",
    row: thread,
    patch,
    apply: () => {},
    serverGeneratedFields: ["updatedAt", "archivedAt", "doneAt"],
    write: () => host.sendThreadCommand(command(host.hostId)),
    restore: (base) =>
      useAppStore.setState((state) => ({
        threads: state.threads.map((row) =>
          row.id === thread.id
            ? {
                ...applyCatalogPatchFields(row, base, patch),
                ...(rollbackPatch.status && row.status === painted.status
                  ? { status: thread.status }
                  : {}),
              }
            : row,
        ),
        ...(state.view === paintedView ? { view: oldView } : {}),
      })),
  })
    .then(() => onConfirmed?.())
    .catch((error) => {
      toast.danger(friendlyError(error));
      onRejected?.(error);
    })
    .finally(release);
  return true;
}

export function setThreadRuntimeReopenEnabled(enabled: boolean): void {
  threadRuntimeReopenEnabled = enabled;
}

function discardReplacedDraftContents(targetProjectId: string): void {
  const store = useAppStore.getState();
  const view = store.view;
  if (view.kind === "draft") {
    if (view.projectId !== targetProjectId) store.discardDraftContent(view.projectId);
    return;
  }
  if (view.kind !== "thread") return;
  for (const paneId of view.panes) {
    const draftProjectId = parseDraftProjectId(paneId);
    if (draftProjectId && draftProjectId !== targetProjectId) {
      store.discardDraftContent(draftProjectId);
    }
  }
}

/**
 * Which project a new thread starts in when the caller names none. Every
 * candidate is checked against the active workspace: a workspace switch has to
 * change what "new thread" means, or the fresh draft lands in work the user just
 * navigated away from. The remembered pick comes second so returning to a
 * workspace resumes its last project, while the project currently on screen
 * still wins when it belongs to this workspace.
 */
function resolveNewThreadProjectId(): string | undefined {
  const store = useAppStore.getState();
  const knownWorkspaceIds = new Set(
    (useSharedSettings.getState().workspaces ?? []).map((workspace) => workspace.id),
  );
  const activeWorkspaceId = getActiveWorkspaceId();
  const isVisible = (project: Project) =>
    (isHomeProject(project) || !project.disabled) &&
    isProjectInWorkspace(project, activeWorkspaceId, knownWorkspaceIds);
  const visibleId = (projectId: string | undefined) =>
    store.projects.find(
      (project) =>
        project.id === projectId &&
        isVisible(project) &&
        // A remembered or on-screen Home must obey the same online preference
        // as the fallback below. Explicit project targets bypass this resolver.
        (!isHomeProject(project) || !isRemoteProjectUnreachable(project)),
    )?.id;

  return (
    visibleId(getCurrentProjectId()) ??
    visibleId(getLastWorkspaceProjectId()) ??
    // A browser client mirrors one Home per paired machine; skip offline ones.
    (useSharedSettings.getState().homeScopeEnabled
      ? store.projects.find(
          (project) => isHomeProject(project) && !isRemoteProjectUnreachable(project),
        )?.id
      : undefined) ??
    store.projects.find((project) => !isHomeProject(project) && isVisible(project))?.id ??
    // Nothing in this workspace: better a draft in another workspace's project
    // than dropping the user back on Home with no way to type.
    store.projects.find((project) => !project.disabled && !isHomeProject(project))?.id
  );
}

export function openNewThread(projectId?: string): void {
  nextThreadOpenRequest();
  const targetProjectId = projectId ?? resolveNewThreadProjectId();
  startTransition(() => {
    if (!targetProjectId) {
      useAppStore.getState().openHome();
      return;
    }
    const mode = useSharedSettings.getState().newThreadMode;
    const view = useAppStore.getState().view;
    if (mode === "panel" && view.kind === "thread" && view.panes.length > 0) {
      useAppStore.getState().openDraftSideBySide(targetProjectId);
    } else {
      discardReplacedDraftContents(targetProjectId);
      useAppStore.getState().openDraft(targetProjectId);
    }
  });
}

export function openNewThreadSideBySide(projectId: string): void {
  nextThreadOpenRequest();
  startTransition(() => {
    useAppStore.getState().openDraftSideBySide(projectId);
  });
}

export function openNewThreadInWorktree(input: {
  projectId: string;
  worktreePath: string;
  worktreeBranch: string;
}): void {
  nextThreadOpenRequest();
  startTransition(() => {
    const store = useAppStore.getState();
    store.setPendingDraftWorktreeSelection(input.projectId, {
      branch: input.worktreeBranch,
      baseBranch: input.worktreeBranch,
      isWorktree: true,
      worktreePath: input.worktreePath,
    });
    const mode = useSharedSettings.getState().newThreadMode;
    const view = useAppStore.getState().view;
    if (mode === "panel" && view.kind === "thread" && view.panes.length > 0) {
      useAppStore.getState().openDraftSideBySide(input.projectId);
    } else {
      discardReplacedDraftContents(input.projectId);
      useAppStore.getState().openDraft(input.projectId);
    }
  });
}

export function openThread(
  threadId: string,
  options?: {
    focusComposer?: boolean;
    standalone?: boolean;
    switchWorkspace?: boolean;
    reopenRuntime?: boolean;
  },
): void {
  if (openInMainWindowFromThread({ kind: "thread", threadId })) return;
  const requestId = nextThreadOpenRequest();
  allowAutomaticThreadReopen(threadId);
  const store = useAppStore.getState();
  const thread = store.threads.find((item) => item.id === threadId);
  if (thread && options?.switchWorkspace) {
    switchWorkspaceForProject(thread.projectId);
  }
  const standalone = options?.standalone ?? findExperimentByThreadId(threadId) !== undefined;

  // Phase 1 (urgent): flip the optimistic active-thread id in its own cheap
  // commit so the sidebar row highlights immediately. This does not touch
  // `view.panes`, so it does not trigger the heavy pane remount. Snapshot the
  // current view so the deferred swap can bail if the user navigates elsewhere
  // within the frame (setPendingActiveThread leaves `view`'s reference intact).
  store.setPendingActiveThread(threadId);
  const viewAtSchedule = store.view;

  // Phase 2 (deferred): perform the real pane swap that mounts the target
  // thread. Kept behind a frame so the highlight paints first; the previous
  // pane stays visible until the new one mounts (no blank flash).
  const applyOpen = (reopenRuntime = true) => {
    // Superseded by a newer openThread — that call owns the pending id and will
    // clear it, so leave it untouched here.
    if (requestId !== openThreadRequestId) return false;
    // The user navigated somewhere else (Home/Draft/another pane) during the
    // frame; honor that instead of clobbering it, and drop the stale highlight.
    if (useAppStore.getState().view !== viewAtSchedule) {
      useAppStore.getState().setPendingActiveThread(null);
      return false;
    }

    startTransition(() => {
      const nextStore = useAppStore.getState();
      if (options?.reopenRuntime === false) suppressAutomaticThreadReopen(threadId);
      if (standalone) nextStore.openThreadStandalone(threadId);
      else nextStore.openThread(threadId);
      // Clear in the same auto-batched commit as the pane swap so the highlight
      // hands off to `view.panes` without a flicker.
      nextStore.setPendingActiveThread(null);
      // Opening a thread on the desktop is a handoff to its composer. GUI
      // panes deliberately keep their DOM slot mounted across thread switches,
      // so mount-time autofocus alone cannot cover this path.
      if (options?.focusComposer !== false && !isCompactLayoutViewport()) {
        useAppStore.getState().requestComposerFocus(threadId);
      }
      // Late-rendering items (virtualizer measurement, hydration, streaming) can
      // leave the chat slightly above the bottom on reopen. Re-arm stick-to-bottom
      // so any post-mount growth keeps the view pinned.
      if (thread?.presentationMode === "gui") {
        useAppStore.getState().requestChatScrollToBottom(threadId);
      }
    });

    if (
      reopenRuntime &&
      options?.reopenRuntime !== false &&
      threadRuntimeReopenEnabled &&
      thread?.status === "inactive"
    ) {
      reopenStoredThread(threadId);
    }
    return true;
  };

  // Retain the live stream so the mounted reader adopts this baseline.
  // On a paired host let the mounted rail request its outline if it has room.
  // Otherwise it can take the only idle connection ahead of the transcript.
  if (thread?.presentationMode === "gui") {
    if (!thread.remoteServerId) void readThreadPromptIndex(threadId);
    let unsubscribe = () => {};
    let active = true;
    let opened = false;
    let ready = false;
    let succeeded = false;
    let frameId: number | undefined;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const retire = () => {
      active = false;
      clearTimeout(timeoutId);
      if (frameId !== undefined) cancelAnimationFrame(frameId);
      unsubscribe();
      if (cancelPendingThreadOpen === cancel) cancelPendingThreadOpen = null;
    };
    const reader = prepareRuntimeThreadReader(threadId, retire);
    const cancel = () => {
      if (!active) return;
      retire();
      reader.release();
      if (requestId === openThreadRequestId) {
        useAppStore.getState().setPendingActiveThread(null);
      }
    };
    cancelPendingThreadOpen = cancel;
    unsubscribe = useAppStore.subscribe((state, previous) => {
      const departed = opened
        ? state.view.kind !== "thread" || !state.view.panes.includes(threadId)
        : state.view !== viewAtSchedule;
      if (
        departed ||
        (state.threads !== previous.threads &&
          !state.threads.some((candidate) => candidate.id === threadId))
      ) {
        cancel();
        return;
      }
    });
    const finishOpen = () => {
      if (!active || opened) return;
      clearTimeout(timeoutId);
      opened = true;
      if (!applyOpen(ready && succeeded)) return cancel();
    };
    const finishRead = (result: boolean | void) => {
      ready = true;
      succeeded = result !== false;
      if (!opened) {
        return;
      }
      // The pane can adopt the reader while the baseline is still pending.
      // Reconnect only after that read settles, while this navigation still
      // owns the visible pane; a late read must not restart a departed thread.
      const state = useAppStore.getState();
      if (
        succeeded &&
        requestId === openThreadRequestId &&
        state.view.kind === "thread" &&
        state.view.panes.includes(threadId) &&
        threadRuntimeReopenEnabled &&
        options?.reopenRuntime !== false
      ) {
        reopenStoredThread(threadId);
      }
    };
    frameId = requestAnimationFrame(() => {
      const lookup = pendingRemoteHistoryLookup(threadId);
      if (lookup) void lookup.then(finishOpen);
      else finishOpen();
    });
    if (!opened) timeoutId = setTimeout(finishOpen, 50);
    void reader.ready.then(finishRead, () => finishRead(false));
    return;
  }
  // Defer the heavy pane swap one frame so the urgent highlight commit paints
  // first. requestAnimationFrame alone is not enough: Chromium parks rAF
  // entirely for occluded windows, which would stall the open until the window
  // is next visible (e.g. thread opens driven from the mobile remote). The
  // timeout fallback keeps the swap flowing (throttled timers still fire) while
  // the rAF path preserves the paint-first ordering when visible.
  let applied = false;
  let frameId: number | null = null;
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  const applyOnce = () => {
    if (applied) return;
    applied = true;
    if (frameId !== null) cancelAnimationFrame(frameId);
    if (timeoutId !== null) clearTimeout(timeoutId);
    applyOpen();
  };
  frameId = requestAnimationFrame(applyOnce);
  if (!applied) timeoutId = setTimeout(applyOnce, 50);
}

/**
 * Open the thread immediately before/after the current one in the sidebar's
 * visible order (the "Next chat" / "Previous chat" shortcuts). Navigation is
 * scoped to the current thread's project and wraps around at the ends. The order
 * mirrors the sidebar exactly — same sort mode and starred/recent grouping — but
 * with worktree groups expanded and the "See more" cap lifted so every
 * non-archived thread is reachable, even ones not currently rendered.
 */
export function switchToAdjacentThread(current: Thread, direction: "next" | "previous"): void {
  const store = useAppStore.getState();
  const knownWorkspaceIds = getKnownWorkspaceIds();
  const activeWorkspaceId = getActiveWorkspaceId();
  const auxiliaryIds = useAuxiliaryThreadWindows.getState().hiddenThreadIds;
  const projectThreads = store.threads.filter(
    (thread) =>
      !auxiliaryIds.has(thread.id) &&
      thread.projectId === current.projectId &&
      !thread.archived &&
      // Home threads filed under other workspaces are hidden from the sidebar,
      // so the shortcuts must not wrap into them either.
      isThreadInWorkspace(thread, activeWorkspaceId, knownWorkspaceIds),
  );
  if (projectThreads.length < 2) return;

  const orderedIds = buildSidebarProjectRows({
    projectId: current.projectId,
    projectThreads,
    sortMode: usePanelStore.getState().threadSortMode,
    collapsedWorktrees: {},
    expandAllGroups: true,
    visibleLimit: Number.MAX_SAFE_INTEGER,
  }).flatMap((row) => (row.kind === "thread" ? [row.thread.id] : []));

  const index = orderedIds.indexOf(current.id);
  if (index === -1) return;
  const delta = direction === "next" ? 1 : -1;
  const nextId = orderedIds[(index + delta + orderedIds.length) % orderedIds.length];
  if (nextId && nextId !== current.id) openThread(nextId);
}

/**
 * Workspace-wide twin of {@link switchToAdjacentThread} ("Next/Previous chat in
 * workspace"): cycles every navigable thread in the active workspace instead of
 * stopping at the current thread's project. The order comes from the shared
 * sidebar row model — same sort mode, grouping/layout, and project order, with
 * worktree groups expanded and the "See more" cap lifted — so collapsed and
 * overflowed rows are reachable just as they are for the project-local command.
 * Archived, auxiliary, disabled/hidden, and out-of-workspace rows are excluded.
 * Wraps at both ends like the project-local command.
 */
export function switchToAdjacentThreadInWorkspace(
  current: Thread,
  direction: "next" | "previous",
): void {
  const orderedIds = buildWorkspaceThreadOrder();
  const index = orderedIds.indexOf(current.id);
  if (index === -1) return;
  const delta = direction === "next" ? 1 : -1;
  const nextId = orderedIds[(index + delta + orderedIds.length) % orderedIds.length];
  if (nextId && nextId !== current.id) openThread(nextId);
}

export function reopenStoredThread(threadId: string): void {
  // A thread in its own window is started by that window. Here the pane is a
  // placeholder, so a queued launch would wait for a view that never mounts.
  if (livesInAnotherWindow(threadId)) return;
  allowAutomaticThreadReopen(threadId);
  const store = useAppStore.getState();
  const thread = store.threads.find((item) => item.id === threadId);
  if (!thread) return;
  if (
    !shouldRelaunchThreadOnOpen(thread) ||
    store.pendingThreadLaunches[thread.id] !== undefined ||
    store.connectingThreadIds[thread.id] !== undefined
  ) {
    return;
  }

  const isGuiReconnect = thread.presentationMode === "gui";
  // Match ThreadSessionManager.sendThreadInput's inactive/no-session refusal.
  // Opening a saved pane must not silently start a fresh GUI session under
  // its existing transcript.
  if (isGuiReconnect && !thread.sessionRef && !thread.canResumeWithConfig) return;
  startTransition(() => {
    store.updateThreadRuntime(thread.id, {
      status: isGuiReconnect ? "idle" : "launching",
      attention: "none",
      ...(thread.sessionRef ? { sessionRef: thread.sessionRef } : {}),
      canResumeWithConfig: thread.canResumeWithConfig || thread.sessionRef !== undefined,
    });
    if (isGuiReconnect) store.beginThreadConnecting(thread.id);
  });
  // Local and remote share this queue; performInitialThreadLaunch picks the
  // host (local bridge vs remote client.startThread).
  store.queueThreadLaunch(thread.id, "");
}

export async function unloadStoredThread(
  threadId: string,
  options?: { closeThreadPane?: boolean; keepSidePanels?: boolean },
): Promise<void> {
  const thread = useAppStore.getState().threads.find((item) => item.id === threadId);
  if (!thread || thread.status === "inactive") {
    return;
  }

  const view = useAppStore.getState().view;
  const inVisiblePane = view.kind === "thread" && view.panes.includes(threadId);

  await readBridge().closeThread({ threadId });
  forgetRecentRuntimeWireInterest(threadId);
  entityHost(thread)?.refreshCatalog();
  startTransition(() => {
    useAppStore.getState().markThreadExited(threadId);
    if (inVisiblePane && !options?.keepSidePanels) {
      closePanelsForUnloadedThread(thread);
    }
    if (options?.closeThreadPane && inVisiblePane) {
      useAppStore.getState().closePane(threadId);
    }
  });
}

export function sweepStaleThreads(): void {
  const localStaleThreadUnloadMinutes = useSharedSettings.getState().staleThreadUnloadMinutes;
  const store = useAppStore.getState();
  const visibleThreadIds = new Set(store.view.kind === "thread" ? store.view.panes : []);
  for (const id of auxiliaryThreadIds()) visibleThreadIds.add(id);
  if (store.view.kind === "experiment") {
    const experiment = useExperimentStore.getState().experiments[store.view.experimentId];
    for (const candidate of experiment?.candidates ?? []) {
      visibleThreadIds.add(candidate.threadId);
    }
  }
  const now = Date.now();

  for (const thread of store.threads) {
    if (visibleThreadIds.has(thread.id) || thread.status !== "idle" || !thread.sessionRef) {
      continue;
    }
    const host = entityHost(thread);
    const unloadMinutes = host?.connectionKey
      ? (readPairedHostSettings(host.connectionKey)?.staleThreadUnloadMinutes ?? 0)
      : localStaleThreadUnloadMinutes;
    if (unloadMinutes <= 0) {
      continue;
    }
    const staleBefore = now - unloadMinutes * 60_000;
    const updatedAtMs = new Date(thread.updatedAt).getTime();
    const lastViewedAtMs = store.lastViewedAtByThreadId[thread.id] ?? 0;
    const lastActiveMs = Math.max(updatedAtMs, lastViewedAtMs);
    if (lastActiveMs > staleBefore) {
      continue;
    }

    void unloadStoredThread(thread.id).catch(() => undefined);
  }
}

export function archiveThread(threadId: string): void {
  if (findExperimentByThreadId(threadId)) return;
  const thread = useAppStore.getState().threads.find((candidate) => candidate.id === threadId);
  if (
    thread &&
    dispatchHostThreadMutation(
      thread,
      (remoteThreadId) => ({
        kind: "archive",
        threadId: remoteThreadId,
      }),
      () => useAppStore.getState().archiveThread(threadId),
      () => closeOwnThreadWindow(threadId),
    )
  )
    return;
  closeOwnThreadWindow(threadId);
  if (!isApplyingHostOriginatedManagedRootMutation())
    void unloadStoredThread(threadId).catch(() => undefined);
  useAppStore.getState().archiveThread(threadId);
}

/** Archive and Done close the thread's own window, as they close its pane. */
function closeOwnThreadWindow(threadId: string): void {
  if (hasOwnWindow(threadId)) dismissThreadWindow(threadId);
}

export function unarchiveThread(threadId: string): void {
  const store = useAppStore.getState();
  const thread = store.threads.find((candidate) => candidate.id === threadId);
  if (!thread) return;
  if (
    dispatchHostThreadMutation(
      thread,
      (remoteThreadId) => ({ kind: "unarchive", threadId: remoteThreadId }),
      () => useAppStore.getState().unarchiveThread(threadId),
    )
  )
    return;
  store.unarchiveThread(threadId);
}

export function unloadThread(threadId: string): void {
  void unloadStoredThread(threadId, { closeThreadPane: true }).catch((error) =>
    toast.danger(friendlyError(error)),
  );
}

/**
 * Marks a thread done: unloads its runtime, drops the worktree's terminal tabs
 * once no live thread is left there, and flips the store flag. When this was
 * the worktree's last open thread, the sidebar worktree group is now fully
 * done and gets collapsed. Shared by the manual affordances (context menu,
 * sidebar Done button) and the PR-merge automation.
 */
export function markThreadDone(threadId: string): void {
  if (findExperimentByThreadId(threadId)) return;
  const store = useAppStore.getState();
  const thread = store.threads.find((t) => t.id === threadId);
  if (!thread || thread.done) return;
  if (
    dispatchHostThreadMutation(
      thread,
      (remoteThreadId) => ({ kind: "set-done", threadId: remoteThreadId, done: true }),
      () => useAppStore.getState().markThreadDone(threadId),
      () => cleanupDoneThread(threadId),
    )
  )
    return;

  store.markThreadDone(threadId);
  cleanupDoneThread(threadId);
}

/** Confirmation-only, idempotent cleanup for a thread whose visible flag may already be painted. */
export function cleanupDoneThread(threadId: string): void {
  const store = useAppStore.getState();
  const thread = store.threads.find((row) => row.id === threadId);
  if (!thread?.done) return;
  closeOwnThreadWindow(threadId);
  void unloadStoredThread(threadId, { keepSidePanels: true }).catch(() => undefined);
  const worktreePath = thread.worktreePath;
  const isLastOpenWorktreeThread =
    worktreePath !== undefined &&
    store.threads.every(
      (t) => t.id === threadId || t.worktreePath !== worktreePath || t.done || t.archived,
    );
  if (worktreePath && isLastOpenWorktreeThread) {
    useSidebarUiStore.getState().setWorktreeCollapsed(worktreePath, true);
    const termStore = useDevTerminalStore.getState();
    const removedTabIds = termStore.removeTabsForWorktree(worktreePath);
    void closeThreads(removedTabIds);
    if (termStore.source === "project" && termStore.activeWorktreePath === worktreePath) {
      termStore.closePanel();
    }
  }
}

export function toggleMarkThreadDone(threadId: string): void {
  if (findExperimentByThreadId(threadId)) return;
  const store = useAppStore.getState();
  const thread = store.threads.find((t) => t.id === threadId);
  if (!thread) return;
  const done = !thread.done;
  if (
    dispatchHostThreadMutation(
      thread,
      (remoteThreadId) => ({ kind: "set-done", threadId: remoteThreadId, done }),
      () => {
        const nextStore = useAppStore.getState();
        if (done) nextStore.markThreadDone(threadId);
        else nextStore.unmarkThreadDone(threadId);
      },
      () => {
        if (done) cleanupDoneThread(threadId);
      },
    )
  )
    return;
  if (thread.done) {
    store.unmarkThreadDone(threadId);
  } else {
    markThreadDone(threadId);
  }
}

export function toggleStarThread(threadId: string): void {
  const store = useAppStore.getState();
  const thread = store.threads.find((t) => t.id === threadId);
  if (!thread) return;
  const starred = !thread.starred;
  if (
    dispatchHostThreadMutation(
      thread,
      (remoteThreadId) => ({ kind: "set-starred", threadId: remoteThreadId, starred }),
      () => {
        const nextStore = useAppStore.getState();
        if (starred) nextStore.starThread(threadId);
        else nextStore.unstarThread(threadId);
      },
    )
  )
    return;
  if (thread.starred) {
    store.unstarThread(threadId);
  } else {
    store.starThread(threadId);
  }
}

export function renameThread(threadId: string, title: string): void {
  const store = useAppStore.getState();
  const thread = store.threads.find((candidate) => candidate.id === threadId);
  if (
    thread &&
    dispatchHostThreadMutation(
      thread,
      (remoteThreadId) => ({ kind: "rename", threadId: remoteThreadId, title }),
      () => useAppStore.getState().renameThread(threadId, title),
    )
  )
    return;
  store.renameThread(threadId, title);
}

/**
 * Tag a thread with worktree metadata. Local threads update the store (and
 * persist via the app DB); remote projected threads go through the host's
 * existing `set-worktree` command so the durable row is updated on the machine
 * that owns the project.
 */
export async function setThreadWorktree(
  threadId: string,
  worktreePath: string,
  worktreeBranch?: string,
  options?: { isNewWorktree?: boolean; preserveProvisioning?: boolean },
): Promise<void> {
  const store = useAppStore.getState();
  const thread = store.threads.find((candidate) => candidate.id === threadId);
  if (!thread) return;

  const apply = () => {
    useAppStore.getState().setThreadWorktree(threadId, worktreePath, worktreeBranch, {
      ...(options?.preserveProvisioning ? { preserveProvisioning: true } : {}),
    });
  };

  const host = intentHost(thread);
  if (host) {
    const release = host.pinThread(threadId);
    try {
      await host.sendThreadCommand({
        kind: "set-worktree",
        threadId: host.hostId,
        worktreePath,
        ...(worktreeBranch ? { worktreeBranch } : {}),
        ...(options?.isNewWorktree ? { isNewWorktree: true } : {}),
      });
    } finally {
      release();
    }
  }
  apply();
}

/** Clear the unread completion marker without navigating the source desktop. */
export function acknowledgeThread(threadId: string): void {
  const thread = useAppStore.getState().threads.find((item) => item.id === threadId);
  const apply = () => {
    useAppStore.setState((state) => {
      const current = state.threads.find((item) => item.id === threadId);
      if (current?.status !== "finished") return {};
      return {
        threads: state.threads.map((item) =>
          item.id === threadId ? { ...item, status: "idle" as const } : item,
        ),
      };
    });
  };
  if (
    thread &&
    dispatchHostThreadMutation(
      thread,
      (remoteThreadId) => ({ kind: "acknowledge", threadId: remoteThreadId }),
      apply,
    )
  )
    return;
  apply();
}

function deleteThreadOnly(
  threadId: string,
  record?: Thread,
  completion?: { resolve: () => void; reject: (error: unknown) => void },
): void {
  const store = useAppStore.getState();
  const thread = store.threads.find((candidate) => candidate.id === threadId) ?? record;
  const host = entityHost(thread);
  const pendingLaunch = peekPendingThreadLaunch(threadId);
  const visualHostId = thread ? readNativeVisualHostId(thread) : undefined;
  const visualThreadId = thread?.remoteId ?? threadId;
  const forgetVisuals = () =>
    useNativeVisualUiStore.getState().forgetThread(visualHostId, visualThreadId);
  const persistedProvisioning =
    store.provisioningWorktreeThreadIds[threadId] === true &&
    host !== undefined &&
    (pendingLaunch?.metadataCreated === true || pendingLaunch?.metadataCreationUncertain === true);
  if (store.provisioningWorktreeThreadIds[threadId] === true && !persistedProvisioning) {
    store.deleteThread(threadId);
    completion?.resolve();
    return;
  }
  const removal = persistedProvisioning ? Promise.withResolvers<boolean>() : undefined;
  if (removal) trackPendingThreadRemoval(threadId, removal.promise);
  const confirmRemoteDelete = () => {
    forgetVisuals();
    // A successful explicit delete is authoritative resolution of any
    // retained uncertain launch episode. Keep the marker until command
    // success so a refused or ambiguous delete can still replay the exact
    // original launch operation.
    if (host?.isCurrent()) host.removeConfirmedThreads([threadId]);
    dropPendingThreadLaunch(threadId);
    removal?.resolve(true);
    void readBridge()
      .closeSideChatPanel?.(threadId)
      .catch((error: unknown) => toast.danger(friendlyError(error)));
    dismissThreadWindow(threadId);
    completion?.resolve();
  };
  if (
    thread &&
    dispatchHostThreadMutation(
      thread,
      (remoteThreadId) => ({ kind: "delete", threadId: remoteThreadId }),
      () => useAppStore.getState().archiveThread(threadId),
      confirmRemoteDelete,
      (error) => {
        removal?.resolve(false);
        completion?.reject(error);
      },
    )
  )
    return;
  // A host-originated delete is already authoritative and deliberately
  // bypasses command echo. Retire any locally retained uncertain launch just
  // as the successful user-command path does.
  if (host) dropPendingThreadLaunch(threadId);
  const hostOriginated = isApplyingHostOriginatedManagedRootMutation();
  if (hostOriginated) forgetVisuals();
  removal?.resolve(true);
  store.deleteThread(threadId);
  void readBridge()
    .closeSideChatPanel?.(threadId)
    .catch((error: unknown) => toast.danger(friendlyError(error)));
  dismissThreadWindow(threadId);
  if (!hostOriginated)
    void readBridge()
      .closeThread({ threadId })
      .catch(() => undefined);
  if (completion)
    void readBridge()
      .dbDeleteThread(threadId)
      .then(() => {
        forgetVisuals();
        completion.resolve();
      }, completion.reject);
}

/** Dispose a retained auxiliary row even when it is outside the loaded catalog page. */
export function deleteThreadRecord(thread: Thread): Promise<void> {
  return new Promise((resolve, reject) => deleteThreadOnly(thread.id, thread, { resolve, reject }));
}

/** True when `threadId` is the only thread still using `worktreePath`. */
function ownsWorktreeAlone(threadId: string, worktreePath: string): boolean {
  return !useAppStore
    .getState()
    .threads.some(
      (candidate) => candidate.worktreePath === worktreePath && candidate.id !== threadId,
    );
}

/**
 * Deletes a thread, also removing its worktree directory when this was the last
 * thread using it. Confirmation is the caller's job — see `requestDeleteThread`
 * for the interactive entry point.
 */
export function deleteThread(
  threadId: string,
  worktreePath?: string,
  projectId?: string,
  consent: RepositoryWorkConsent = {},
): void {
  if (findExperimentByThreadId(threadId)) return;
  // No worktree, or siblings still use it — drop the thread and keep the directory.
  if (!worktreePath || !ownsWorktreeAlone(threadId, worktreePath)) {
    deleteThreadOnly(threadId);
    return;
  }

  const project = useAppStore.getState().projects.find((p) => p.id === projectId);
  if (!project) {
    deleteThreadOnly(threadId);
    return;
  }
  // A bounded catalog can omit siblings. The host's pre-effect refusal lets
  // this thread deletion keep their worktree without deleting unseen threads.
  deleteWorktreeGroup(project.id, worktreePath, [threadId], {
    ...consent,
    onThreadsChanged: () => deleteThreadOnly(threadId),
  });
}

function deleteThreadsAndOwnedWorktreesLegacy(threads: readonly Thread[]): void {
  const allThreads = useAppStore.getState().threads;
  const ownedByKey = new Map(
    collectOwnedWorktrees(threads, allThreads).map((entry) => [
      `${entry.projectId}\0${entry.worktreePath}`,
      entry,
    ]),
  );
  const handledWorktrees = new Set<string>();

  for (const thread of threads) {
    if (!thread.worktreePath) {
      deleteThread(thread.id);
      continue;
    }

    const worktreeKey = `${thread.projectId}\0${thread.worktreePath}`;
    const owned = ownedByKey.get(worktreeKey);
    if (!owned) {
      deleteThread(thread.id);
      continue;
    }
    if (handledWorktrees.has(worktreeKey)) continue;
    handledWorktrees.add(worktreeKey);
    deleteOwnedWorktree(owned);
  }
}

function deleteOwnedWorktree(owned: OwnedWorktreeGroup, consent: RepositoryWorkConsent = {}): void {
  deleteWorktreeGroup(owned.projectId, owned.worktreePath, [...owned.threadIds], {
    ...consent,
    onThreadsChanged: () => {
      for (const siblingId of owned.threadIds) deleteThreadOnly(siblingId);
    },
  });
}

function dispatchLegacyThreadRemovalBatch(
  threads: readonly Thread[],
  action: "archive" | "delete",
  removeOwnedWorktrees: boolean,
): void {
  if (action === "archive") {
    for (const thread of threads) archiveThread(thread.id);
    return;
  }
  if (removeOwnedWorktrees) {
    deleteThreadsAndOwnedWorktreesLegacy(threads);
    return;
  }
  for (const thread of threads) deleteThread(thread.id);
}

function dispatchBulkHostThreadRemoval(
  host: EntityHost,
  threads: readonly Thread[],
  action: "archive" | "delete",
  removeOwnedWorktrees: boolean,
): void {
  const store = useAppStore.getState();
  const hostThreads: Thread[] = [];
  const hostThreadIds: string[] = [];
  const persistedProvisioningIds: string[] = [];

  for (const thread of threads) {
    const isProvisioning =
      action === "delete" && store.provisioningWorktreeThreadIds[thread.id] === true;
    if (isProvisioning) {
      const pendingLaunch = peekPendingThreadLaunch(thread.id);
      const persistedProvisioning =
        pendingLaunch?.metadataCreated === true ||
        pendingLaunch?.metadataCreationUncertain === true;
      if (!persistedProvisioning) {
        store.deleteThread(thread.id);
        continue;
      }
    }
    const hostId = host.hostThreadId(thread.id);
    if (!hostId) continue;
    if (isProvisioning) persistedProvisioningIds.push(thread.id);
    hostThreads.push(thread);
    hostThreadIds.push(hostId);
  }

  if (hostThreads.length === 0) return;
  if (hostThreads.length === 1 && !(action === "delete" && removeOwnedWorktrees)) {
    dispatchLegacyThreadRemovalBatch(hostThreads, action, removeOwnedWorktrees);
    return;
  }

  const provisioningRemovals = persistedProvisioningIds.map((threadId) => {
    const removal = Promise.withResolvers<boolean>();
    trackPendingThreadRemoval(threadId, removal.promise);
    return removal;
  });
  const viewThreadIds = hostThreads.map((thread) => thread.id);
  const releases = viewThreadIds.map((threadId) => host.pinThread(threadId));
  const requestedWorktrees =
    action === "delete" && removeOwnedWorktrees
      ? collectOwnedWorktrees(hostThreads, store.threads)
      : [];
  void presentThreadRemoval(viewThreadIds, () =>
    host.sendThreadCommand({
      kind: "remove-threads",
      threadId: hostThreadIds[0]!,
      threadIds: hostThreadIds,
      action,
      ...(action === "delete" && removeOwnedWorktrees ? { removeOwnedWorktrees: true } : {}),
    }),
  )
    .then(() => {
      if (action === "archive") {
        for (const threadId of viewThreadIds) closeOwnThreadWindow(threadId);
        return;
      }
      const ownedWorktrees = removeOwnedWorktrees
        ? collectOwnedWorktrees(hostThreads, useAppStore.getState().threads)
        : [];
      for (const thread of hostThreads) {
        useNativeVisualUiStore
          .getState()
          .forgetThread(readNativeVisualHostId(thread), thread.remoteId ?? thread.id);
        dropPendingThreadLaunch(thread.id);
        void readBridge()
          .closeSideChatPanel?.(thread.id)
          .catch((error: unknown) => toast.danger(friendlyError(error)));
        dismissThreadWindow(thread.id);
      }
      host.removeConfirmedThreads(viewThreadIds);
      for (const removal of provisioningRemovals) removal.resolve(true);
      cleanupRemovedWorktreeUi(ownedWorktrees);
    })
    .catch((error) => {
      for (const removal of provisioningRemovals) removal.resolve(false);
      if (isWorkAtRiskRefusal(error))
        void askAboutThreads(viewThreadIds, requestedWorktrees, error);
      else toast.danger(friendlyError(error));
    })
    .finally(() => {
      for (const release of releases) release();
    });
}

/**
 * The host refused the whole removal, so the question covers all of its threads.
 * Any that are gone after all are skipped when the user confirms.
 */
async function askAboutThreads(
  threadIds: readonly string[],
  worktrees: readonly OwnedWorktreeGroup[],
  error: unknown,
): Promise<void> {
  const found = await Promise.all(
    worktrees.map(async (owned) => ({
      owned,
      findings: await findWorkAtRisk(owned.projectId, owned.worktreePath),
    })),
  );
  if (!found.some(({ findings }) => findings.atRisk.length > 0)) {
    toast.danger(friendlyError(error));
    return;
  }
  askAfterRefusal(
    {
      kind: "threads",
      threadIds: [...threadIds],
      ...(found.every(({ findings }) => findings.keepsAll) ? { keepsAll: true as const } : {}),
      worktrees: found
        .filter(({ findings }) => needsAttention(findings))
        .map(({ owned, findings }) => ({
          projectId: owned.projectId,
          worktreePath: owned.worktreePath,
          ...findings,
        })),
    },
    error,
  );
}

function removeThreads(
  threads: readonly Thread[],
  action: "archive" | "delete",
  removeOwnedWorktrees: boolean,
): void {
  const seen = new Set<string>();
  const eligible: Thread[] = [];
  for (const thread of threads) {
    if (seen.has(thread.id) || findExperimentByThreadId(thread.id)) continue;
    seen.add(thread.id);
    eligible.push(thread);
  }
  if (eligible.length === 0) return;

  const localThreads: Thread[] = [];
  const byHost = new Map<string, { host: EntityHost; threads: Thread[] }>();
  for (const thread of eligible) {
    const host = intentHost(thread);
    if (!host) {
      localThreads.push(thread);
      continue;
    }
    const key = host.kind === "managed" ? "managed" : `paired:${host.connectionKey ?? ""}`;
    const existing = byHost.get(key);
    if (existing) existing.threads.push(thread);
    else byHost.set(key, { host, threads: [thread] });
  }

  if (localThreads.length > 0) {
    dispatchLegacyThreadRemovalBatch(localThreads, action, removeOwnedWorktrees);
  }

  for (const { host, threads: hostThreads } of byHost.values()) {
    const canUseBulkForSingle = action === "delete" && removeOwnedWorktrees;
    if (hostThreads.length === 0 || (hostThreads.length === 1 && !canUseBulkForSingle)) {
      dispatchLegacyThreadRemovalBatch(hostThreads, action, removeOwnedWorktrees);
      continue;
    }
    const dispatch = (supported: boolean) => {
      if (supported) dispatchBulkHostThreadRemoval(host, hostThreads, action, removeOwnedWorktrees);
      else dispatchLegacyThreadRemovalBatch(hostThreads, action, removeOwnedWorktrees);
    };
    const support = host.supportsBulkThreadRemoval();
    if (typeof support === "boolean") {
      dispatch(support);
      continue;
    }
    void support.then(dispatch, () => dispatch(false));
  }
}

export function archiveThreads(threads: readonly Thread[]): void {
  removeThreads(threads, "archive", false);
}

export function deleteThreads(threads: readonly Thread[]): void {
  removeThreads(threads, "delete", false);
}

/** Deletes threads and the worktrees only they use, after asking about work that would be lost. */
export function deleteThreadsAndOwnedWorktrees(threads: readonly Thread[]): void {
  removeUnlessAtRisk(
    collectOwnedWorktrees(threads, useAppStore.getState().threads),
    () => removeThreads(threads, "delete", true),
    (worktrees) =>
      useWorktreeDeleteStore.getState().setDialog({
        kind: "threads",
        threadIds: threads.map((thread) => thread.id),
        worktrees,
      }),
  );
}

/**
 * The same, once the user has seen what would be lost. Each listed worktree is
 * its own command, so one that the host refuses does not hold up the others.
 */
export function removeConfirmedThreadsAndWorktrees(
  threadIds: readonly string[],
  shown: readonly WorktreeAtRisk[],
): void {
  const confirmed = new Set(threadIds);
  const allThreads = useAppStore.getState().threads;
  const threads = allThreads.filter((thread) => confirmed.has(thread.id));
  const handled = new Set<string>();
  for (const owned of collectOwnedWorktrees(threads, allThreads)) {
    const listed = shown.find(
      (entry) => entry.projectId === owned.projectId && entry.worktreePath === owned.worktreePath,
    );
    if (!listed) continue;
    deleteOwnedWorktree(owned, consentTo(listed));
    for (const threadId of owned.threadIds) handled.add(threadId);
  }
  removeThreads(
    threads.filter((thread) => !handled.has(thread.id)),
    "delete",
    true,
  );
}

/**
 * Sidebar-initiated delete: asks first unless the user turned confirmation off
 * and no work in a worktree with several repositories would be lost (for any
 * other worktree the host refuses instead), then routes through `deleteThread`.
 * Every thread is confirmed the same way, whether or not it owns a worktree —
 * the popover only names the worktree when deleting this thread is what would
 * take the directory with it.
 */
export function requestDeleteThread(
  threadId: string,
  worktreePath: string | undefined,
  projectId: string | undefined,
  options?: {
    anchorPosition?: { x: number; y: number };
    returnFocusElement?: HTMLElement;
  },
): void {
  if (findExperimentByThreadId(threadId)) return;
  const ask = () => confirmThreadDelete(threadId, worktreePath, projectId, options);
  if (shouldConfirmThreadDelete()) {
    ask();
    return;
  }
  const owned =
    worktreePath !== undefined &&
    projectId !== undefined &&
    ownsWorktreeAlone(threadId, worktreePath)
      ? [{ projectId, worktreePath }]
      : [];
  removeUnlessAtRisk(owned, () => deleteThread(threadId, worktreePath, projectId), ask);
}

function confirmThreadDelete(
  threadId: string,
  worktreePath: string | undefined,
  projectId: string | undefined,
  options: Parameters<typeof requestDeleteThread>[3],
): void {
  const thread = useAppStore.getState().threads.find((candidate) => candidate.id === threadId);
  // Named in the confirmation only when this delete is what removes the directory.
  const worktreeToRemove =
    worktreePath !== undefined &&
    projectId !== undefined &&
    ownsWorktreeAlone(threadId, worktreePath)
      ? {
          worktreePath,
          worktreeBranch:
            resolveWorktreeBranch(projectId, worktreePath, thread?.worktreeBranch) ??
            worktreePath.split(/[/\\]/).pop() ??
            worktreePath,
        }
      : {};
  useWorktreeDeleteStore.getState().setDialog({
    kind: "single-thread",
    threadId,
    ...(projectId !== undefined ? { projectId } : {}),
    ...worktreeToRemove,
    anchorPosition: options?.anchorPosition ?? {
      x: window.innerWidth / 2,
      y: window.innerHeight / 2,
    },
    ...(options?.returnFocusElement ? { returnFocusElement: options.returnFocusElement } : {}),
  });
}

/**
 * Open the thread and ask its pane to raise the handoff dialog. The dialog
 * lives in the thread pane (it needs the pane's agent statuses and project
 * location), so the sidebar can only record the request and let the pane act
 * on it once mounted.
 */
export function continueInProvider(threadId: string): void {
  // The dialog lives in the main window pane, so the thread has to come back first.
  if (hasOwnWindow(threadId)) returnThreadToMainWindow(threadId);
  openThread(threadId);
  useContinueInProviderStore.getState().request(threadId);
}

export function reopenPaneThreadsIfInactive(): void {
  if (!threadRuntimeReopenEnabled) return;
  const store = useAppStore.getState();
  if (store.view.kind !== "thread") return;
  for (const paneId of store.view.panes) {
    if (isDraftPaneId(paneId) || suppressedAutomaticThreadReopens.has(paneId)) continue;
    const thread = store.threads.find((t) => t.id === paneId);
    if (!thread || thread.status !== "inactive") continue;
    reopenStoredThread(thread.id);
  }
}
