import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, type WebSocketServer } from "ws";
import { sleep } from "./faultEngine.ts";
import { filterEventForItemInterests } from "./interestFilter.ts";
import { LabHttpError } from "./labAuth.ts";
import { stripBasePath } from "./httpIo.ts";
import type { LabConnection, LabRuntime } from "./labRuntime.ts";
import { BROWSER_SERVER_FIXTURES, parseClientMessage } from "./wsFixtures.ts";
import { crossHostReadRelayRegistrationSchema } from "../../../src/shared/contracts/appCrossHostThreadRead.ts";
import {
  REMOTE_EVENT_EPOCH_DECLARATION,
  REMOTE_EVENT_EPOCH_WS_PARAM,
  REMOTE_LAST_SEEN_EPOCH_WS_PARAM,
  remoteEventEpochSchema,
} from "../../../src/shared/remote/protocol/eventEpoch.ts";

export async function handleLabUpgrade(
  runtime: LabRuntime,
  wss: WebSocketServer,
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
): Promise<void> {
  try {
    const url = new URL(req.url ?? "/", runtime.httpBaseUrl);
    const pathname = stripBasePath(url.pathname, runtime.basePath);
    if (pathname !== runtime.manifest.wireFormat.webSocketPath) {
      socket.destroy();
      return;
    }
    const ticket = url.searchParams.get("ticket") ?? "";
    const session = runtime.auth.consumeWebSocketTicket(ticket);
    const lastSeenSeq = parseLastSeenSeq(url.searchParams);
    const initialInterests = parseThreadItemInterests(url.searchParams);
    const desktopInternal = parseDesktopInternal(url.searchParams);
    const declaration = url.searchParams.get("crossHostReadRelay");
    const nonce = declaration?.startsWith("v1.")
      ? crossHostReadRelayRegistrationSchema.shape.socketNonce.safeParse(declaration.slice(3))
      : undefined;
    const lastSeenEpoch = parseLastSeenEpoch(url.searchParams);
    wss.handleUpgrade(req, socket, head, (ws) => {
      runtime.observationLedger.recordOperation("ws:connect", {
        path: pathname,
        lastSeenSeq,
      });
      handleLabConnection(
        runtime,
        ws,
        session,
        lastSeenSeq,
        initialInterests,
        desktopInternal,
        lastSeenEpoch,
        nonce?.success ? nonce.data : undefined,
      );
    });
  } catch (error) {
    if (error instanceof LabHttpError) {
      try {
        socket.write(
          `HTTP/1.1 ${error.status} ${error.status === 401 ? "Unauthorized" : "Forbidden"}\r\nConnection: close\r\n\r\n`,
        );
      } finally {
        socket.destroy();
      }
      return;
    }
    socket.destroy();
  }
}

export function handleLabConnection(
  runtime: LabRuntime,
  ws: WebSocket,
  session: LabConnection["session"],
  lastSeenSeq: number | null,
  initialInterests: ReadonlySet<string> | null,
  desktopInternal = false,
  lastSeenEpoch: string | null | undefined = undefined,
  relayNonce?: string,
): void {
  const identity = runtime.allocateConnectionIdentity(session.sessionId);
  const connection: LabConnection = {
    ws,
    socketId: identity.socketId,
    sessionId: identity.sessionId,
    session,
    interests:
      initialInterests && session.scopes.includes("session:read") ? initialInterests : null,
    terminalWatches: new Set(),
    pendingTerminalBaseline: new Map(),
    browserWatching: false,
    gitStateInterests: [],
    desktopInternal,
    ...(relayNonce && session.scopes.includes("session:operate") ? { relayNonce } : {}),
  };
  runtime.connections.add(connection);
  ws.on("close", () => {
    runtime.connections.delete(connection);
  });
  ws.on("error", () => {
    ws.terminate();
  });
  ws.on("message", (data) => {
    handleClientMessage(runtime, connection, data.toString());
  });

  if (runtime.faults.has("socket-pre-ready-close")) {
    ws.close();
    return;
  }

  const sendReadyAndReplay = () => {
    // Like the host, only a connection that declared `eventEpoch=v1` sees
    // the epoch; everyone else keeps the exact `{ type, seq }` frame.
    runtime.send(
      ws,
      lastSeenEpoch === undefined
        ? { type: "ready", seq: runtime.ring.seq }
        : { type: "ready", seq: runtime.ring.seq, epoch: runtime.ring.epoch },
    );
    if (runtime.faults.has("malformed-envelope")) {
      ws.send("{not-json");
      runtime.ledger.observeWebSocketServer("malformed");
    }
    if (runtime.faults.has("unknown-envelope")) {
      ws.send(JSON.stringify({ type: "lab-unknown-envelope", payload: {} }));
      runtime.ledger.observeWebSocketServer("lab-unknown-envelope");
    }
    // A seq-rule resync (reset, expired window) keeps its reason, as on the
    // host; otherwise an unverified cursor is refused before replay.
    const verified = runtime.ring.verifyResume(session.sessionId, lastSeenSeq, lastSeenEpoch);
    const seqDecision = runtime.ring.decide(lastSeenSeq);
    const decision =
      verified || seqDecision.kind === "resync"
        ? seqDecision
        : ({
            kind: "resync",
            seq: runtime.ring.seq,
            reason:
              "Resume cursor is not verified for this server instance; request a fresh snapshot.",
          } as const);
    if (decision.kind === "resync") {
      runtime.send(ws, {
        type: "resync-required",
        seq: decision.seq,
        reason: decision.reason,
      });
    } else if (decision.kind === "replay") {
      for (const entry of decision.entries) {
        const scoped = filterEventForItemInterests(entry.event, connection.interests);
        runtime.send(ws, { type: "event", seq: entry.seq, event: scoped });
      }
    }
    if (runtime.faults.has("close-1008")) {
      ws.close(1008, "Remote access session expired");
    }
  };

  if (runtime.faults.has("interest-race") && connection.interests) {
    const deferred = connection.interests;
    connection.interests = null;
    sendReadyAndReplay();
    connection.interests = deferred;
    return;
  }

  if (runtime.faults.has("reconnect-race")) {
    const delayMs = runtime.faults.get("reconnect-race")?.delayMs ?? 25;
    void sleep(delayMs).then(sendReadyAndReplay);
    return;
  }

  sendReadyAndReplay();
}

