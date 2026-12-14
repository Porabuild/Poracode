import { beginHostThreadActivityTouch } from "./server/touchThreadActivity";
import {
  assertRemoteThreadCommandExperimentSafe,
  assertRemoteThreadStartExperimentSafe,
} from "./experimentOwnership";
import { applyRemoteThreadCommand, ensureRemoteThreadRunning } from "./server/threadCommands";
import { moveHostThreadToWorktree } from "./server/threadWorktreeMove";
import { handoffHostThread } from "./server/threadHandoff";
import type { ThreadHandoffInput } from "@/shared/contracts/threadHandoff";
import type { AppCatalogEditCommand } from "@/shared/contracts/appCatalogOrder";
import { applyAppCatalogEdit } from "./server/appCatalogOrder";
import type { AppExperimentEdit } from "@/shared/contracts/appExperiment";
import { editAppExperiment, readRemoteExperimentState } from "./server/experimentCommands";
import type { MoveThreadToWorktreeInput } from "@/shared/contracts/threadWorktreeMove";
import type { IncomingMessage } from "node:http";
import { performance } from "node:perf_hooks";
import { WebSocket } from "ws";
import { NativeWebSocketServer, type RemoteSocketAcceptor } from "./nativeWebSocketServer";
import { recordHandlerTiming } from "@/shared/diagnostics/handlerTimingObservations";
import type { IpcProcedurePayload, SupervisorProcedureName } from "@/shared/ipc";
import type { SupervisorCallOptions } from "@/host/supervisor/SupervisorClient";
import { AsyncWorkTracker } from "@/shared/asyncWorkTracker";
import {
  toWebSocketUrl,
  type RemoteAccessScopePreset,
  type RemoteAccessSessionSummary,
  type RemoteWebSocketServerMessage,
} from "@/shared/remote";
import { retargetPairingUrl } from "@/shared/remote/pairingUrl";
import type { GitStateInterest } from "@/shared/gitState";
import { TerminalBaselineStreamScheduler } from "./server/terminalBaselineStream";
import type {
  BackgroundTask,
  Project,
  RemoteThreadCommand,
  TerminalSize,
} from "@/shared/contracts";
import { type RemoteAuthAuthority, RemoteHttpError, type AuthenticatedRemoteSession } from "./auth";
import type { EnvironmentProxyGatewayLike } from "./environments/types";
import {
  FORWARD_ORIGIN_UNAVAILABLE,
  type ForwardOriginAvailability,
  type ForwardOriginIdentity,
} from "./portForward/forwardOriginIdentity";
import { ForwardOriginPolicy } from "./portForward/forwardOrigin";
import { fileMediaGrants } from "./server/fileMedia";
import { projectWatchOwnerForSession } from "./server/projectWatchProcedure";
import {
  handleRemoteAccessHttpRequest,
  handleRemoteAccessUpgrade,
} from "./server/forwardOriginDispatch";
import { RemoteServerSecurity } from "./server/security";
import type { RemoteAuditEvent } from "./server/auditLog";
import type {
  BufferedSupervisorEvent,
  RemoteBroadcastEvent,
  RemoteServerContext,
} from "./server/context";
import {
  DEFAULT_MAX_WEBSOCKET_PAYLOAD_BYTES,
  WebSocketHeartbeat,
  rejectUpgrade,
} from "./server/wsConnections";
import { TerminalCursorSyncRegistry } from "./server/terminalCursorSync";
import { TerminalLiveDeliveryTracker } from "./server/terminalLiveDelivery";
import { webSocketSessionIdentityOf } from "./server/wsSessionIdentity";
import { registerDesktopInternalStreamHost } from "./server/desktopInternalStream";
import { writeError } from "./server/httpResponses";
import {
  PrincipalAdmissionController,
  resolvePrincipalAdmissionLimits,
} from "./server/principalAdmission";
import { LegacyBulkReadAdmission } from "./server/legacyBulkReadAdmission";
import { SessionConfigInventory } from "./server/sessionConfigInventory";
import { importAppSession } from "./server/sessionImportCommand";
import type { AppSessionImportInput } from "@/shared/contracts/sessionImport";
import { ThreadLiveReadState, seedThreadLiveReadState } from "./server/threadLiveReadState";
import { ThreadHistoryReplay } from "./server/threadHistoryReplay";
import {
  type IngressRequestClassification,
  type IngressWorkClass,
  type RemoteAccessServerHost,
  type RemoteAccessServerInfo,
  type RemoteAccessServerOptions,
  requireBrowserGateway,
  requirePortForwardGateway,
  requirePortProxy,
  requirePrWatchesGateway,
  requirePushRegistrations,
  requireRemoteAccessInfo,
  requireSchedulesGateway,
  requireSettingsGateway,
} from "./remoteAccessServerTypes";
import {
  classifyIngressRequest,
  resolveIngressAdmissionLimits,
  runIngressWork,
  type IngressOperation,
} from "./remoteAccessServerIngress";
import {
  attachDesktopInternalClient,
  broadcastResyncRequired,
  detachDesktopInternalClient,
  notifyEventInterestsChanged,
  publishCatalogChanged,
  publishCatalogChangedRows,
  publishSupervisorEvent as publishSupervisorEventOnHost,
  publishThreadsChanged,
  scopeEventForClient,
  waitForSupervisorEvent,
} from "./remoteAccessServerEvents";
import {
  exchangePairingCredential,
  issueIndependentPairingUrl,
  issueIndependentPairingGrant,
  mintIndependentPairingGrant,
  issuePairingUrl,
  mintLoopbackRendererCredential,
  recordAudit,
} from "./remoteAccessServerPairing";
import {
  createRemoteAccessHttpServer,
  finishDispose,
  startListening,
} from "./remoteAccessServerListen";
import { dropWebSocketClient, send, sendControlFrame, sendRaw } from "./remoteAccessServerWs";
import { OUTBOUND_RECONCILE_SLACK_BYTES } from "./server/outboundBudget";

