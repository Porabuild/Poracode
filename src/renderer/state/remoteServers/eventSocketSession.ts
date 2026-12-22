import type { TerminalSize, Thread } from "@/shared/contracts";
import { friendlyError, msg as sharedMsg } from "@/shared/messages";
import {
  isRemoteTransportFailure,
  isUnauthorizedRemoteError,
  RemoteClientError,
} from "@/shared/remote/client";
import {
  isUnauthorizedRemoteSocketClose,
  REMOTE_ACCESS_SESSION_EXPIRED_REASON,
  REMOTE_SOCKET_POLICY,
  RemoteSocketHealthMonitor,
  RemoteSocketReconnectPolicy,
} from "@/shared/remote/socketPolicy";
import type { RemoteDesktopClient } from "@/shared/remote/client";
import { getRemoteSocketEngine } from "@/renderer/state/remote/engine";
import { setRemoteTerminalSocketSender } from "@/renderer/state/remoteTerminalFeed";
import { syncDesktopBrowserBridgeClient } from "./browserBridge";
import { bindRemoteEngineLaneOverflow } from "./eventSocketEngine";
import { type EventSocketConnectionContext } from "./eventSocketContext";
import { declareEventSocketCapabilities } from "./eventSocketUpgrade";
import { bindEventSocketMessages } from "./eventSocketMessages";
import {
  CrossHostThreadReadRelayClient,
  type RetainedCrossHostReadBinding,
} from "./crossHostThreadReadRelay";
import { CROSS_HOST_READ_RELAY_WS_PARAM } from "@/shared/contracts/appCrossHostThreadRead";
import { setAgentVisionSocketSender } from "@/renderer/browser/agentVisionStream";
import {
  clearRemoteServerEventSocketConnectTimeout,
  clearRemoteServerEventSocketHealth,
  currentRemoteServerGeneration,
  deleteRemoteServerEventSocketEntry,
  forgetRemoteServerCursorSyncV2,
  getRemoteServerEventSocketEntry,
  rememberRemoteServerGitStateInterests,
  rememberRemoteServerThreadItemInterests,
  remoteServerSnapshotEpoch,
  remoteServerSnapshotSeq,
  remoteServerHostSession,
  sameRemoteServerThreadItemInterests,
  setRemoteServerEventSocketEntry,
  setRemoteServerGitStateInterests,
  setRemoteServerThreadItemInterests,
  type RemoteServerEventSocketEntry,
} from "./eventSocketRegistry";
import { bindEventSocketResync } from "./eventSocketResync";
import { notePairedItemInterestCoverage, pairedItemInterests } from "./pairedItemInterests";
import { pairedGitStateInterests } from "./pairedGitStateInterests";
import { useAppStore } from "@/renderer/state/appStore";
import { hasHydratedThreadRuntimeItems } from "@/renderer/state/chatRuntimePersister";
import { remoteThreadId } from "@/renderer/state/remoteProjection";
import {
  declaresBoundedCatalogChangesForConnection,
  noteBoundedCatalogChangesCapability,
} from "@/renderer/state/remote/boundedCatalogChangesCapability";
import { remoteConnectionKey } from "./types";
import { holdsRemoteServerRefreshGrant } from "./failureMessage";
import {
  prepareTerminalConnection,
  type TerminalConnectionCapabilities,
} from "./terminalCapabilities";
import type {
  OpenRemoteThread,
  RemoteServerRecord,
  RemoteServersState,
  RemoteSocketLike,
} from "./types";

