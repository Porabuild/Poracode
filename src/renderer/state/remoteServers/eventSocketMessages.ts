import { refreshWatchedFiles, useFileEditorStore } from "../fileEditorStore";
import { notifyScheduleChanges } from "./scheduleChanges";
import { readBridge } from "@/renderer/bridge";
import { hasAnyClientBridge } from "@/renderer/clientRuntime";
import { rememberHistoryContentOmissions } from "../historyDelivery";
import { handleAgentVisionServerMessage } from "@/renderer/browser/agentVisionStream";
import type { RemoteDesktopClient } from "@/shared/remote/client";
import { handleBrowserServerMessage } from "@/renderer/browser/browserMirror";
import { releaseRemoteTerminal, remoteTerminalOwner } from "@/renderer/remoteProcedureRouter";
import { HostEventDrain } from "@/renderer/hostTransport/hostEventDrain";
import { resetRemoteThreadProjection } from "@/renderer/state/remote/resetThreadProjection";
import { dispatchRemoteSupervisorEvent } from "@/renderer/state/remote";
import { discardQueuedRuntimeEvents } from "@/renderer/state/remote/sync";
import { refreshPrAfterForgeActivity } from "@/renderer/state/gitRefresh";
import { useAppStore } from "@/renderer/state/appStore";
import { pruneLiveObservedCrossagentItems } from "@/renderer/state/slices/staleSubAgents";
import {
  projectRemoteThreadEvent,
  remoteProjectId,
  remoteThreadId,
} from "@/renderer/state/remoteProjection";
import {
  emitRemoteTerminalExited,
  emitRemoteTerminalGenerationBoundary,
  emitRemoteTerminalReset,
  handleRemoteTerminalServerMessage,
} from "@/renderer/state/remoteTerminalFeed";
import { publishPairedProjectsChanged } from "@/renderer/state/projectRepositories/projectsChanged";
import { noteShellExited } from "@/renderer/utils/shellStartRegistry";
import { getDesktopBrowserMirrorSocket } from "./browserBridge";
import { noteConnectionHeard } from "./lastConnected";
import { markRemoteServerRowResyncPending } from "./connectionRefresh";
import {
  noteBoundedCatalogMembershipEvent,
  removeConfirmedCatalogThreads,
  resetBoundedCatalogForResync,
} from "./catalog/boundedCatalogController";
import { remoteThreadsChangedEventSchema } from "@/shared/remote";
import { forgetBoundedHistoryForServer } from "./catalog/boundedHistoryRegistry";
import type { EventSocketConnectionContext } from "./eventSocketContext";
import {
  bumpRemoteServerSnapshotSeq,
  clearRemoteThreadAppliedSeqs,
  currentRemoteServerThreadItemInterests,
  recordRemoteThreadAppliedSeq,
  remoteServerSnapshotEpoch,
  remoteServerSnapshotSeq,
  setRemoteServerSnapshotSeq,
  supervisorEventThreadIds,
  remoteServerHostSession,
} from "./eventSocketRegistry";
import { forgetHistoryBaselines } from "@/renderer/state/historyBaselines";
import {
  filterRemoteThreadEvents,
  shouldRefreshRemoteAgentStatusesAfterEvent,
  shouldRefreshRemoteServerAfterEvent,
  type ThreadIdMatcher,
} from "./eventRouting";
import { clearRemoteGitState, syncRemoteGitStatePatch } from "./gitState";
import { syncRemoteGitSummaries } from "./gitSummaries";
import { isRemoteProjectSynced } from "./projectSync";
import { cachedThreadIds, reuseRow } from "./rowReuse";
import { remoteConnectionKey } from "./types";

function isMainWindowSurface(): boolean {
  if (!hasAnyClientBridge()) return true;
  const kind = readBridge()?.windowKind;
  return kind === undefined || kind === "main";
}