export type { RemoteAccessServerInfo, RemoteAccessServerOptions } from "./remoteAccessServerTypes";

/**
 * Event `type`s a remote client actually consumes, so only these are buffered
 * on the replayable stream and broadcast. Chatty supervisor events no remote
 * client reads (`lsp-message`, `git-changed`, `project-tree-changed`,
 * `provider-usage*`, `agent-detected`, `thread-osc-*`) waste client bandwidth
 * and churn the bounded replay buffer (causing spurious resync-required), so we
 * drop them here.
 *
 * Derived from the remote client consumers (kept in sync with them):
 * - `src/renderer/state/remote/sync.ts` `dispatchRemoteSupervisorEvent`: the
 *   `thread-runtime-event(s)[-multi]` pre-pass (live chat content), the
 *   `remote-git-summaries` out-of-band handler, and the switch cases
 *   (`thread-state`, `thread-pending-steer`, `thread-follow-up-queue`,
 *   `thread-reset`, `thread-exited`,
 *   `agent-status-updated`, `windows-agent-statuses`, `wsl-agent-statuses`).
 * - `src/renderer/state/remoteServersStore.ts` `shouldRefreshRemoteServerAfterEvent`
 *   (adds `remote-projects-changed` / `remote-threads-changed`).
 * - `src/renderer/state/remoteServers/eventRouting.ts` `filterRemoteThreadEvents`
 *   (adds `remote-forge-activity`, which `sync.ts` `dispatchRemoteSupervisorEvent`
 *   hands to its `onForgeActivity` hook).
 *
 * `thread-output` is intentionally absent: it short-circuits to
 * `broadcastTerminalOutput` before reaching this allowlist.
 */
const REMOTELY_CONSUMED_EVENT_TYPES: ReadonlySet<RemoteBroadcastEvent["type"]> = new Set([
  // Live chat runtime content.
  "thread-runtime-event",
  "thread-runtime-events",
  "thread-runtime-events-multi",
  // Thread lifecycle.
  "thread-state",
  "thread-pending-steer",
  "thread-follow-up-queue",
  "thread-reset",
  "thread-scrollback-resync",
  "thread-stream-generation",
  "thread-exited",
  // Agent status.
  "agent-status-updated",
  "windows-agent-statuses",
  "wsl-agent-statuses",
  // Out-of-band remote events.
  "remote-forge-activity",
  "remote-git-summaries",
  "remote-git-state",
  "remote-projects-changed",
  "remote-threads-changed",
  "remote-user-notification",
]);

/**
 * Desktop-only supervisor event families (V5 plan 2.5): the `SupervisorEvent`
 * types no external client consumes, which `REMOTELY_CONSUMED_EVENT_TYPES`
 * therefore withholds from the shared replayable stream. Desktop-internal
 * loopback sessions (the co-located desktop renderer) receive them on a second
 * replayable `desktop-event` sequence so the unified loopback path keeps every
 * desktop feature; external and native clients NEVER observe these types — the
 * frames are gated on a loopback-origin upgrade opt-in
 * (`server/wsConnections.ts` + `server/desktopInternalStream.ts`) and the
 * types never enter the shared buffer or its replay.
 *
 * `thread-output` is absent by design on BOTH streams: PTY bytes stay off the
 * replayable event surface entirely and reach opted-in watchers (desktop
 * sessions included) through the `terminal-watch` machinery.
 */
const DESKTOP_INTERNAL_EVENT_TYPES: ReadonlySet<RemoteBroadcastEvent["type"]> = new Set([
  // Crossagent routing and selection telemetry.
  "crossagent-routing-override-changed",
  "crossagent-selection-used",
  // Experiments.
  "experiment-judge-progress",
  // Voice sessions.
  "thread-voice",
  // OSC shell notifications and events.
  "thread-osc-notification",
  "thread-osc-shell",
  // Agent detection churn no remote client reads.
  "agent-detected",
  // Provider usage snapshots.
  "provider-usage",
  "provider-usage-all",
  // Local-only projections.
  "git-changed",
  "project-tree-changed",
  // Language-server traffic.
  "lsp-message",
  "lsp-status",
]);