export interface StartRemoteServerEventStreamDeps {
  readonly server: RemoteServerRecord;
  readonly initialCapabilities?: TerminalConnectionCapabilities;
  readonly options?: {
    readonly resyncInterestedThreads?: boolean;
    readonly deferInitialConnect?: boolean;
    /**
     * Rebuilds the server's transport (for example an SSH tunnel on a new
     * local loopback port) after a transport failure on a reconnect attempt.
     * A successful rebuild starts a fresh event stream session, so this
     * session is no longer current and its dead-endpoint ladder exits.
     */
    readonly recoverTransport?: () => Promise<void>;
  };
  readonly set: (
    partial:
      | RemoteServersState
      | Partial<RemoteServersState>
      | ((state: RemoteServersState) => RemoteServersState | Partial<RemoteServersState>),
  ) => void;
  readonly get: () => RemoteServersState;
  readonly setRemoteServerFailure: (
    desktopId: string,
    status: "offline" | "error",
    message: string,
  ) => void;
  readonly closeRemoteServerEventSocket: (
    desktopId: string,
    options?: { readonly preserveReplayState?: boolean },
  ) => void;
  readonly activateRemoteTerminalFeed: (desktopId: string, socket: RemoteSocketLike) => void;
  readonly rememberTerminalConnection: (
    socket: RemoteSocketLike,
    capabilities: TerminalConnectionCapabilities,
  ) => void;
  readonly clientForServer: (server: RemoteServerRecord) => RemoteDesktopClient;
  readonly buildOpenThread: (
    desktopId: string,
    snapshot: {
      readonly thread: Thread;
      readonly terminalScrollback?: string | undefined;
      readonly terminalSize?: TerminalSize | undefined;
    },
  ) => OpenRemoteThread;
}

/** Consecutive attempts before ambiguous authorization refusals slow retries. */
const UNAUTHORIZED_SLOWDOWN_ATTEMPTS = 3;

interface RetainedRelayPairing {
  readonly generation: number;
  readonly endpoint: string;
  readonly bindings: Map<string, RetainedCrossHostReadBinding>;
  cleanupTimer?: ReturnType<typeof setTimeout>;
}

// Host sessions survive forced socket-entry replacement; their pairing
// generation changes on removal or re-pair and fences these memory-only routes.
const retainedRelayPairings = new WeakMap<object, RetainedRelayPairing>();

/**
 * Minimum spacing between evidence-driven early retries: the policy floor,
 * doubling with each consecutive attempt that failed to become live and capped
 * at the ladder's own maximum, so a host whose live channel stays blocked
 * while HTTP works costs no more than the normal ladder.
 */
export function evidenceRetryFloorMs(failedAttempts: number): number {
  return Math.min(
    REMOTE_SOCKET_POLICY.reconnectMaxMs,
    REMOTE_SOCKET_POLICY.evidenceRetryMinIntervalMs * 2 ** Math.max(0, failedAttempts - 1),
  );
}