export function handleClientMessage(
  runtime: LabRuntime,
  connection: LabConnection,
  raw: string,
): void {
  let parsed;
  try {
    parsed = parseClientMessage(raw);
  } catch {
    return;
  }
  if (
    parsed.type === "cross-host-read-result" &&
    (!connection.relayRegistration ||
      parsed.reference !== connection.relayRegistration.reference ||
      parsed.targetThreadId !== connection.relayRegistration.targetThreadId ||
      parsed.grantId !== connection.relayRegistration.grantId)
  )
    return;
  runtime.ledger.observeWebSocketClient(parsed.type, { frameType: parsed.type, source: "mock" });
  runtime.observationLedger.recordOperation(`ws-client:${parsed.type}`);
  if (parsed.type === "agent-vision-watch") {
    if (connection.session.scopes.includes("session:read"))
      runtime.send(connection.ws, {
        type: "agent-vision-frame",
        watchId: parsed.watchId,
        vision: null,
      });
    return;
  }
  if (parsed.type === "agent-vision-unwatch") return;
  if (parsed.type === "ping") {
    runtime.send(connection.ws, {
      type: "pong",
      ...(typeof parsed.id === "string" ? { id: parsed.id } : {}),
      ...(typeof parsed.sentAt === "number" ? { sentAt: parsed.sentAt } : {}),
      receivedAt: parsed.sentAt === undefined ? 1_786_543_200_042 : parsed.sentAt + 42,
    });
    return;
  }
  if (parsed.type === "browser-watch") {
    if (!connection.session.scopes.includes("session:read")) return;
    connection.browserWatching = true;
    const [initial, status, frame] = BROWSER_SERVER_FIXTURES;
    const state = runtime.routes.browserStateForWatch(initial.state);
    runtime.send(connection.ws, { ...initial, state });
    const tabId = state.activeTabId;
    if (tabId !== null) {
      runtime.send(connection.ws, { ...status, status: { ...status.status, tabId } });
      runtime.send(connection.ws, { ...frame, tabId });
    }
    return;
  }
  if (parsed.type === "browser-unwatch") {
    connection.browserWatching = false;
    return;
  }
  if (parsed.type === "browser-input") return;
  if (parsed.type === "git-state-interests") {
    if (connection.session.scopes.includes("session:read")) {
      connection.gitStateInterests = parsed.interests;
      runtime.observationLedger.recordGitStateInterests(
        connection.socketId,
        connection.sessionId,
        parsed.interests,
      );
    }
    return;
  }
  if (
    parsed.type === "thread-item-interests" &&
    connection.session.scopes.includes("session:read")
  ) {
    connection.interests = new Set(parsed.threadIds);
    return;
  }
  if (parsed.type === "terminal-watch") {
    const id = parsed.id;
    if (connection.session.scopes.includes("terminal:read")) {
      connection.terminalWatches.add(id);
      connection.pendingTerminalBaseline.delete(id);
      const cursorSync = parsed.cursorSync;
      if (cursorSync && cursorSync.version === 2) {
        // Release the second chunk of this baseline after the first ACK.
        connection.pendingTerminalBaseline.set(id, cursorSync.watchId);
        runtime.send(connection.ws, {
          type: "terminal-watch-baseline-chunk",
          id,
          cursorSync: {
            version: 2,
            watchId: cursorSync.watchId,
            generation: "instance-fixture-aaa",
            chunkIndex: 0,
            chunkCount: 2,
            fromCursor: 0,
            toCursor: 11,
            data: "hello world",
            processState: "running",
            terminalSize: { cols: 120, rows: 30 },
            resumeServed: false,
          },
        });
        return;
      }
      if (cursorSync) {
        runtime.send(connection.ws, {
          type: "terminal-watch-result",
          id,
          cursorSync: {
            version: 1,
            watchId: cursorSync.watchId,
            result: {
              status: "ready",
              generation: "instance-fixture-aaa",
              fromCursor: 0,
              toCursor: 11,
              data: "hello world",
              processState: "running",
              terminalSize: { cols: 120, rows: 30 },
            },
          },
        });
      }
    }
    return;
  }
  if (parsed.type === "terminal-watch-baseline-ack") {
    const { id, cursorSync } = parsed;
    if (
      cursorSync.throughCursor !== 11 ||
      connection.pendingTerminalBaseline.get(id) !== cursorSync.watchId
    )
      return;
    connection.pendingTerminalBaseline.delete(id);
    runtime.send(connection.ws, {
      type: "terminal-watch-baseline-chunk",
      id,
      cursorSync: {
        version: 2,
        watchId: cursorSync.watchId,
        generation: "instance-fixture-aaa",
        chunkIndex: 1,
        chunkCount: 2,
        fromCursor: 11,
        toCursor: 22,
        data: "live window",
        processState: "running",
        terminalSize: { cols: 120, rows: 30 },
        resumeServed: false,
      },
    });
    return;
  }
  if (parsed.type === "terminal-unwatch") {
    connection.terminalWatches.delete(parsed.id);
    connection.pendingTerminalBaseline.delete(parsed.id);
  }
}