export class RemoteAccessServer {
  private readonly auth: RemoteAuthAuthority;
  private readonly tls: RemoteAccessServerHost["tls"];
  protected readonly listener: RemoteAccessServerHost["listener"];
  private readonly server: import("node:http").Server;
  private readonly connections: import("@/shared/httpServerConnections").HttpServerConnections;
  private readonly work = new AsyncWorkTracker();
  private readonly wss: RemoteSocketAcceptor;
  private readonly security: RemoteServerSecurity;
  private readonly heartbeat: WebSocketHeartbeat;
  private readonly clients = new Map<WebSocket, AuthenticatedRemoteSession>();
  private readonly replayingClients = new Set<WebSocket>();
  /** Per-connection terminal ids the client opted into live `terminal-output` for. */
  private readonly terminalWatches = new Map<WebSocket, Set<string>>();
  /** Opt-in reliable (cursor-sync) watch state, keyed per connection/terminal. */
  private readonly terminalCursorSync = new TerminalCursorSyncRegistry();
  /** Never-streamed-live output tracking for baseline query replies. */
  private readonly terminalLiveDelivery = new TerminalLiveDeliveryTracker();
  /** Cursor-sync v2 chunked-baseline delivery scheduler. */
  private readonly terminalBaselineStreams: TerminalBaselineStreamScheduler;
  /** Per-connection Git interests, so PR bodies only reach clients that asked. */
  private readonly gitStateInterests = new Map<WebSocket, readonly GitStateInterest[]>();
  private readonly supervisorEventListeners = new Set<(event: RemoteBroadcastEvent) => void>();
  /** Per-connection transcript-content scoping; absent = receives everything. */
  private readonly itemInterests = new Map<WebSocket, ReadonlySet<string>>();
  /** B1: connections that declared `notices=v1` at upgrade. */
  private readonly noticeCapableClients = new Set<WebSocket>();
  /** Bounded catalog changes: connections that declared `catalogChanges=bounded-v1`. */
  private readonly boundedCatalogChangeClients = new Set<WebSocket>();
  private readonly eventBuffer: BufferedSupervisorEvent[] = [];
  /**
   * Desktop-internal stream state (V5 plan 2.5): a second, bounded replayable
   * buffer carrying ONLY the desktop-only supervisor families, fanned out
   * exclusively to loopback desktop-internal sessions. Its sequence is fully
   * independent of the shared `seq`, so external clients' contiguity contract
   * never observes a desktop-only type.
   */
  private desktopSeq = 0;
  private readonly desktopEventBuffer: BufferedSupervisorEvent[] = [];
  private readonly desktopInternalClients = new Set<WebSocket>();
  private readonly desktopReplayingClients = new Set<WebSocket>();
  private readonly backgroundTasksByThread = new Map<string, readonly BackgroundTask[]>();
  private readonly sessionConfigInventory = new SessionConfigInventory();
  private readonly threadLiveReadState = new ThreadLiveReadState();
  private readonly threadHistoryReplay = new ThreadHistoryReplay();
  private readonly context: RemoteServerContext;
  private readonly maxConcurrentIngressWork: number;
  private readonly maxConcurrentIngressWorkPerSource: number;
  private readonly maxConcurrentIngressWorkPerAddress: number;
  private readonly reservedIngressControlCapacity: number;
  private readonly reservedIngressControlCapacityPerSource: number;
  /** B3 post-authentication principal/session budgets. */
  private readonly principalAdmission: PrincipalAdmissionController;
  /** B4 explicit admission for undeclared unbounded legacy reads. */
  private readonly legacyBulkReadAdmission = new LegacyBulkReadAdmission();
  /** C1 parent proxy gateway, resolved from the options factory with this
   * server's OWN principal admission controller (one shared budget owner). */
  private readonly environmentProxy: EnvironmentProxyGatewayLike | null;
  private readonly ingressWorkBySource = new WeakMap<object, number>();
  private readonly ingressWorkByAddress = new Map<string, number>();
  /** Parsed forward-origin policies for child-authority classification. */
  private readonly ingressPolicyCache = new WeakMap<ForwardOriginIdentity, ForwardOriginPolicy>();
  private ingressWorkCount = 0;
  private seq = 0;
  private info: RemoteAccessServerInfo | null = null;
  private activePairingCredential: string | null = null;
  private stopping = false;
  private readonly listenCancellation = new AbortController();
  private starting: Promise<RemoteAccessServerInfo> | undefined;
  private closing: Promise<void> | undefined;

  protected createSocketServer(maxPayload: number): RemoteSocketAcceptor {
    return new NativeWebSocketServer(maxPayload);
  }

