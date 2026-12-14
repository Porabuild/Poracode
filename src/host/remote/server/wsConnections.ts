import type { ManagedRequestTarget } from "../managedRoutes";
import { watchAgentVision } from "./agentVisionWatch";
import { handleDevicePreviewUpgrade } from "./devicePreviewWebSocket";
import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket } from "ws";
import {
  DEFAULT_MAX_WEBSOCKET_OUTBOUND_BUFFER_BYTES,
  sendControlFrame,
  type OutboundFrameHost,
} from "../remoteAccessServerWs";
import { MAX_TERMINAL_WS_INPUT_CHARS } from "@/shared/remote";
import { RemoteHttpError, type AuthenticatedRemoteSession } from "../auth";
import { notifyPairingChanged } from "../remoteAccessServerPairing";
import type { RemoteBrowserFrame } from "../RemoteBrowserGateway";
import type { RemoteServerContext } from "./context";
import {
  desktopInternalStreamHostOf,
  isDesktopInternalSession,
  markDesktopInternalSession,
  unmarkDesktopInternalSession,
} from "./desktopInternalStream";
import { MAX_JSON_BODY_BYTES } from "./requestBody";
import { replayEvents } from "./eventReplay";
import { PrincipalOverloadError } from "./principalAdmission";
import { buildTerminalWatchResultMessage, unavailableWatchResult } from "./terminalCursorSync";
import { MAX_TERMINAL_WATCHES_PER_CLIENT, handleReliableTerminalWatch } from "./wsTerminalWatch";
import { reportEventInterestFailures } from "./eventInterestFailures";
import { bindWebSocketSessionIdentity } from "./wsSessionIdentity";
export { DEFAULT_WEBSOCKET_HEARTBEAT_INTERVAL_MS, WebSocketHeartbeat } from "./wsHeartbeat";

export const DEFAULT_MAX_WEBSOCKET_PAYLOAD_BYTES = MAX_JSON_BODY_BYTES;
// The outbound cap lives with the send paths that enforce it
// (`remoteAccessServerWs.ts`); kept exported here for existing importers.
export { DEFAULT_MAX_WEBSOCKET_OUTBOUND_BUFFER_BYTES };

const MAX_TIMEOUT_DELAY_MS = 2_147_483_647;

const outboundFrameHosts = new WeakMap<RemoteServerContext, OutboundFrameHost>();

/**
 * Adapts the extracted server context to the narrow host slice every outbound
 * send path reads. All maps are the context's own by identity, and the
 * desktop-internal detach goes through the same registry the connection close
 * handler uses, so a budget refusal from the ping handler tears the socket
 * down exactly like a budget refusal from `sendRaw`. One adapter per context
 * (a context is created once per server).
 */
function outboundFrameHostFor(ctx: RemoteServerContext): OutboundFrameHost {
  let host = outboundFrameHosts.get(ctx);
  if (host) return host;
  host = {
    options: ctx.options,
    clients: ctx.clients,
    replayingClients: ctx.replayingClients,
    terminalWatches: ctx.terminalWatches,
    principalAdmission: ctx.principalAdmission,
    terminalCursorSync: ctx.terminalCursorSync,
    terminalLiveDelivery: ctx.terminalLiveDelivery,
    gitStateInterests: ctx.gitStateInterests,
    itemInterests: ctx.itemInterests,
    noticeCapableClients: ctx.noticeCapableClients,
    boundedCatalogChangeClients: ctx.boundedCatalogChangeClients,
    detachDesktopInternalClient: (ws) => {
      desktopInternalStreamHostOf(ctx)?.detachClient(ws);
    },
    notifyEventInterestsChanged: () => ctx.notifyEventInterestsChanged(),
  };
  outboundFrameHosts.set(ctx, host);
  return host;
}

/** Caches the serialized `browser-frame` message so a frame fanned out to many
 * watchers is only stringified once. */