export function broadcastTerminalOutput(runtime: LabRuntime, id: string, data: string): void {
  for (const connection of runtime.connections) {
    if (!connection.terminalWatches.has(id)) continue;
    runtime.send(connection.ws, {
      type: "terminal-output",
      id,
      data,
      cursorSync: {
        version: 1,
        watchId: "watch-fixture-001",
        generation: "instance-fixture-aaa",
        fromCursor: 0,
        toCursor: data.length,
      },
    });
  }
}

export function broadcastServer(runtime: LabRuntime, message: Record<string, unknown>): void {
  for (const connection of runtime.connections) {
    runtime.send(connection.ws, message);
  }
}

/** Desktop-internal stream delivery: admission-gated, so only connections
 * that opted in at the `/ws` upgrade ever observe the frame. The lab admits
 * loopback peers only (the real server's gate), and every lab peer is
 * loopback by construction, so the query opt-in is honored as-is. */
export function broadcastDesktopEvent(runtime: LabRuntime, event: Record<string, unknown>): void {
  for (const connection of runtime.connections) {
    if (!connection.desktopInternal) continue;
    runtime.send(connection.ws, {
      type: "desktop-event",
      seq: runtime.allocateDesktopSeq(),
      event,
    });
  }
}

export function broadcastRaw(runtime: LabRuntime, data: string): void {
  for (const connection of runtime.connections) {
    if (connection.ws.readyState === WebSocket.OPEN) connection.ws.send(data);
  }
}

export function parseLastSeenSeq(searchParams: URLSearchParams): number | null {
  const raw = searchParams.get("lastSeenSeq");
  if (raw === null) return null;
  const seq = Number(raw);
  return Number.isSafeInteger(seq) && seq >= 0 ? seq : null;
}

/**
 * `undefined` when the connection did not declare `eventEpoch=v1`; `null` when
 * it declared without a usable bound epoch (mirrors the host parser).
 */
export function parseLastSeenEpoch(searchParams: URLSearchParams): string | null | undefined {
  if (searchParams.get(REMOTE_EVENT_EPOCH_WS_PARAM) !== REMOTE_EVENT_EPOCH_DECLARATION) {
    return undefined;
  }
  const raw = searchParams.get(REMOTE_LAST_SEEN_EPOCH_WS_PARAM);
  return remoteEventEpochSchema.safeParse(raw).success ? raw : null;
}

export function parseThreadItemInterests(
  searchParams: URLSearchParams,
): ReadonlySet<string> | null {
  const raw = searchParams.get("threadItemInterests");
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return null;
    return new Set(parsed.filter((value): value is string => typeof value === "string"));
  } catch {
    return null;
  }
}

export function parseDesktopInternal(searchParams: URLSearchParams): boolean {
  return searchParams.get("desktopInternal") === "1";
}