  constructor(
    private readonly options: RemoteAccessServerOptions &
      Required<
        Pick<RemoteAccessServerOptions, "authStore" | "managedRouteDispatch" | "tls" | "listener">
      >,
  ) {
    const limits = resolveIngressAdmissionLimits(options);
    this.maxConcurrentIngressWork = limits.maxConcurrentIngressWork;
    this.maxConcurrentIngressWorkPerSource = limits.maxConcurrentIngressWorkPerSource;
    this.maxConcurrentIngressWorkPerAddress = limits.maxConcurrentIngressWorkPerAddress;
    this.reservedIngressControlCapacity = limits.reservedIngressControlCapacity;
    this.reservedIngressControlCapacityPerSource = limits.reservedIngressControlCapacityPerSource;
    this.principalAdmission = new PrincipalAdmissionController(
      resolvePrincipalAdmissionLimits(options),
      // B3 immediate outbound pressure: over-budget sockets are terminated
      // through the same teardown path as any other slow peer. Termination does
      // not free their accounting — retained transport bytes stay reserved
      // until the send callbacks or the socket close release them.
      { sockets: options.listener, evictSocket: (ws) => dropWebSocketClient(this.asHost(), ws) },
    );
    this.environmentProxy =
      options.environmentProxy?.({ principalAdmission: this.principalAdmission }) ?? null;
    this.auth = options.authStore;
    // Only an explicit null from the composition can select plaintext.
    if (options.tls === undefined)
      throw new Error("Remote listener TLS configuration is unresolved.");
    this.tls = options.tls;
    this.listener = options.listener;
    this.security = new RemoteServerSecurity({
      getHttpBaseUrl: () => this.info?.httpBaseUrl,
      getLocalHttpBaseUrl: () => this.info?.localHttpBaseUrl,
      getDirectHttpBaseUrls: () =>
        [this.info?.localHttpBaseUrl, this.info?.tailnetHttpBaseUrl].filter(
          (value) => value !== undefined,
        ),
      options,
      auth: this.auth,
    });
    this.terminalBaselineStreams = new TerminalBaselineStreamScheduler({
      isCurrent: (ws, terminalId, watchId, epoch) =>
        this.terminalCursorSync.isCurrent(ws, terminalId, watchId, epoch),
      // B3: baseline chunks ride the same immediate outbound budget and
      // per-socket cap as every other frame. The scheduler's own credit window
      // already keeps them well below both, so this only closes the accounting
      // hole; a chunk that no longer fits terminates the slow peer exactly like
      // any other over-budget frame.
      sendRaw: (ws, data) => sendRaw(this.asHost(), ws, data),
      // B3: the retained-baseline reservation is released at the exact point
      // the stream leaves the scheduler (completed, replaced, or closed).
      onStreamRemoved: (ws, spec) => {
        this.principalAdmission.releaseBaseline(ws, spec.watchId, spec.epoch);
      },
    });
    this.wss = this.createSocketServer(
      options.maxWebSocketPayloadBytes ?? DEFAULT_MAX_WEBSOCKET_PAYLOAD_BYTES,
    );
    this.heartbeat = new WebSocketHeartbeat({
      intervalMs: options.webSocketHeartbeatIntervalMs,
      clients: this.clients,
      nativeSweep: (generation, sweepId) => {
        if (!this.listener) throw new Error("Native WebSocket liveness authority is unavailable.");
        const connections = [...this.clients.keys()].flatMap((socket) => {
          const connectionId = webSocketSessionIdentityOf(socket)?.connectionId;
          const session = this.clients.get(socket);
          return connectionId && session
            ? [
                {
                  connectionId,
                  expiresAtMs: this.auth.accessSessionExpiresAtMs(session.sessionId) ?? 0,
                },
              ]
            : [];
        });
        return this.listener.sweepWebSocketSessions(connections, generation, sweepId);
      },
      // B3: the liveness ping rides the same budgeted control-frame path as
      // every other outbound frame; a peer whose ping cannot be admitted is
      // terminated like any over-budget recipient.
      sendPing: (ws) => {
        sendControlFrame(this.asHost(), ws, "ping");
      },
      // B3: aggregate budgets are enforced on every send, so the sweep is a
      // ground-truth audit only — it evicts a socket whose real transport
      // queue exceeds its accounted bytes by more than the audit allowance,
      // never a healthy peer, and it releases an evicted account only once its
      // transport retains nothing. After the autoPong fix, pings and pongs are
      // reserved like data frames; the allowance covers only frames the engine
      // cannot intercept before the transport queues them — ws-internal close
      // frames, at most one engine close frame plus one reply per socket, each
      // ≤ 127 framed bytes. It is an audit tolerance for that tiny finite
      // residue, not an admission bound for protocol traffic.
      onSweep: () => this.principalAdmission.reconcileOutboundBytes(OUTBOUND_RECONCILE_SLACK_BYTES),
    });
    this.context = this.buildContext();
    // Forward child-origin dispatch runs in front of the app's own HTTP/WS
    // routing: a recognized child origin (or any authority inside the
    // configured forward namespace) is proxied or bounded-errored there and
    // NEVER falls through to Poracode API/PWA handlers.
    const requestHandler = (req: IncomingMessage, res: import("node:http").ServerResponse) => {
      const classification = this.classifyIngressRequest(req);
      void this.runIngressWork(
        () => handleRemoteAccessHttpRequest(this.context, req, res, classification),
        req.socket,
        classification.workClass,
        classification.clientAddress,
      ).catch((error: unknown) => {
        if (!res.destroyed && !res.writableEnded) {
          if (res.headersSent) res.destroy();
          else writeError(res, error);
        }
      });
    };
    const created = createRemoteAccessHttpServer(
      this.listener.createHttpServer ?? null,
      requestHandler,
      (req, socket, head) => {
        if (this.stopping) {
          rejectUpgrade(socket, 503, "Service Unavailable");
          return;
        }
        // Upgrades stay bulk: the control class is the stop/approval POST
        // routes, which need only HTTP. The upgrade handshake is cheap and the
        // established socket never holds an ingress slot: a proxied upgrade
        // returns it via `releaseIngress` once the 101 is relayed, while its
        // operation and leases run until close. The resolved address keys the
        // pre-auth fairness bound (never identity).
        const clientAddress = this.security.resolveClientAddress(req);
        void this.runIngressWork(
          (releaseIngress) =>
            handleRemoteAccessUpgrade(this.context, req, socket, head, releaseIngress),
          socket,
          "bulk",
          clientAddress,
        ).catch(() => socket.destroy());
      },
    );
    this.server = created.server;
    this.connections = created.connections;
  }