const browserFrameSerializations = new WeakMap<RemoteBrowserFrame, string>();

export function serializeBrowserFrame(frame: RemoteBrowserFrame): string {
  let serialized = browserFrameSerializations.get(frame);
  if (serialized === undefined) {
    serialized = JSON.stringify({
      type: "browser-frame",
      tabId: frame.tabId,
      data: frame.data,
      metadata: frame.metadata,
    });
    browserFrameSerializations.set(frame, serialized);
  }
  return serialized;
}

export function rejectUpgrade(
  socket: Duplex,
  status: number,
  reason: string,
  retryAfterMs?: number,
): void {
  try {
    // B3: rejected upgrades carry the same retry hint as HTTP overloads, so a
    // client that hit its principal socket budget can back off deliberately.
    const retryAfter =
      retryAfterMs === undefined
        ? ""
        : `Retry-After: ${Math.max(1, Math.ceil(retryAfterMs / 1_000))}\r\n`;
    socket.write(`HTTP/1.1 ${status} ${reason}\r\n${retryAfter}Connection: close\r\n\r\n`);
  } finally {
    socket.destroy();
  }
}

export async function handleUpgrade(
  ctx: RemoteServerContext,
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  target: ManagedRequestTarget,
): Promise<void> {
  try {
    const url = new URL(req.url ?? "/", ctx.requireInfo().httpBaseUrl);
    if (await handleDevicePreviewUpgrade(ctx, req, socket, head, url, target.security)) return;
    if (target.kind !== "primary") {
      // Not the app's own WebSocket endpoint. Forwarded applications' own
      // sockets (e.g. Vite/webpack HMR) are reached on their isolated child
      // origins, dispatched by `forwardOriginDispatch` before this function
      // runs — on the API/PWA origin there is no proxy fallback, so any other
      // upgrade path is dropped, matching the pre-existing behavior for
      // unknown upgrade paths.
      socket.destroy();
      return;
    }
    const requestSecurity = ctx.security.admittedRequest(req, target.security);
    if (!target.security.originAllowed) {
      if (ctx.options.isAdvertisedEndpointPending?.())
        throw new RemoteHttpError(
          "host_starting",
          "The remote access endpoint is still starting. Retry shortly.",
          503,
          1_000,
        );
      throw new RemoteHttpError("origin_not_allowed", "Remote origin is not allowed.", 403);
    }
    requestSecurity.enforceHostHeader(req);
    // Keep the combined native decision authoritative too. The individual
    // checks above preserve the established HTTP error codes, while this
    // final guard fails closed if a malformed or future admission response
    // denies the request for another reason.
    if (!target.security.allowed) {
      throw new RemoteHttpError("host_not_allowed", "Request is not allowed for this server.", 403);
    }
    // Native upgrade admission enforces Origin and Host policies before
    // consuming the short-lived, one-use WebSocket ticket.
    const decision = target.socket;
    if (!decision)
      throw new RemoteHttpError("invalid_websocket_ticket", "Invalid WebSocket ticket.", 401);
    if ("error" in decision) {
      const { code, message, status } = decision.error;
      throw new RemoteHttpError(code, message, status);
    }
    // A revoke between native consumption and this continuation must win.
    const session = ctx.auth.authenticateSession(decision.sessionId);
    const { capabilities } = decision;
    if (socket.destroyed) return;
    const {
      lastSeenSeq,
      initialItemInterests,
      noticesCapable,
      boundedCatalogChanges,
      relayNonce,
      epochResume,
      desktopInternal,
      lastDesktopSeq,
    } = capabilities;
    // B3: per-principal socket admission AFTER authentication (the session id
    // survives refresh/reconnect, so a new TCP socket cannot mint a new
    // budget). Rejection happens before the handshake completes; the one-use
    // ticket is already consumed, so the client mints a fresh one on retry.
    const socketLease = await ctx.principalAdmission.tryAdmitSocket(session.sessionId);
    const connectionId = randomUUID();
    let handedOff = false;
    let attaching: Promise<void> | undefined;
    // Loopback desktop sessions skip compression in the native relay.
    const savedExtensions = desktopInternal ? req.headers["sec-websocket-extensions"] : undefined;
    if (desktopInternal && savedExtensions !== undefined) {
      delete req.headers["sec-websocket-extensions"];
    }
    try {
      if (ctx.stopping || socket.destroyed) {
        socket.destroy();
        return;
      }
      ctx.auth.authenticateSession(session.sessionId);
      ctx.wss.handleUpgrade(req, socket, head, (ws) => {
        handedOff = true;
        ws.once("close", () => socketLease.release());
        ws.once("close", () => {
          ctx.options.listener!.closeWebSocketSession(connectionId, socketLease.leaseId);
        });
        const attach = (verified: boolean) => {
          if (ctx.stopping || ws.readyState !== WebSocket.OPEN) {
            ws.terminate();
            return;
          }
          // A revoke during cursor verification must win before any replay.
          ctx.auth.authenticateSession(session.sessionId);
          if (desktopInternal) markDesktopInternalSession(ctx, ws);
          handleConnection(
            ctx,
            ws,
            session,
            verified,
            !!epochResume,
            lastSeenSeq,
            initialItemInterests ? new Set(initialItemInterests) : null,
            noticesCapable,
            boundedCatalogChanges,
            desktopInternal,
            lastDesktopSeq,
            relayNonce ?? undefined,
            connectionId,
            socketLease.leaseId,
          );
        };
        // Hold inbound traffic until the accepted connection has a verified
        // cursor. Join setup with the upgrade handler during shutdown.
        ws.pause();
        const terminate = () => ws.terminate();
        ws.once("error", terminate);
        attaching = Promise.all([
          ctx.options.listener!.verifyResume(session.sessionId, lastSeenSeq, epochResume),
          ctx.options.listener!.openWebSocketSession(connectionId, socketLease.leaseId, {
            ...session,
            expiresAtMs: ctx.auth.accessSessionExpiresAtMs(session.sessionId) ?? 0,
          }),
        ])
          .then(([verified]) => {
            attach(verified);
            ws.off("error", terminate);
            if (ws.readyState === WebSocket.OPEN) ws.resume();
          })
          .catch(terminate);
      });
    } finally {
      if (desktopInternal && savedExtensions !== undefined) {
        req.headers["sec-websocket-extensions"] = savedExtensions;
      }
      // `handleUpgrade` hands the lease to the connection synchronously; if
      // the handshake itself failed, release it here exactly once.
      if (!handedOff) socketLease.release();
    }
    await attaching;
  } catch (error) {
    if (error instanceof RemoteHttpError) {
      rejectUpgrade(
        socket,
        error.status,
        error.status === 401
          ? "Unauthorized"
          : error.status === 429
            ? "Too Many Requests"
            : error.status === 503
              ? "Service Unavailable"
              : "Forbidden",
        error.retryAfterMs,
      );
      return;
    }
    socket.destroy();
  }
}