export function bindEventSocketMessages(ctx: EventSocketConnectionContext): void {
  const { server, entry, socket, client, get, isCurrent, noteClientDetectedLoss } = ctx;
  const connectionKey = remoteConnectionKey(server);
  let socketSequenceFloor = ctx.resumeCursor;
  let readyReplayCeiling = -1;
  let pendingReadyReconcile = false;
  /** Epoch this socket's `ready` reported; undefined from hosts without one. */
  let socketEpoch: string | undefined;
  /** This socket's `ready` proved a restart under a bound cursor. */
  let socketEpochChanged = false;

  const shouldForwardRemoteUserNotification = (seq: number, event: unknown): boolean => {
    if (seq <= readyReplayCeiling) return false;
    if (!isMainWindowSurface()) return false;
    const threadId = (event as { threadId?: unknown }).threadId;
    const excluded = get().excludedProjectIds?.[connectionKey];
    if (typeof threadId === "string" && excluded && excluded.length > 0) {
      const knownThread = get().runtime[connectionKey]?.threads.find(
        (thread) => thread.id === threadId,
      );
      if (knownThread && !isRemoteProjectSynced(knownThread.projectId, excluded)) {
        return false;
      }
    }
    return true;
  };

  ctx.dispatchForwardEvent = (forward, sequence, omittedRuntimeThreadIds): boolean => {
    for (const threadId of supervisorEventThreadIds(forward)) {
      recordRemoteThreadAppliedSeq(connectionKey, threadId, sequence);
    }
    const projected = projectRemoteThreadEvent(connectionKey, forward);
    if (projected && typeof projected === "object" && omittedRuntimeThreadIds)
      rememberHistoryContentOmissions(
        projected,
        omittedRuntimeThreadIds.map((id) => remoteThreadId(connectionKey, id)),
      );
    dispatchRemoteSupervisorEvent(projected, {
      runtimeSequence: sequence,
      onGitSummaries: (summaries) => syncRemoteGitSummaries(connectionKey, summaries),
      onGitState: (patch) => syncRemoteGitStatePatch(connectionKey, patch),
      onForgeActivity: (event) =>
        refreshPrAfterForgeActivity({
          projectId: remoteProjectId(connectionKey, event.projectId),
          // The host's checkout path is the same value the projected thread and
          // the remote git-state projection store (`target.ref.worktreePath`).
          ...(event.worktreePath ? { worktreePath: event.worktreePath } : {}),
          ...(event.branch ? { branch: event.branch } : {}),
          action: event.action,
        }),
    });
    return syncRuntimeThreadAfterLiveEvent(forward);
  };

  const syncRuntimeThreadAfterLiveEvent = (forward: unknown): boolean => {
    if (!forward || typeof forward !== "object") return false;
    const type = (forward as { type?: unknown }).type;
    if (type !== "thread-state" && type !== "thread-exited") return false;
    const hostThreadId = (forward as { threadId?: unknown }).threadId;
    if (typeof hostThreadId !== "string") return false;
    const appState = useAppStore.getState();
    const viewId = remoteThreadId(connectionKey, hostThreadId);
    const viewThread = appState.threads.find((thread) => thread.id === viewId);
    if (!viewThread) return false;
    let applied = false;
    const hasPendingConfig = appState.pendingThreadConfigByThreadId[viewId] !== undefined;
    ctx.set((state) => {
      const current = state.runtime[connectionKey];
      if (!current) return state;
      const index = current.threads.findIndex((thread) => thread.id === hostThreadId);
      if (index === -1) return state;
      applied = true;
      const existing = current.threads[index]!;
      const nextThread = {
        ...existing,
        status: viewThread.status,
        attention: viewThread.attention,
        canResumeWithConfig: viewThread.canResumeWithConfig,
        ...(hasPendingConfig ? {} : { config: viewThread.config }),
        done: viewThread.done,
        updatedAt: viewThread.updatedAt,
        ...(viewThread.doneAt !== undefined ? { doneAt: viewThread.doneAt } : {}),
        ...(viewThread.threadStatusSource !== undefined
          ? { threadStatusSource: viewThread.threadStatusSource }
          : {}),
        ...(viewThread.sessionRef !== undefined ? { sessionRef: viewThread.sessionRef } : {}),
        ...(viewThread.slashCommands !== undefined
          ? { slashCommands: viewThread.slashCommands }
          : {}),
        ...(viewThread.sessionConfigOptions !== undefined
          ? { sessionConfigOptions: viewThread.sessionConfigOptions }
          : {}),
        ...(viewThread.activeTurnStartedAt !== undefined
          ? { activeTurnStartedAt: viewThread.activeTurnStartedAt }
          : {}),
        ...(viewThread.lastTurnStartedAt !== undefined
          ? { lastTurnStartedAt: viewThread.lastTurnStartedAt }
          : {}),
        ...(viewThread.lastTurnEndedAt !== undefined
          ? { lastTurnEndedAt: viewThread.lastTurnEndedAt }
          : {}),
        ...(viewThread.interruptedTurn !== undefined
          ? { interruptedTurn: viewThread.interruptedTurn }
          : {}),
        ...(viewThread.status === "error" && viewThread.errorMessage !== undefined
          ? { errorMessage: viewThread.errorMessage }
          : {}),
      };
      if (viewThread.doneAt === undefined) delete nextThread.doneAt;
      if (viewThread.threadStatusSource === undefined) delete nextThread.threadStatusSource;
      if (viewThread.sessionConfigOptions === undefined) delete nextThread.sessionConfigOptions;
      if (viewThread.activeTurnStartedAt === undefined) delete nextThread.activeTurnStartedAt;
      if (viewThread.interruptedTurn === undefined) delete nextThread.interruptedTurn;
      if (viewThread.status !== "error") delete nextThread.errorMessage;
      const updated = reuseRow(existing, nextThread);
      if (updated === existing) return state;
      const threads = current.threads.slice();
      threads[index] = updated;
      return {
        runtime: { ...state.runtime, [connectionKey]: { ...current, threads } },
      };
    });
    return applied;
  };

  /**
   * Re-baselines the stream at the server's head. The server's in-memory
   * event sequence restarts with the process: accept its cursor (bound to the
   * epoch this socket reported) before the authoritative snapshots advance it
   * again, or every reconnect will ask for an impossible pre-restart sequence
   * forever. `restart` also retires the old instance's live projections.
   */
  const applyResync = (seq: number, restart: boolean): void => {
    if (restart) {
      clearRemoteGitState(connectionKey);
      const prefix = remoteThreadId(connectionKey, "");
      pruneLiveObservedCrossagentItems((threadId) => threadId.startsWith(prefix));
      const threadIds = new Set(currentRemoteServerThreadItemInterests(connectionKey));
      const open = get().openThread;
      if (open?.desktopId === connectionKey) threadIds.add(open.threadId);
      for (const threadId of threadIds) {
        const viewThreadId = remoteThreadId(connectionKey, threadId);
        // The restarted host's sequences begin again: frames queued from the
        // previous instance must not replay on top of the new baseline.
        discardQueuedRuntimeEvents(viewThreadId);
        resetRemoteThreadProjection(viewThreadId);
      }
    }
    socketEpochChanged = false;
    socketSequenceFloor = seq;
    setRemoteServerSnapshotSeq(connectionKey, seq, socketEpoch);
    // Pre-restart per-thread marks would refuse every fresh
    // (lower-seq) snapshot forever; re-baseline them too.
    clearRemoteThreadAppliedSeqs(connectionKey);
    // Old-epoch authoritative baselines are meaningless after a restart.
    forgetHistoryBaselines(remoteServerHostSession(connectionKey));
    markRemoteServerRowResyncPending(connectionKey);
    // A new event epoch invalidates every in-memory walk cursor.
    resetBoundedCatalogForResync(connectionKey);
    // ...and every bounded history proof from the old epoch.
    forgetBoundedHistoryForServer(connectionKey);
    get().scheduleServerRefresh(connectionKey, { includeAgentStatuses: true });
    void ctx.recoverInterestedThreads();
  };

  /**
   * `ready` names the epoch of every later frame on this socket (absent from
   * hosts that predate `eventEpoch=v1`). A positive cursor from another or no
   * epoch is refused by the server with `resync-required`, which binds the new
   * epoch: binding here instead would let a lost resync frame leave an old
   * cursor looking current on the next reconnect.
   */
  const noteReady = (seq: number, epoch: string | undefined): void => {
    socketEpoch = epoch;
    const bound = remoteServerSnapshotEpoch(connectionKey);
    if (epoch === bound) return;
    if (bound !== undefined && epoch === undefined) {
      // An epoch-reporting host was replaced by an older build, which cannot
      // verify the cursor: re-baseline once from its head (the binding is
      // cleared, so this never repeats against that host).
      applyResync(seq, true);
      return;
    }
    socketEpochChanged = bound !== undefined;
    if (ctx.resumeCursor > 0) return;
    // A zero cursor verifies nothing: replay starts at this epoch's first
    // event, so bind now. A changed epoch still retires old projections.
    if (socketEpochChanged) applyResync(seq, true);
    else setRemoteServerSnapshotSeq(connectionKey, 0, epoch);
  };

  function reconcileOpenViews() {
    notifyScheduleChanges(connectionKey);
    // An offline edit may leave the same Git status, including for ignored files.
    const root = useFileEditorStore.getState().rootContext;
    if (root?.remoteServerId === connectionKey)
      refreshWatchedFiles(root.projectId, root.worktreePath);
  }

  const dispatchParsed = (message: ReturnType<RemoteDesktopClient["parseSocketMessage"]>) => {
    try {
      if (message.type === "cross-host-read-request" || message.type === "cross-host-read-cancel") {
        entry.crossHostReadRelay?.receive(message);
        return;
      }
      if (message.type === "pong") {
        entry.health?.acceptPong(message.id);
        return;
      }
      if (message.type === "ready") {
        ctx.onReady();
        readyReplayCeiling = message.seq;
        pendingReadyReconcile = true;
        noteReady(message.seq, message.epoch);
        reconcileOpenViews();
        return;
      }
      if (handleAgentVisionServerMessage(connectionKey, message)) return;
      if (handleRemoteTerminalServerMessage(connectionKey, message)) {
        return;
      }
      if (getDesktopBrowserMirrorSocket() === socket && handleBrowserServerMessage(message)) {
        return;
      }
      if (message.type === "event") {
        pendingReadyReconcile = false;
        if (message.omittedRuntimeThreadIds && message.event && typeof message.event === "object")
          rememberHistoryContentOmissions(
            message.event,
            message.omittedRuntimeThreadIds.map((id) => remoteThreadId(connectionKey, id)),
          );
        // Expected-seq gap detection (V5 2.1): the server delivers one
        // frame per seq to every connected client, so a jump over the
        // next expected seq means a frame was lost in transit or dropped
        // client-side. Never apply past a gap and never advance the
        // cursor into it — reconnect from the last applied seq instead.
        if (message.seq > remoteServerSnapshotSeq(connectionKey) + 1) {
          noteClientDetectedLoss();
          return;
        }
        // A valid in-sequence event also proves a live stream on older hosts.
        if (readyReplayCeiling < 0) ctx.onReady();
        notifyScheduleChanges(connectionKey, message.event);
        const open = get().openThread;
        const appState = useAppStore.getState();
        const runtimeThreadIds = cachedThreadIds(get().runtime[connectionKey]?.threads ?? []);
        const additionalRemoteThreadIds = new Set<string>();
        if (Object.keys(appState.provisioningWorktreeThreadIds).length > 0) {
          for (const thread of appState.threads) {
            if (
              appState.provisioningWorktreeThreadIds[thread.id] === true &&
              thread.remoteServerId === connectionKey &&
              thread.remoteId
            ) {
              additionalRemoteThreadIds.add(thread.remoteId);
            }
          }
        }
        if (open?.desktopId === connectionKey) {
          additionalRemoteThreadIds.add(open.threadId);
        }
        // Background visible panes keep independent live subscriptions
        // via additive interests. They must survive even when the
        // single global `openThread` slice holds a different thread
        // (multipane split): without this, a cold multipane restore
        // would drop every background pane's events until its row
        // arrived in the runtime list.
        for (const interest of currentRemoteServerThreadItemInterests(connectionKey)) {
          additionalRemoteThreadIds.add(interest);
        }
        const remoteThreadIds: ThreadIdMatcher = {
          has: (threadId) =>
            runtimeThreadIds.has(threadId) || additionalRemoteThreadIds.has(threadId),
        };
        const terminalEvent = message.event as {
          type?: unknown;
          threadId?: unknown;
          exitCode?: unknown;
          generation?: unknown;
          fromCursor?: unknown;
        };
        const terminalId =
          typeof terminalEvent.threadId === "string" ? terminalEvent.threadId : null;
        const isKnownRemoteTerminal =
          terminalId !== null &&
          (remoteThreadIds.has(terminalId) || remoteTerminalOwner(terminalId) === connectionKey);
        if (
          terminalId &&
          isKnownRemoteTerminal &&
          terminalEvent.type === "thread-stream-generation" &&
          typeof terminalEvent.generation === "string" &&
          typeof terminalEvent.fromCursor === "number"
        ) {
          emitRemoteTerminalGenerationBoundary(connectionKey, terminalId, {
            generation: terminalEvent.generation,
            fromCursor: terminalEvent.fromCursor,
          });
        } else if (
          terminalId &&
          isKnownRemoteTerminal &&
          (terminalEvent.type === "thread-reset" ||
            terminalEvent.type === "thread-scrollback-resync")
        ) {
          emitRemoteTerminalReset(connectionKey, terminalId);
        } else if (terminalId && isKnownRemoteTerminal && terminalEvent.type === "thread-exited") {
          emitRemoteTerminalExited(
            connectionKey,
            terminalId,
            typeof terminalEvent.exitCode === "number" ? terminalEvent.exitCode : null,
          );
          // Dev-shell ids can be filtered out of the dispatch below,
          // so clear the terminal panel's deferred start mark here,
          // while ownership still identifies the terminal. (The web
          // bridge's supervisor stream is a no-op, so this branch is
          // the PWA's only exit signal.)
          noteShellExited(terminalId);
          releaseRemoteTerminal(terminalId);
        }
        let forward = filterRemoteThreadEvents(message.event, remoteThreadIds);
        if (
          forward !== null &&
          typeof forward === "object" &&
          (forward as { type?: unknown }).type === "remote-user-notification" &&
          !shouldForwardRemoteUserNotification(message.seq, forward)
        ) {
          forward = null;
        }
        let applied = false;
        if (forward !== null) {
          applied = ctx.dispatchForwardEvent(forward, message.seq, message.omittedRuntimeThreadIds);
        } else if (
          message.event &&
          typeof message.event === "object" &&
          (message.event as { type?: unknown }).type === "thread-follow-up-queue"
        ) {
          // Queue state is thread-scoped, but the transcript filter
          // can omit an otherwise valid queue event during initial
          // open. Apply it so an in-flight history response cannot
          // replace the live queue with its older snapshot.
          dispatchRemoteSupervisorEvent(projectRemoteThreadEvent(connectionKey, message.event));
        }
        if (shouldRefreshRemoteServerAfterEvent(message.event)) {
          // A membership-changing event schedules a bounded catalog pass in
          // addition to the snapshot refresh; a project event also schedules
          // the thread pass because the host cascades project deletes.
          const eventType =
            message.event && typeof message.event === "object"
              ? (message.event as { type?: unknown }).type
              : undefined;
          if (typeof eventType === "string") {
            if (eventType === "remote-threads-changed") {
              const change = remoteThreadsChangedEventSchema.safeParse(message.event);
              if (change.data?.deleted)
                removeConfirmedCatalogThreads(connectionKey, change.data.threadIds);
            }
            noteBoundedCatalogMembershipEvent(connectionKey, eventType);
            if (eventType === "remote-projects-changed") {
              publishPairedProjectsChanged(connectionKey);
            }
            if (
              forward === null &&
              (eventType === "thread-state" || eventType === "thread-exited")
            ) {
              // An event for a thread not yet loaded locally (beyond page 1 or
              // newly created) needs an inventory pass, not just a page-1 refresh.
              noteBoundedCatalogMembershipEvent(connectionKey, "remote-threads-changed");
            }
          }
          // Known live rows have already been applied to both stores. Unknown
          // rows and catalog mutations still require authoritative reads.
          if (!applied) {
            get().scheduleServerRefresh(
              connectionKey,
              shouldRefreshRemoteAgentStatusesAfterEvent(message.event)
                ? { agentStatusesOnly: true }
                : { includeAgentStatuses: false },
            );
          }
        }
        // Applied-cursor rule (V5 2.1): the resume watermark advances only
        // after a frame is consumed — dispatched or filtered out — never on
        // receipt. A dropped frame therefore reconnects from the last applied
        // seq and the server replays exactly the missing range. A thread
        // recovering its history holds its frames in the reducer's queue,
        // behind the baseline, as every host's does.
        bumpRemoteServerSnapshotSeq(connectionKey, message.seq);
        socketSequenceFloor = Math.max(socketSequenceFloor, message.seq);
      }
      if (message.type === "resync-required") {
        // The initial replay refusal follows ready at the same sequence.
        if (!pendingReadyReconcile || message.seq !== readyReplayCeiling) reconcileOpenViews();
        pendingReadyReconcile = false;
        // HTTP snapshots may already describe a later point on a live
        // host. Only this socket's cursor/frame history, or the epoch its
        // `ready` reported, proves a restart.
        applyResync(message.seq, socketEpochChanged || message.seq < socketSequenceFloor);
        // A change notice may be among the missed events.
        publishPairedProjectsChanged(connectionKey);
      }
    } catch {
      // HTTP snapshots remain authoritative; ignore malformed frames.
    }
  };
  const drain = new HostEventDrain({
    decode: {
      decodeFrame: (raw) =>
        ctx
          .decodeFrame(raw)
          .then((result) =>
            result.ok
              ? (result.message as ReturnType<RemoteDesktopClient["parseSocketMessage"]>)
              : null,
          ),
      renew: ctx.renewDecoder,
      dispose: ctx.renewDecoder,
    },
    onFrame: (message) => {
      if (isCurrent() && entry.socket === socket) dispatchParsed(message);
    },
    onUnavailable: () => {
      if (isCurrent() && entry.socket === socket) noteClientDetectedLoss();
    },
  });
  entry.disposeFrames = () => drain.dispose();
  socket.onmessage = (event) => {
    if (!isCurrent() || entry.socket !== socket) return;
    entry.health?.noteActivity();
    noteConnectionHeard(connectionKey);
    const raw = String(event.data);
    if (ctx.decodeInline) {
      // Platform capability: there is no Worker global at all, so the frame is
      // consumed inline at receive time exactly as the pre-A3 client did. A
      // worker that exists is never bypassed this way.
      try {
        dispatchParsed(
          client.parseSocketMessage(raw) as ReturnType<RemoteDesktopClient["parseSocketMessage"]>,
        );
      } catch {
        // HTTP snapshots remain authoritative; ignore malformed frames.
      }
      return;
    }
    drain.push(raw);
  };
}