  private asHost(): RemoteAccessServerHost {
    return this as unknown as RemoteAccessServerHost;
  }

  private buildContext(): RemoteServerContext {
    const server = this;
    const context: RemoteServerContext = {
      // All handler-side supervisor calls go through `ctx.options`, so one
      // wrapper here times every relay; the caller's own options object (and
      // `this.options` uses outside the context) keep the original function.
      options: {
        ...this.options,
        callSupervisor: async <Name extends SupervisorProcedureName>(
          name: Name,
          payload: IpcProcedurePayload<Name>,
          callOptions?: SupervisorCallOptions,
        ) => {
          const startedAt = performance.now();
          try {
            return await (callOptions === undefined
              ? this.options.callSupervisor(name, payload)
              : this.options.callSupervisor(name, payload, callOptions));
          } finally {
            recordHandlerTiming(`supervisor:${name}`, performance.now() - startedAt);
          }
        },
      },
      auth: this.auth,
      wss: this.wss,
      security: this.security,
      principalAdmission: this.principalAdmission,
      legacyBulkReadAdmission: this.legacyBulkReadAdmission,
      clients: this.clients,
      replayingClients: this.replayingClients,
      terminalWatches: this.terminalWatches,
      terminalCursorSync: this.terminalCursorSync,
      terminalLiveDelivery: this.terminalLiveDelivery,
      terminalBaselineStreams: this.terminalBaselineStreams,
      gitStateInterests: this.gitStateInterests,
      itemInterests: this.itemInterests,
      noticeCapableClients: this.noticeCapableClients,
      boundedCatalogChangeClients: this.boundedCatalogChangeClients,
      eventBuffer: this.eventBuffer,
      backgroundTasksByThread: this.backgroundTasksByThread,
      sessionConfigInventory: this.sessionConfigInventory,
      threadLiveReadState: this.threadLiveReadState,
      threadHistoryReplay: this.threadHistoryReplay,
      get snapshotEpoch() {
        return server.listener.eventEpoch;
      },
      get seq() {
        return server.seq;
      },
      get stopping() {
        return server.stopping;
      },
      exchangePairingCredential: (input) => exchangePairingCredential(this.asHost(), input),
      requireInfo: () => requireRemoteAccessInfo(this.asHost()),
      requireSettingsGateway: () => requireSettingsGateway(this.options),
      requireSchedulesGateway: () => requireSchedulesGateway(this.options),
      requirePrWatchesGateway: () => requirePrWatchesGateway(this.options),
      requireBrowserGateway: () => requireBrowserGateway(this.options),
      requirePortForwardGateway: () => requirePortForwardGateway(this.options),
      requirePortProxy: () => requirePortProxy(this.options),
      environmentProxy: this.environmentProxy,
      requireEnvironmentProxyGateway: () => {
        if (!this.environmentProxy) {
          throw new RemoteHttpError(
            "environment_proxy_unavailable",
            "Server-owned environments are not available on this host.",
            503,
          );
        }
        return this.environmentProxy;
      },
      requirePushRegistrations: () => requirePushRegistrations(this.options),
      publishSupervisorEvent: (event) => this.publishSupervisorEvent(event),
      publishThreadsChanged: (threadIds) => publishThreadsChanged(this.asHost(), threadIds),
      publishCatalogChanged: () => publishCatalogChanged(this.asHost()),
      scopeEventForClient: (event, client) => scopeEventForClient(this.asHost(), event, client),
      send: (ws, message) => this.send(ws, message),
      sendRaw: (ws, data, onSent) => this.sendRaw(ws, data, onSent),
      notifyEventInterestsChanged: () => this.notifyEventInterestsChanged(),
      runIngressWork: (operation, source) => this.runIngressWork(operation, source),
      waitForSupervisorEvent: (match, timeoutMs) =>
        waitForSupervisorEvent(this.asHost(), match, timeoutMs),
    };
    registerDesktopInternalStreamHost(context, {
      attachClient: (ws, lastDesktopSeq) =>
        attachDesktopInternalClient(this.asHost(), ws, lastDesktopSeq),
      detachClient: (ws) => this.detachDesktopInternalClient(ws),
    });
    return context;
  }