function handleConnection(
  ctx: RemoteServerContext,
  ws: WebSocket,
  session: AuthenticatedRemoteSession,
  verified: boolean,
  declaresEpoch: boolean,
  lastSeenSeq: number | null,
  initialItemInterests: ReadonlySet<string> | null,
  noticesCapable = false,
  boundedCatalogChanges = false,
  desktopInternal = false,
  lastDesktopSeq: number | null = null,
  relayNonce?: string,
  connectionId?: string,
  socketLeaseId?: string,
): void {
  if (!connectionId || !socketLeaseId) {
    ws.terminate();
    return;
  }
  bindWebSocketSessionIdentity(ws, { connectionId, leaseId: socketLeaseId });
  ctx.clients.set(ws, session);
  ctx.replayingClients.add(ws);
  ctx.terminalWatches.set(ws, new Set());
  let disconnectRelay: (() => void) | undefined;
  if (relayNonce && session.scopes.includes("session:operate") && ctx.options.crossHostReadRelay) {
    try {
      disconnectRelay = ctx.options.crossHostReadRelay.connect(
        session.sessionId,
        relayNonce,
        (frame) =>
          ctx.clients.get(ws) === session &&
          (ctx.auth.accessSessionExpiresAtMs(session.sessionId) ?? 0) > Date.now() &&
          ctx.sendRaw(ws, JSON.stringify(frame)),
      );
    } catch {
      ctx.clients.delete(ws);
      ctx.replayingClients.delete(ws);
      ctx.terminalWatches.delete(ws);
      ws.terminate();
      return;
    }
  }
  if (initialItemInterests && session.scopes.includes("session:read")) {
    ctx.itemInterests.set(ws, initialItemInterests);
  }
  // The notices capability counts only alongside transcript read scope, exactly
  // like item interests; every other connection is gated (fail closed).
  if (noticesCapable && session.scopes.includes("session:read")) {
    ctx.noticeCapableClients.add(ws);
  }
  // Bounded catalog changes: registered BEFORE `ready` and before the replay
  // pump starts, so this connection can never be classified by (or receive) a
  // form that precedes its declaration; the first replayed frame already
  // honors it. Same read-scope gate, fail closed.
  if (boundedCatalogChanges && session.scopes.includes("session:read")) {
    ctx.boundedCatalogChangeClients.add(ws);
  }
  reportEventInterestFailures(ctx.notifyEventInterestsChanged());
  const gitStateInterestOwnerId = `${session.sessionId}:${randomUUID()}`;
  // Browser mirroring is per-connection opt-in (frames are heavy); the
  // gateway's screencast stops once the last watcher unsubscribes.
  let browserWatch: (() => void) | null = null;
  const visionWatches = new Map<string, () => void>();
  const terminalInputQueues = new Map<string, { pending: string; draining: boolean }>();
  let expiryTimer: ReturnType<typeof setTimeout> | null = null;
  /** The session's live access deadline: a refresh renews it, and the socket
   * must follow the renewed deadline instead of the expiry captured when its
   * ticket was consumed. */
  const liveExpiresAtMs = () => ctx.auth.accessSessionExpiresAtMs(session.sessionId) ?? 0;
  const scheduleSessionExpiry = () => {
    const delayMs = liveExpiresAtMs() - Date.now();
    if (delayMs <= 0) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.close(1008, "Remote access session expired");
      } else {
        ws.terminate();
      }
      return;
    }
    expiryTimer = setTimeout(scheduleSessionExpiry, Math.min(delayMs, MAX_TIMEOUT_DELAY_MS));
    expiryTimer.unref?.();
  };
  ws.on("close", () => {
    terminalInputQueues.clear();
    disconnectRelay?.();
    ctx.replayingClients.delete(ws);
    if (expiryTimer) {
      clearTimeout(expiryTimer);
      expiryTimer = null;
    }
    browserWatch?.();
    browserWatch = null;
    for (const stop of visionWatches.values()) stop();
    visionWatches.clear();
    ctx.gitStateInterests.delete(ws);
    ctx.itemInterests.delete(ws);
    ctx.noticeCapableClients.delete(ws);
    ctx.boundedCatalogChangeClients.delete(ws);
    ctx.options.gitState?.clearInterests(gitStateInterestOwnerId);
    ctx.terminalWatches.delete(ws);
    // B3: release every watch/baseline reservation this connection held.
    // Socket-close is the settle point; a disconnect never releases admitted
    // HTTP work, which stays budgeted until its handler actually finishes.
    ctx.principalAdmission.releaseConnection(ws);
    ctx.terminalCursorSync.clearConnection(ws);
    ctx.terminalBaselineStreams.clearConnection(ws);
    desktopInternalStreamHostOf(ctx)?.detachClient(ws);
    unmarkDesktopInternalSession(ctx, ws);
    ctx.clients.delete(ws);
    notifyPairingChanged(ctx);
    reportEventInterestFailures(ctx.notifyEventInterestsChanged());
  });
  try {
    const confirmation = ctx.auth.markSessionConnected(session.sessionId);
    if (confirmation)
      void confirmation.catch((error: unknown) => {
        console.warn("[poracode] failed to persist remote connection time:", error);
      });
  } catch (error) {
    console.warn("[poracode] failed to persist remote connection time:", error);
  }
  notifyPairingChanged(ctx);
  ws.on("ping", (data: Buffer) => {
    // The native relay forwards pings here so the echoed payload reserves
    // the same per-socket and aggregate budgets as every application frame.
    sendControlFrame(outboundFrameHostFor(ctx), ws, "pong", data);
  });
  ws.on("pong", () => {
    void ctx.options.listener!.recordWebSocketPong(connectionId).catch(() => ws.terminate());
  });
  ws.on("error", () => {
    ws.terminate();
  });
  let incomingMessages = Promise.resolve();
  ws.on("message", (data) => {
    incomingMessages = incomingMessages
      .then(async (): Promise<void> => {
        // Revocation/expiry starts an asynchronous close handshake. A peer can
        // still transmit frames during it, but no longer has authority to do work.
        if (
          ctx.stopping ||
          ws.readyState !== WebSocket.OPEN ||
          ctx.clients.get(ws) !== session ||
          liveExpiresAtMs() <= Date.now()
        )
          return;
        try {
          const message = await ctx.options.listener!.validateWebSocketMessage(
            connectionId,
            data.toString(),
            liveExpiresAtMs(),
          );
          if (!message) return;
          if (message.type === "cross-host-read-result") {
            if (disconnectRelay && relayNonce)
              ctx.options.crossHostReadRelay?.respond(session.sessionId, relayNonce, message);
            return;
          }
          if (message.type === "ping") {
            ctx.terminalBaselineStreams.noteControlSend(ws);
            ctx.send(ws, {
              type: "pong",
              ...(message.id ? { id: message.id } : {}),
              ...(message.sentAt === undefined ? {} : { sentAt: message.sentAt }),
              receivedAt: Date.now(),
            });
          }
          if (message.type === "agent-vision-watch") {
            if (!session.scopes.includes("session:read")) return;
            visionWatches.get(message.watchId)?.();
            if (visionWatches.has(message.watchId) || visionWatches.size < 32)
              visionWatches.set(
                message.watchId,
                watchAgentVision(ctx, ws, session, message.threadId, message.watchId),
              );
            return;
          }
          if (message.type === "agent-vision-unwatch") {
            visionWatches.get(message.watchId)?.();
            visionWatches.delete(message.watchId);
            return;
          }
          if (message.type === "browser-watch") {
            const gateway = ctx.options.browser;
            if (!gateway || !session.scopes.includes("session:read")) {
              ctx.send(ws, {
                type: "browser-mirror-status",
                status: {
                  status: "unavailable",
                  tabId: null,
                  reason: "Browser mirroring is not available on this desktop.",
                },
              });
              return;
            }
            if (browserWatch) {
              gateway.refresh();
              return;
            }
            browserWatch = gateway.watch({
              onFrame: (frame) => {
                // Drop frames when the socket is congested; the next frame
                // carries the complete picture anyway.
                if (ws.bufferedAmount > 1_500_000) return;
                ctx.sendRaw(ws, serializeBrowserFrame(frame));
              },
              onState: (state) => ctx.send(ws, { type: "browser-state", state }),
              onStatus: (status) => ctx.send(ws, { type: "browser-mirror-status", status }),
            });
          }
          if (message.type === "browser-unwatch") {
            browserWatch?.();
            browserWatch = null;
          }
          if (message.type === "browser-input") {
            if (!ctx.options.browser || !session.scopes.includes("session:operate")) return;
            const browser = ctx.options.browser;
            void ctx.runIngressWork(() => browser.dispatchInput(message.input), ws).catch(() => {});
          }
          if (message.type === "terminal-watch") {
            if (message.cursorSync) {
              // Fire-and-forget setup; swallow rejections so a late throw cannot
              // become an unhandled promise rejection on the host process.
              const cursorSync = message.cursorSync;
              void ctx
                .runIngressWork(
                  () => handleReliableTerminalWatch(ctx, ws, session, message.id, cursorSync),
                  ws,
                )
                .catch((error: unknown) => {
                  // Admission can reject before the watch handler installs any
                  // state. Keep that rejection correlated with the request so a
                  // client does not wait for its baseline timeout. Handler
                  // failures are still swallowed here because the handler owns
                  // its setup/error result lifecycle.
                  if (ws.readyState !== WebSocket.OPEN) return;
                  if (error instanceof PrincipalOverloadError) {
                    // B3: the principal's own work budget is saturated. Typed
                    // retryable result with the budget-specific reason.
                    ctx.send(
                      ws,
                      buildTerminalWatchResultMessage(message.id, cursorSync.watchId, {
                        ...unavailableWatchResult(),
                        reason: error.watchReason,
                      }),
                    );
                    return;
                  }
                  if (error instanceof RemoteHttpError && error.code === "host_busy") {
                    ctx.send(
                      ws,
                      buildTerminalWatchResultMessage(
                        message.id,
                        cursorSync.watchId,
                        unavailableWatchResult(),
                      ),
                    );
                  }
                });
              return;
            }
            if (!session.scopes.includes("terminal:read")) return;
            // One interest per (connection, terminalId): legacy rewatch drops any
            // prior reliable registration so we never dual-stream the same id.
            const terminalWatches = ctx.terminalWatches.get(ws);
            if (
              terminalWatches &&
              !terminalWatches.has(message.id) &&
              terminalWatches.size >= MAX_TERMINAL_WATCHES_PER_CLIENT
            )
              return;
            if (terminalWatches && !terminalWatches.has(message.id)) {
              try {
                // B3 principal watch budget. The legacy watch contract has no
                // result frame, so an over-budget id is skipped exactly like the
                // per-connection cap above — the client simply receives no live
                // output for it and can re-request a reliable watch for a typed
                // retryable result.
                ctx.principalAdmission.tryAdmitWatch(ws, session.sessionId, message.id);
              } catch {
                return;
              }
            }
            ctx.terminalCursorSync.clearReliable(ws, message.id);
            terminalWatches?.add(message.id);
            reportEventInterestFailures(ctx.notifyEventInterestsChanged());
          }
          if (message.type === "terminal-unwatch") {
            ctx.terminalWatches.get(ws)?.delete(message.id);
            ctx.principalAdmission.releaseWatch(ws, message.id);
            ctx.terminalCursorSync.clearReliable(ws, message.id);
            reportEventInterestFailures(ctx.notifyEventInterestsChanged());
          }
          if (message.type === "terminal-input") {
            if (!session.scopes.includes("terminal:operate")) return;
            const terminalId = message.id;
            let queue = terminalInputQueues.get(terminalId);
            if (!queue) {
              if (terminalInputQueues.size >= MAX_TERMINAL_WATCHES_PER_CLIENT) return;
              queue = { pending: "", draining: false };
              terminalInputQueues.set(terminalId, queue);
            }
            if (queue.pending.length + message.data.length > MAX_TERMINAL_WS_INPUT_CHARS) return;
            queue.pending += message.data;
            if (!queue.draining) {
              queue.draining = true;
              const activeQueue = queue;
              const finishQueue = (clearPending: boolean) => {
                if (clearPending) activeQueue.pending = "";
                activeQueue.draining = false;
                if (terminalInputQueues.get(terminalId) === activeQueue) {
                  terminalInputQueues.delete(terminalId);
                }
              };
              void ctx
                .runIngressWork(async () => {
                  while (activeQueue.pending.length > 0) {
                    if (
                      ctx.stopping ||
                      ws.readyState !== WebSocket.OPEN ||
                      ctx.clients.get(ws) !== session ||
                      liveExpiresAtMs() <= Date.now()
                    ) {
                      activeQueue.pending = "";
                      break;
                    }
                    const batch = activeQueue.pending;
                    activeQueue.pending = "";
                    await ctx.options.callSupervisor("writeTerminal", {
                      threadId: terminalId,
                      data: batch,
                    });
                  }
                }, ws)
                .then(
                  () => finishQueue(false),
                  () => finishQueue(true),
                );
            }
            return;
          }
          if (message.type === "terminal-watch-baseline-ack") {
            // Credit release for a v2 chunked baseline. Stale watchIds are
            // ignored inside the scheduler.
            ctx.terminalBaselineStreams.acknowledge(
              ws,
              message.id,
              message.cursorSync.watchId,
              message.cursorSync.throughCursor,
            );
          }
          if (message.type === "thread-item-interests") {
            if (!session.scopes.includes("session:read")) return;
            ctx.itemInterests.set(ws, new Set(message.threadIds));
            reportEventInterestFailures(ctx.notifyEventInterestsChanged());
          }
          if (message.type === "git-state-interests") {
            if (!session.scopes.includes("session:read")) return;
            // Remembered per connection so `remote-git-state` patches only carry
            // pull-request bodies to the client that asked for them.
            ctx.gitStateInterests.set(ws, message.interests);
            ctx.options.gitState?.setInterests(gitStateInterestOwnerId, message.interests);
          }
        } catch {
          // Ignore invalid client messages; all state changes go through HTTP in this slice.
        }
      })
      .catch(() => {});
  });
  scheduleSessionExpiry();

  // Only a declaring connection sees `epoch`; every other reader keeps the
  // exact `{ type, seq }` frame.
  ctx.send(
    ws,
    declaresEpoch
      ? { type: "ready", seq: ctx.seq, epoch: ctx.options.listener!.eventEpoch }
      : { type: "ready", seq: ctx.seq },
  );
  if (lastSeenSeq !== null && lastSeenSeq > ctx.seq) {
    ctx.replayingClients.delete(ws);
    // Seq regressed below the client's cursor: `ctx.seq` is in-memory and
    // resets to 0 on restart while bearer sessions persist, so a client
    // reconnecting with a higher lastSeenSeq to a restarted server would
    // otherwise silently keep stale state. Force a fresh snapshot.
    ctx.send(ws, {
      type: "resync-required",
      seq: ctx.seq,
      reason: "Server event stream reset; request a fresh snapshot.",
    });
  } else if (!verified) {
    ctx.replayingClients.delete(ws);
    // The cursor may belong to an earlier server instance, whose sequence
    // space also restarted at 0: a value at or below this head would
    // otherwise replay as contiguous and skip this instance's first events.
    ctx.send(ws, {
      type: "resync-required",
      seq: ctx.seq,
      reason: "Resume cursor is not verified for this server instance; request a fresh snapshot.",
    });
  } else if (lastSeenSeq === null || lastSeenSeq === ctx.seq) {
    ctx.replayingClients.delete(ws);
    // No client cursor, or the client is already current — nothing to replay.
  } else {
    replayEvents(ctx, ws, lastSeenSeq);
  }

  // Desktop-internal sessions resume their SECOND, desktop-only replayable
  // stream independently (own cursor, own bounded buffer). Everything above
  // behaves exactly as for any other authenticated session.
  if (isDesktopInternalSession(ctx, ws)) {
    desktopInternalStreamHostOf(ctx)?.attachClient(ws, lastDesktopSeq);
  }
}