export async function startRemoteServerEventStream(
  deps: StartRemoteServerEventStreamDeps,
): Promise<void> {
  const {
    server,
    initialCapabilities,
    options = {},
    set,
    get,
    setRemoteServerFailure,
    closeRemoteServerEventSocket,
    activateRemoteTerminalFeed,
    rememberTerminalConnection,
    clientForServer,
    buildOpenThread,
  } = deps;

  const connectionKey = remoteConnectionKey(server);
  const serverKey = server.endpoint;
  const pairingOwner = remoteServerHostSession(connectionKey);
  const pairingGeneration = currentRemoteServerGeneration(connectionKey);
  let pairing = retainedRelayPairings.get(pairingOwner);
  if (!pairing || pairing.generation !== pairingGeneration || pairing.endpoint !== serverKey) {
    if (pairing?.cleanupTimer !== undefined) clearTimeout(pairing.cleanupTimer);
    pairing?.bindings.clear();
    pairing = { generation: pairingGeneration, endpoint: serverKey, bindings: new Map() };
    retainedRelayPairings.set(pairingOwner, pairing);
  }
  const relayPairing = pairing;
  if (relayPairing.cleanupTimer !== undefined) clearTimeout(relayPairing.cleanupTimer);
  delete relayPairing.cleanupTimer;
  // This session's consumer-scoped decode engine (V5 2.2) and its per-host lane
  // (A3): independent of the desktop renderer-stream and persist engines, and
  // isolated from every other paired host's flood, so their resets/overflows
  // cannot reject this session's in-flight decodes.
  const engine = getRemoteSocketEngine();
  const existing = getRemoteServerEventSocketEntry(connectionKey);
  const existingHasOpenSocket =
    existing?.socket !== null &&
    existing?.socket !== undefined &&
    (existing.socket.readyState === undefined || existing.socket.readyState === 1);
  const existingHasActiveConnection =
    existing !== undefined &&
    (existing.connecting || existingHasOpenSocket || existing.socket?.readyState === 0);
  if (
    existing?.serverKey === serverKey &&
    existingHasActiveConnection &&
    !options.resyncInterestedThreads
  ) {
    if (existingHasOpenSocket && get().runtime[connectionKey]?.status === "connecting") {
      set((state) => {
        const current = state.runtime[connectionKey];
        if (!current || current.status !== "connecting") return {};
        return {
          runtime: {
            ...state.runtime,
            [connectionKey]: {
              status: "online",
              projects: current.projects,
              threads: current.threads,
              ...(current.agentStatuses ? { agentStatuses: current.agentStatuses } : {}),
            },
          },
        };
      });
      syncDesktopBrowserBridgeClient(get());
    }
    return;
  }
  // Creating the lane supersedes a previous session's lane for this desktop:
  // its pending callbacks reject typed and its late results are fenced.
  const decodeLane = engine.createLane({ key: `event-socket:${connectionKey}` });

  closeRemoteServerEventSocket(connectionKey, { preserveReplayState: true });
  if (relayPairing.cleanupTimer !== undefined) clearTimeout(relayPairing.cleanupTimer);
  delete relayPairing.cleanupTimer;
  const entry: RemoteServerEventSocketEntry = {
    serverKey,
    socket: null,
    reconnectTimer: null,
    reconnectPolicy: new RemoteSocketReconnectPolicy(),
    connecting: false,
    connectTimeout: null,
    healthPingInterval: null,
    health: null,
    dispose: () => {
      entry.crossHostReadRelay?.dispose();
      delete entry.crossHostReadRelay;
      decodeLane.dispose();
      if (relayPairing.bindings.size === 0) return;
      const cleanup = () => {
        if (retainedRelayPairings.get(pairingOwner) !== relayPairing) return;
        if (
          currentRemoteServerGeneration(connectionKey) !== pairingGeneration ||
          !get().servers.some(
            (candidate) =>
              remoteConnectionKey(candidate) === connectionKey && candidate.endpoint === serverKey,
          )
        ) {
          relayPairing.bindings.clear();
          retainedRelayPairings.delete(pairingOwner);
          return;
        }
        relayPairing.cleanupTimer = setTimeout(cleanup, 60_000);
      };
      relayPairing.cleanupTimer = setTimeout(cleanup, 0);
    },
  };
  setRemoteServerEventSocketEntry(connectionKey, entry);
  /** Set when a frame was provably dropped client-side (engine overflow/reset
   * rejection, expected-seq gap). The next connection re-baselines interested
   * threads from authoritative snapshots after resuming from the last APPLIED
   * seq — the resume cursor never advances past a lost frame. */
  let resyncRequired = false;
  /** Track successful HTTP upgrades separately from protocol readiness. */
  const activatedSockets = new WeakSet<RemoteSocketLike>();
  /** Consecutive attempts that never became a live socket; spaces out
   * evidence-driven early retries the same way the ladder spaces its own. */
  let failedAttempts = 0;
  /** Consecutive ticket mints refused with the grant still held. */
  let unauthorizedAttempts = 0;

  const isCurrent = () =>
    getRemoteServerEventSocketEntry(connectionKey) === entry &&
    currentRemoteServerGeneration(connectionKey) === pairingGeneration &&
    get().servers.some(
      (candidate) =>
        remoteConnectionKey(candidate) === connectionKey && candidate.endpoint === serverKey,
    );

  const setSocketStatus = (status: "connecting" | "online") => {
    set((state) => {
      const current = state.runtime[connectionKey];
      if (!current || (current.status === status && current.message === undefined)) return {};
      return {
        runtime: {
          ...state.runtime,
          [connectionKey]: {
            status,
            projects: current.projects,
            threads: current.threads,
            ...(current.agentStatuses ? { agentStatuses: current.agentStatuses } : {}),
          },
        },
      };
    });
    syncDesktopBrowserBridgeClient(get());
  };

  const scheduleReconnect = (minimumDelayMs = 0) => {
    if (!isCurrent()) return;
    if (get().runtime[connectionKey]?.status === "online") {
      setSocketStatus("connecting");
    }
    if (entry.reconnectTimer) clearTimeout(entry.reconnectTimer);
    const delay = Math.max(entry.reconnectPolicy.nextDelay(), minimumDelayMs);
    entry.reconnectTimer = setTimeout(() => {
      entry.reconnectTimer = null;
      void connect();
    }, delay);
  };

  const disconnectSocket = (socket: RemoteSocketLike) => {
    if (!isCurrent() || entry.socket !== socket) return;
    entry.crossHostReadRelay?.dispose();
    delete entry.crossHostReadRelay;
    entry.socket = null;
    entry.disposeFrames?.();
    delete entry.disposeFrames;
    clearRemoteServerEventSocketConnectTimeout(entry);
    clearRemoteServerEventSocketHealth(entry);
    forgetRemoteServerCursorSyncV2(connectionKey);
    notePairedItemInterestCoverage(connectionKey, false);
    setRemoteTerminalSocketSender(connectionKey, null);
    setAgentVisionSocketSender(connectionKey, null);
    syncDesktopBrowserBridgeClient(get());
    if (!activatedSockets.has(socket)) {
      // The attempt never opened (connect timeout, refused upgrade, network
      // loss before the handshake). The live channel is down even if HTTP
      // still answers: report the host unreachable instead of leaving it
      // "connecting" while the ladder keeps retrying.
      failedAttempts += 1;
      setRemoteServerFailure(connectionKey, "offline", sharedMsg("remote.server.unreachable"));
    }
    scheduleReconnect();
  };

  const forceReconnect = (socket: RemoteSocketLike) => {
    disconnectSocket(socket);
    try {
      socket.close();
    } catch {
      // already closed
    }
  };

  /**
   * Client-detected frame loss (engine overflow/reset rejection, expected-seq
   * gap). The dropped frame(s) cannot be recovered in place, so the session
   * marks itself resync-required and reconnects: the resume cursor sent on
   * the next connect is the last APPLIED seq (the watermark only advances
   * after a frame is applied), so the server replays exactly the lost range,
   * and the next connection re-baselines interested threads from
   * authoritative snapshots in case replay retention already expired.
   */
  const noteClientDetectedLoss = (): void => {
    resyncRequired = true;
    if (!isCurrent()) return;
    const current = entry.socket;
    if (current) forceReconnect(current);
  };

  bindRemoteEngineLaneOverflow(decodeLane, () => {
    if (!isCurrent()) return;
    noteClientDetectedLoss();
  });

  entry.health = new RemoteSocketHealthMonitor({
    isCurrent: (socket) => isCurrent() && entry.socket === socket,
    isOpen: (socket) =>
      typeof socket.send === "function" &&
      (socket.readyState === undefined || socket.readyState === 1),
    send: (socket, payload) => socket.send?.(payload),
    onDead: forceReconnect,
  });

  const startHealthProbe = (socket: RemoteSocketLike) => {
    clearRemoteServerEventSocketHealth(entry);
    const sendHealthPing = () => {
      entry.health?.probe(socket);
    };
    entry.healthPingInterval = setInterval(
      sendHealthPing,
      REMOTE_SOCKET_POLICY.healthPingIntervalMs,
    );
  };

  // Consume a freshly fetched descriptor only for the first socket;
  // later automatic reconnects revalidate capabilities from the host.
  let connectionCapabilitiesSeed = initialCapabilities;
  /**
   * The initial inline attempt runs inside the caller's own connect pass, so
   * recovering the transport from there would re-enter that in-flight pass
   * and deadlock waiting on itself. Only ladder retries recover the transport.
   */
  const connect = async (isInitial = false) => {
    if (!isCurrent() || entry.connecting || entry.socket) return;
    entry.connecting = true;
    try {
      const client = clientForServer(server);
      const seed = connectionCapabilitiesSeed;
      connectionCapabilitiesSeed = undefined;
      const { ticket, capabilities } = await prepareTerminalConnection(client, seed);
      if (!isCurrent()) return;
      // The fresh descriptor verdict for THIS connection: recorded before the
      // upgrade so the declaration gate reads the same fact every consumer
      // sees. An old host clears any earlier support.
      noteBoundedCatalogChangesCapability(
        connectionKey,
        capabilities.boundedCatalogChanges === true,
      );
      const lastSeenSeq = remoteServerSnapshotSeq(connectionKey);
      const lastSeenEpoch = remoteServerSnapshotEpoch(connectionKey);
      const threadItemInterests = pairedItemInterests(connectionKey);
      const socketUrl = new URL(
        declareEventSocketCapabilities(
          client.websocketUrl(ticket, lastSeenSeq, { threadItemInterests }),
          {
            boundedCatalogChanges: declaresBoundedCatalogChangesForConnection(connectionKey),
            resume: { lastSeenEpoch },
          },
        ),
      );
      const relayNonce =
        capabilities.crossHostReadRelay && server.scopes.includes("session:operate")
          ? crypto.randomUUID()
          : undefined;
      if (relayNonce)
        socketUrl.searchParams.set(CROSS_HOST_READ_RELAY_WS_PARAM, `v1.${relayNonce}`);
      const socket = await get().socketFactory(socketUrl.toString());
      if (!isCurrent()) {
        try {
          socket.close();
        } catch {
          // already closed
        }
        return;
      }
      rememberTerminalConnection(socket, capabilities);
      entry.socket = socket;
      if (relayNonce) {
        entry.crossHostReadRelay = new CrossHostThreadReadRelayClient(
          client,
          socket,
          relayNonce,
          () => isCurrent() && entry.socket === socket,
          relayPairing.bindings,
        );
      }
      // A3 generation fence: a new connection supersedes the old lane
      // generation; pending decodes from the previous socket reject typed and
      // can never be applied to this one.
      decodeLane.renew();
      entry.connectTimeout = setTimeout(() => {
        forceReconnect(socket);
      }, REMOTE_SOCKET_POLICY.connectTimeoutMs);
      let protocolReady = false;
      const ctx: EventSocketConnectionContext = {
        server,
        entry,
        socket,
        resumeCursor: lastSeenSeq,
        client,
        get,
        set,
        buildOpenThread,
        setRemoteServerFailure,
        isCurrent,
        forceReconnect,
        noteClientDetectedLoss,
        onReady: () => {
          if (!isCurrent() || entry.socket !== socket || protocolReady) return;
          protocolReady = true;
          failedAttempts = 0;
          unauthorizedAttempts = 0;
          entry.reconnectPolicy.reset();
        },
        decodeFrame: (raw) => decodeLane.decodeRemote(raw),
        renewDecoder: () => decodeLane.renew(),
        decodeInline: !engine.isWorkerSupported(),
        dispatchForwardEvent: () => false,
        recoverInterestedThreads: async () => false,
      };
      bindEventSocketResync(ctx);
      bindEventSocketMessages(ctx);
      const activateSocket = () => {
        if (!isCurrent() || entry.socket !== socket) return;
        entry.crossHostReadRelay?.restore();
        activatedSockets.add(socket);
        clearRemoteServerEventSocketConnectTimeout(entry);
        const prevRuntime = get().runtime[connectionKey];
        activateRemoteTerminalFeed(connectionKey, socket);
        setAgentVisionSocketSender(connectionKey, (message) => {
          if (!isCurrent() || entry.socket !== socket || socket.readyState !== 1) return false;
          socket.send?.(JSON.stringify(message));
          return true;
        });
        syncDesktopBrowserBridgeClient(get());
        const currentThreadItemInterests = pairedItemInterests(connectionKey);
        if (sameRemoteServerThreadItemInterests(currentThreadItemInterests, threadItemInterests)) {
          rememberRemoteServerThreadItemInterests(connectionKey, currentThreadItemInterests);
        } else {
          setRemoteServerThreadItemInterests(connectionKey, currentThreadItemInterests, true);
        }
        const currentGitStateInterests = pairedGitStateInterests(connectionKey);
        if (currentGitStateInterests.length > 0) {
          setRemoteServerGitStateInterests(connectionKey, currentGitStateInterests, true);
        } else {
          rememberRemoteServerGitStateInterests(connectionKey, currentGitStateInterests);
        }
        notePairedItemInterestCoverage(connectionKey, true);
        startHealthProbe(socket);
        setSocketStatus("online");
        if (prevRuntime?.status === "offline" || prevRuntime?.status === "error") {
          get().scheduleServerRefresh?.(connectionKey, { includeAgentStatuses: true });
        } else if (prevRuntime?.agentStatuses?.detecting === true) {
          get().scheduleServerRefresh?.(connectionKey, { agentStatusesOnly: true });
        }
      };
      socket.onopen = activateSocket;
      if (socket.readyState === undefined || socket.readyState === 1) {
        activateSocket();
      }
      socket.onclose = (event) => {
        if (
          isUnauthorizedRemoteSocketClose(event?.code ?? 0, event?.reason ?? "") &&
          isCurrent() &&
          entry.socket === socket
        ) {
          entry.crossHostReadRelay?.dispose();
          delete entry.crossHostReadRelay;
          entry.socket = null;
          entry.disposeFrames?.();
          delete entry.disposeFrames;
          clearRemoteServerEventSocketConnectTimeout(entry);
          clearRemoteServerEventSocketHealth(entry);
          forgetRemoteServerCursorSyncV2(connectionKey);
          notePairedItemInterestCoverage(connectionKey, false);
          setRemoteTerminalSocketSender(connectionKey, null);
          setAgentVisionSocketSender(connectionKey, null);
          // The deadline close is routine (the 24-hour bearer reached its
          // end) and the reconnect's ticket mint refreshes the same session;
          // the terminal "pairing expired" state belongs to a refused refresh
          // grant, which the next connect actually proves.
          setSocketStatus("connecting");
          // The routine deadline close reconnects at once, like any transport
          // loss (the desktop host's leg does the same): the ticket mint renews
          // the session, and a refused grant retires it there. Any other
          // unauthorized close waits, so a dead credential is not hammered.
          scheduleReconnect(
            event?.reason === REMOTE_ACCESS_SESSION_EXPIRED_REASON
              ? REMOTE_SOCKET_POLICY.reconnectBaseMs
              : REMOTE_SOCKET_POLICY.unauthorizedReconnectMs,
          );
          return;
        }
        disconnectSocket(socket);
      };
      if (options.resyncInterestedThreads || resyncRequired) {
        // A client-detected loss (engine overflow/reset, expected-seq gap)
        // re-baselines interested threads from authoritative snapshots on the
        // fresh connection, in case replay retention already expired.
        resyncRequired = false;
        await ctx.recoverInterestedThreads();
      } else {
        // A pane that mounted while this host was unreachable reads its
        // history once the connection is live, as the managed host rebuilds
        // its retained threads when its leg activates. Threads whose history
        // already loaded keep streaming. One thread's failed read stays that
        // thread's failure.
        const unloaded = new Set(
          pairedItemInterests(connectionKey).filter((threadId) => {
            const viewThreadId = remoteThreadId(connectionKey, threadId);
            return (
              !hasHydratedThreadRuntimeItems(viewThreadId) ||
              useAppStore.getState().runtimeHydrationStatus[viewThreadId] === "failed"
            );
          }),
        );
        if (unloaded.size > 0) void ctx.recoverInterestedThreads(unloaded);
      }
    } catch (error) {
      if (!isCurrent()) return;
      // Terminal retire: stop the automatic ladder (the finally must not
      // re-arm it) and leave a stable state a later explicit reconnect or
      // re-pair can build on.
      const retireSession = (message: string) => {
        setRemoteServerFailure(connectionKey, "error", message);
        deleteRemoteServerEventSocketEntry(connectionKey);
        entry.disposeFrames?.();
        entry.dispose?.();
        setAgentVisionSocketSender(connectionKey, null);
        forgetRemoteServerCursorSyncV2(connectionKey);
        notePairedItemInterestCoverage(connectionKey, false);
        setRemoteTerminalSocketSender(connectionKey, null);
      };
      if (error instanceof RemoteClientError && error.code === "protocol_version_mismatch") {
        retireSession(friendlyError(error));
        return;
      }
      if (isUnauthorizedRemoteError(error)) {
        // A refused or absent grant needs re-pairing. Each environment child
        // holds its own grant separately from its parent connection.
        if (!holdsRemoteServerRefreshGrant(server)) {
          retireSession(sharedMsg("remote.session.expired"));
          return;
        }
        // There is no live stream yet. A held grant can still recover, so
        // keep trying and slow repeated refusals to protect the host's shared
        // token-exchange budget.
        unauthorizedAttempts += 1;
        setRemoteServerFailure(connectionKey, "offline", sharedMsg("remote.server.unreachable"));
        scheduleReconnect(
          unauthorizedAttempts >= UNAUTHORIZED_SLOWDOWN_ATTEMPTS
            ? REMOTE_SOCKET_POLICY.unauthorizedReconnectMs
            : 0,
        );
        return;
      }
      failedAttempts += 1;
      unauthorizedAttempts = 0;
      const transportFailure = isRemoteTransportFailure(error);
      setRemoteServerFailure(
        connectionKey,
        transportFailure ? "offline" : "error",
        transportFailure ? sharedMsg("remote.server.unreachable") : friendlyError(error),
      );
      if (!isInitial && transportFailure && options.recoverTransport) {
        // The server's transport itself may be gone (an SSH tunnel whose local
        // loopback port no longer answers). Rebuild it instead of retrying a
        // dead endpoint forever. A successful rebuild starts a fresh session
        // and this ladder exits through isCurrent(); a failed one keeps this
        // session current, so the normal backoff ladder schedules the retry.
        try {
          await options.recoverTransport();
        } catch {
          // The tunnel could not be rebuilt; the ladder below retries.
        }
        if (!isCurrent()) return;
      }
      scheduleReconnect();
    } finally {
      entry.connecting = false;
      if (isCurrent() && !entry.socket && !entry.reconnectTimer) scheduleReconnect();
    }
  };

  // Fresh evidence the host is reachable (an HTTP success, a foreground
  // resume) runs the next attempt now instead of waiting out the backoff. The
  // backoff itself keeps growing, and the floor keeps a host whose live
  // channel keeps failing from being hammered.
  let lastNudgeAt = Number.NEGATIVE_INFINITY;
  entry.nudge = () => {
    if (!isCurrent() || entry.connecting || entry.socket) return;
    // A run of held-grant 401s owns its slower authorization interval: an HTTP
    // success must not spend more of the host's token-exchange budget.
    if (unauthorizedAttempts >= UNAUTHORIZED_SLOWDOWN_ATTEMPTS) return;
    const now = Date.now();
    if (now - lastNudgeAt < evidenceRetryFloorMs(failedAttempts)) return;
    lastNudgeAt = now;
    if (entry.reconnectTimer) {
      clearTimeout(entry.reconnectTimer);
      entry.reconnectTimer = null;
    }
    void connect();
  };

  if (options.deferInitialConnect) {
    scheduleReconnect(REMOTE_SOCKET_POLICY.reconnectBaseMs);
    return;
  }
  await connect(true);
}