  private detachDesktopInternalClient(ws: WebSocket): void {
    detachDesktopInternalClient(this.asHost(), ws);
  }

  private runIngressWork<T>(
    operation: IngressOperation<T>,
    source?: object,
    workClass: IngressWorkClass = "bulk",
    clientAddress?: string,
  ): Promise<T> {
    // B3: WebSocket-initiated continuations (terminal watch setup, browser
    // input) count against the connection's principal budget too. The lease is
    // released when the admitted work settles, not when the socket closes.
    const session = source instanceof WebSocket ? this.clients.get(source) : undefined;
    if (!session) {
      return runIngressWork(this.asHost(), operation, source, workClass, clientAddress);
    }
    let lease;
    try {
      lease = this.principalAdmission.tryAdmitWork(session.sessionId, workClass);
    } catch (error) {
      // Callers attach `.catch`; a synchronous throw here would bypass the
      // correlated watch-result path and look like a silent drop.
      return Promise.reject(error);
    }
    return runIngressWork(this.asHost(), operation, source, workClass, clientAddress).finally(
      () => {
        lease.release();
      },
    );
  }

  private classifyIngressRequest(req: IncomingMessage): IngressRequestClassification {
    return classifyIngressRequest(this.asHost(), req, this.security.resolveClientAddress(req));
  }

  private notifyEventInterestsChanged(): void | Promise<void> {
    return notifyEventInterestsChanged(this.asHost());
  }

  start(): Promise<RemoteAccessServerInfo> {
    if (this.stopping) return Promise.reject(new Error("Remote access server is stopping."));
    if (this.info) return Promise.resolve(this.info);
    if (this.starting) return this.starting;
    const starting = startListening(this.asHost());
    void seedThreadLiveReadState(this.context, (event) => this.publishSupervisorEvent(event)).catch(
      () => undefined,
    );
    this.starting = starting;
    void starting.catch(() => {
      if (!this.stopping && this.starting === starting) this.starting = undefined;
    });
    return starting;
  }

  /**
   * Closes admission, then joins listener startup, transports and actual owned
   * continuations. A disconnected client or a transport deadline is never
   * evidence that a handler can no longer write to the database.
   */
  dispose(): Promise<void> {
    if (this.closing) return this.closing;
    this.stopping = true;
    fileMediaGrants(this.auth).clear();
    this.listenCancellation.abort();
    this.closing = Promise.resolve().then(async () => {
      // The server owns the gateway created by its factory. Cancel its live
      // upstream legs and keepalive pools before joining the transport/work
      // drain; a composition must never need an out-of-band proxy teardown.
      try {
        this.environmentProxy?.dispose();
      } finally {
        try {
          await finishDispose(this.asHost());
        } finally {
          // Part files are host state, cleaned up only after the listener is
          // gone. A cleanup failure must not fail or repeat shutdown.
          try {
            await this.options.attachments?.uploads?.dispose?.();
          } catch (error) {
            console.warn("[remote] attachment upload cleanup failed:", error);
          }
        }
      }
    });
    return this.closing;
  }

  getInfo(): RemoteAccessServerInfo | null {
    return this.info;
  }

  /** Publish a validated public origin after the listener is already serving. */
  publishAdvertisedEndpoint(input: {
    readonly advertisedBaseUrl: string;
    readonly tailscaleHttpBaseUrl?: string;
  }): RemoteAccessServerInfo {
    if (this.stopping) throw new Error("Remote access server is stopping.");
    const current = requireRemoteAccessInfo(this.asHost());
    const advertised = new URL(input.advertisedBaseUrl);
    if (
      (advertised.protocol !== "http:" && advertised.protocol !== "https:") ||
      advertised.username ||
      advertised.password
    ) {
      throw new Error("Advertised remote access URL must be an HTTP(S) origin.");
    }
    const httpBaseUrl = `${advertised.origin}/`;
    const tailscale =
      input.tailscaleHttpBaseUrl === undefined ? undefined : new URL(input.tailscaleHttpBaseUrl);
    if (
      tailscale &&
      (tailscale.protocol !== "https:" ||
        tailscale.username ||
        tailscale.password ||
        tailscale.origin !== advertised.origin)
    ) {
      throw new Error("Tailscale HTTPS URL must match the advertised HTTPS origin.");
    }
    const info: RemoteAccessServerInfo = {
      ...current,
      httpBaseUrl,
      wsBaseUrl: toWebSocketUrl(httpBaseUrl).toString(),
      pairingUrl: retargetPairingUrl(current.pairingUrl, httpBaseUrl),
      ...(tailscale ? { tailscaleHttpBaseUrl: tailscale.origin } : {}),
    };
    this.info = info;
    this.options.onPairingChanged?.();
    return info;
  }

  /**
   * Availability facts for the versioned browser-forward capability descriptor
   * (the protocol/codegen integration is coordinator-owned; this is the host
   * hook). `available` distinguishes isolated browser-origin forwarding from
   * raw TCP forwarding, which stays available regardless.
   */
  forwardOriginAvailability(): ForwardOriginAvailability {
    return this.options.portProxy?.forwardOriginAvailability() ?? FORWARD_ORIGIN_UNAVAILABLE;
  }

  listAccessSessions(): RemoteAccessSessionSummary[] {
    const connectedSessions = new Set<string>();
    for (const [socket, session] of this.clients) {
      const expiresAtMs = this.auth.accessSessionExpiresAtMs(session.sessionId) ?? 0;
      if (socket.readyState === WebSocket.OPEN && expiresAtMs > Date.now()) {
        connectedSessions.add(session.sessionId);
      }
    }
    return this.auth.listAccessSessions().map((session) => ({
      ...session,
      connected: connectedSessions.has(session.id),
    }));
  }

  listPairingCredentials() {
    return this.auth.listPairingCredentials();
  }

  revokePairingCredentialById(id: string): boolean {
    const revoked = this.auth.revokePairingCredentialById(id);
    if (revoked) this.recordAudit("revoke", { detail: { pairingId: id } });
    return revoked;
  }

  /** Last-resort sync drain for process-fatal handlers (V6 A.8). */
  flushAuditSync(): void {
    this.options.audit?.flushSync?.();
  }

  /**
   * Throws when the durable write fails. The store may already have dropped
   * the session in memory, so every live grant is torn down regardless (fail
   * closed) before the error surfaces as "revocation not confirmed".
   */
  async revokeAccessSession(sessionId: string): Promise<boolean> {
    let durableFailure: { readonly error: unknown } | null = null;
    try {
      if (!(await this.auth.revokeAccessSession(sessionId))) return false;
      this.recordAudit("revoke", { detail: { sessionId } });
    } catch (error) {
      durableFailure = { error };
    }
    const teardownErrors = this.releaseLiveSession(sessionId);
    if (durableFailure) throw durableFailure.error;
    if (teardownErrors.length > 0) throw teardownErrors[0];
    return true;
  }

  /** Each step runs even when an earlier one throws; returns what failed. */
  private releaseLiveSession(sessionId: string): unknown[] {
    const errors: unknown[] = [];
    const step = (release: () => void) => {
      try {
        release();
      } catch (error) {
        errors.push(error);
      }
    };
    step(() => fileMediaGrants(this.auth).revokeSession(sessionId));
    step(() => this.options.portForward?.revokeSessionTickets(sessionId));
    // C1: a revoked parent session closes its environment proxy legs (and its
    // outstanding environment upgrade tickets, dropped by the auth store's
    // revoke path) so the session cannot keep a live child leg.
    step(() => this.environmentProxy?.revokeSession(sessionId));
    for (const [client, session] of this.clients) {
      if (session.sessionId === sessionId) {
        step(() => client.close(1008, "Remote access session revoked"));
      }
    }
    // A managed window's leases belong to the shared managed owner, which no
    // single ephemeral session ends; this releases only the paired owner.
    step(() => {
      void this.options.projectWatches
        ?.releaseOwner(projectWatchOwnerForSession({ sessionId }))
        .catch((error: unknown) => {
          console.warn("[remote] project watch release failed after revoke:", error);
        });
    });
    return errors;
  }

  private recordAudit(
    kind: RemoteAuditEvent["kind"],
    input: { sessionId?: string; detail?: RemoteAuditEvent["detail"] } = {},
  ): void {
    recordAudit(this.asHost(), kind, input);
  }

  /** Pushes an event onto the replayable WS event stream. Out-of-band desktop
   * events (git summaries) ride the same stream as supervisor events. */
  publishSupervisorEvent(event: RemoteBroadcastEvent): void {
    publishSupervisorEventOnHost(
      this.asHost(),
      event,
      REMOTELY_CONSUMED_EVENT_TYPES,
      DESKTOP_INTERNAL_EVENT_TYPES,
    );
  }

  async reopenAppThread(threadId: string, initialSize: TerminalSize) {
    await assertRemoteThreadStartExperimentSafe(threadId);
    return ensureRemoteThreadRunning(this.context, threadId, initialSize);
  }

  moveAppThreadToWorktree(input: MoveThreadToWorktreeInput) {
    return moveHostThreadToWorktree(this.context, input);
  }

  handoffAppThread(input: ThreadHandoffInput, attachmentsDir: string) {
    return handoffHostThread(this.context, attachmentsDir, input);
  }

  beginAppQueueActivity(threadId: string): Promise<() => Promise<void>> {
    return beginHostThreadActivityTouch(this.context, threadId, { forceBroadcast: true });
  }

  editAppCatalog(command: AppCatalogEditCommand, operationKey: string) {
    return applyAppCatalogEdit(this.context, command, operationKey);
  }

  readAppExperiments() {
    return readRemoteExperimentState(this.context);
  }

  editAppExperiment(edit: AppExperimentEdit) {
    return editAppExperiment(this.context, edit);
  }

  importAppSession(input: AppSessionImportInput) {
    return importAppSession(this.context, input);
  }

  /** Runs the same durable command used by the interactive clients. */
  async applyAppThreadLifecycle(
    command: Extract<
      RemoteThreadCommand,
      { kind: "fork" | "delete" | "delete-worktree-group" | "prepare-worktree" }
    >,
  ): Promise<void> {
    await assertRemoteThreadCommandExperimentSafe(command);
    await applyRemoteThreadCommand(this.context, command);
    try {
      if (command.kind === "fork") this.publishThreadsChanged([command.threadId]);
    } catch (error) {
      console.warn("[remote] thread lifecycle committed but catalog publication failed:", error);
    }
    if (command.kind !== "fork") {
      void Promise.resolve()
        .then(() => this.context.options.dispatchThreadCommand?.(command))
        .catch((error: unknown) => {
          console.warn("[remote] thread lifecycle committed but the desktop mirror failed:", error);
        });
    }
  }

  /**
   * Publishes a bounded thread-membership change. The shared publisher splits
   * the id list into small batched `remote-threads-changed` events (H3), so
   * host-local all-id producers receive the same bound as the housekeeping
   * sweep without a second batching algorithm.
   */
  publishThreadsChanged(threadIds: readonly string[]): void {
    publishThreadsChanged(this.asHost(), threadIds);
  }

  /**
   * Declaration-aware catalog membership publication. With no undeclared
   * connection and no embedding callback, only the bounded signal form is
   * published and the catalog is never read; otherwise the authoritative rows
   * are read once for the legacy full form.
   */
  publishCatalogChanged(): void {
    publishCatalogChanged(this.asHost());
  }

  /**
   * Same declaration-aware publication for a caller that already holds the
   * authoritative rows (host-local writers): no duplicate read, and the wire
   * parse is skipped when nothing consumes the full list.
   */
  publishCatalogChangedRows(projects: readonly Project[]): void {
    publishCatalogChangedRows(this.asHost(), projects);
  }

  /** Drops every cached background-task level and the volatile session-control
   * inventory. The supervisor process that reported them is gone after a
   * crash-restart; its fresh sessions report their own levels, so stale
   * entries must not shadow the live read. */
  clearBackgroundTaskLevels(): void {
    this.backgroundTasksByThread.clear();
    this.sessionConfigInventory.clear();
    this.threadLiveReadState.clear();
    this.threadHistoryReplay.clear();
  }

  /**
   * Mints a fresh pairing URL, replacing the displayed QR credential. The
   * grant defaults to the operator preset (Gate 6 item 4.3); hosts offering a
   * read-only device pass `preset: "viewer"`.
   */
  issuePairingUrl(
    label?: string,
    options?: { readonly preset?: RemoteAccessScopePreset },
  ): Promise<string> {
    return issuePairingUrl(this.asHost(), label, options);
  }

  /**
   * One-time local-control grants coexist without replacing the displayed QR.
   * Accepts the same scope presets as {@link issuePairingUrl}.
   */
  issueIndependentPairingUrl(
    label?: string,
    options?: { readonly preset?: RemoteAccessScopePreset },
  ): Promise<string> {
    return issueIndependentPairingUrl(this.asHost(), label, options);
  }

  mintIndependentPairingGrant(input: Parameters<typeof mintIndependentPairingGrant>[1]) {
    return mintIndependentPairingGrant(this.asHost(), input);
  }

  issueIndependentPairingGrant(
    input: Parameters<typeof issueIndependentPairingGrant>[1],
  ): ReturnType<typeof issueIndependentPairingGrant> {
    return issueIndependentPairingGrant(this.asHost(), input);
  }

  /**
   * Mints the co-located managed renderer's local attach credential (V5 plan
   * 2.5 completion): a fresh single-use operator pairing credential whose URL
   * is built on the LOOPBACK endpoint, so the desktop renderer can always
   * attach to its own server without that server being discoverable. Never
   * rotates the displayed QR credential (`activePairingCredential`) and never
   * republishes pairing info — reachable, not advertised. `null` once stopping
   * or before the listener is ready.
   */
  mintLoopbackRendererCredential(options?: { readonly browserExtension?: boolean }) {
    return mintLoopbackRendererCredential(this.asHost(), options);
  }

  /**
   * Asks every connected client to discard incremental state and refetch
   * authoritative data. Used when the supervisor shed bulk traffic in transit
   * (supervisor-output-shed): the events never reached persistence, so no
   * replay can repair them — clients must resync terminal output from the
   * supervisor, which remains the authoritative PTY source.
   */
  broadcastResyncRequired(reason: string): void {
    broadcastResyncRequired(this.asHost(), reason);
  }

  private send(ws: WebSocket, message: RemoteWebSocketServerMessage): void {
    send(this.asHost(), ws, message);
  }

  private sendRaw(ws: WebSocket, data: string, onSent?: (error?: Error) => void): boolean {
    return onSent ? sendRaw(this.asHost(), ws, data, onSent) : sendRaw(this.asHost(), ws, data);
  }

  /**
   * Gate 6 item 4.2: the SHA-256 leaf-certificate fingerprint the pairing QR
   * carries (clients pin it on first pair), or null on the plaintext listener.
   */
  tlsFingerprint(): string | null {
    return this.tls?.fingerprint ?? null;
  }
}
