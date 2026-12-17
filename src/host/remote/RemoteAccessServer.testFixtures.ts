import { ManagedListener } from "./managedListener";
import { WebSocketServer } from "ws";
import type { RemoteSocketAcceptor } from "./nativeWebSocketServer";
import { createSocketAuthority } from "./server/socketAdmission.testFixtures";
import {
  REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
  REMOTE_PROCEDURE_SPECS,
  isRemoteProcedure,
  remoteWebSocketClientMessageSchema,
} from "@/shared/remote";
import { eventStreamEpochOf, verifyResumeCursor } from "./server/eventStreamEpoch.testFixtures";
import { resolveBundledWebClientDir } from "./bundledWebClient";
import { serveManagedStaticAsset, type ManagedStaticAsset } from "./staticResponse.testFixtures";
import { isLegacyClientPath, isSpaNavigationRequest } from "./bundledWebClient.testFixtures";
import { fixtureStaticResolver } from "./staticClientApp.testFixtures";
import { createServer as createHttpsServer } from "node:https";
import { isWildcardBindHost } from "./config";
import type { RemoteAccessServerHost, RemoteListener } from "./remoteAccessServerTypes";
import { releaseLoopbackPort, reserveLoopbackPort } from "./remoteAccessLoopbackGuard.testFixtures";
import { loadRemoteAccessTlsMaterial } from "./server/tlsMaterial";
import { RemoteAccessServer as Server, type RemoteAccessServerOptions } from "./RemoteAccessServer";
import { RemoteHttpError } from "./auth";
import { RemoteAuthStore } from "./auth.testFixtures";
import { REMOTE_HTTP_ROUTES } from "@/shared/remote/contract";
import { matchEnvironmentProxyPath } from "@/shared/environments";
import { isIP } from "node:net";
import { isLoopbackHostname } from "@/shared/http";
import { resolveRateLimitClient } from "./server/security";
import { isDirectLoopbackPeer } from "./server/security.testFixtures";
export type { RemoteAccessServerOptions, RemoteAccessServerInfo } from "./RemoteAccessServer";

/**
 * permessage-deflate settings for the remote event socket.
 *
 * Compression is worth it here — runtime transcript frames are highly redundant
 * JSON — but `ws` warns that it carries real CPU/memory cost, and this server
 * runs in the extracted backend-host process (not Electron main), so every
 * knob below is deliberate:
 *
 * - Context takeover is DISABLED in both directions. With it on, every
 *   connection retains a persistent zlib context (hundreds of KB each way) for
 *   the life of the socket. Per-message contexts cost some ratio but keep memory
 *   flat and predictable across many paired devices.
 * - `concurrencyLimit` bounds simultaneous zlib jobs so a burst of large frames
 *   cannot starve the backend-host event loop (PWA HTTP/WS, desktop renderer
 *   stream, SQLite, and supervisor IPC share it).
 * - `level: 3` favors throughput over ratio; transcript JSON is already
 *   redundant enough that higher levels buy little.
 * - `threshold` skips small frames, which is most of the stream (status
 *   transitions, `content.delta` chunks) — those are cheaper sent as-is.
 *
 * Note the interaction with `sendRaw`'s backpressure guard: `bufferedAmount`
 * counts deflate-pipeline frames too — the sender holds their uncompressed
 * payload until the compressed frame is written — but the guard charges each
 * frame the worst-case encoded size (header plus stored-block expansion,
 * `outboundFrameBytes`). That stays intentionally conservative: it can only
 * drop a client earlier than strictly necessary, never later, and the
 * publish-time size cap (`eventSizeGuard`) keeps single events well clear of it.
 */
export const REMOTE_PER_MESSAGE_DEFLATE = {
  serverNoContextTakeover: true,
  clientNoContextTakeover: true,
  // No `serverMaxWindowBits` cap: the default 15-bit window compresses the
  // large frames that dominate weak links (terminal baselines, item events)
  // 30-50% smaller than the earlier 10-bit cap, and `noContextTakeover` still
  // bounds per-message memory.
  concurrencyLimit: 4,
  threshold: 1024,
  zlibDeflateOptions: { level: 3 },
} as const;
export class RemoteAccessServer extends Server {
  protected override createSocketServer(maxPayload: number): RemoteSocketAcceptor {
    if (this.listener instanceof ManagedListener) return super.createSocketServer(maxPayload);
    return Object.assign(
      new WebSocketServer({
        noServer: true,
        autoPong: false,
        maxPayload,
        perMessageDeflate: REMOTE_PER_MESSAGE_DEFLATE,
      }),
      {
        createSibling: (limit: number) =>
          new WebSocketServer({
            noServer: true,
            clientTracking: false,
            perMessageDeflate: false,
            maxPayload: limit,
          }),
      },
    );
  }
  constructor(options: RemoteAccessServerOptions) {
    const exchanges = new Map<string, { count: number; deadline: number }>();
    const auth = options.authStore ?? new RemoteAuthStore();
    const tls = options.tls === undefined ? loadRemoteAccessTlsMaterial() : options.tls;
    super({
      ...options,
      tls,
      listener: options.listener ?? fixtureListener(tls),
      authStore: auth,
      managedRouteDispatch:
        options.managedRouteDispatch ??
        (async (op, params) => {
          if (op === "register") return { registered: REMOTE_HTTP_ROUTES.length };
          function checkGeneration() {
            if (params.generation !== REMOTE_PROTOCOL_VERSION_HEADER_VALUE)
              throw new RemoteHttpError(
                "protocol_version_mismatch",
                "Remote protocol version mismatch: this operation requires the client's current protocol generation, and the request was not performed. Update the Poracode client and retry.",
                409,
              );
          }
          if (op === "procedure") {
            if (typeof params.procedure !== "string" || !isRemoteProcedure(params.procedure))
              throw new Error("Unknown procedure");
            const scope = REMOTE_PROCEDURE_SPECS[params.procedure].scope;
            const session = auth.authenticateBearerToken(String(params.accessToken), [scope]);
            if (scope !== "session:read") checkGeneration();
            return { sessionId: session.sessionId };
          }
          if (op === "match") {
            const match = matchFixtureRoute(String(params.method), String(params.path));
            const security = fixtureSecurity(
              params.security as FixtureSecurityPolicy,
              params.method,
            );
            if (!security.allowed) return { route: null, security };
            if (!match) {
              const path = String(params.path),
                method = String(params.method);
              const redirect = method === "GET" && isLegacyClientPath(path);
              const navigation = isSpaNavigationRequest(
                {
                  method,
                  headers: { accept: String(params.accept) },
                } as import("node:http").IncomingMessage,
                path,
              );
              const asset = await fixtureStaticResolver({
                webRoot: resolveBundledWebClientDir(),
                pathname: navigation ? "/" : path,
                method,
              });
              return { route: null, security, asset, redirect };
            }
            if (match.id === "token-exchange") {
              const policy = params.security as FixtureSecurityPolicy;
              const { forwardedFor, windowMs, maxAttempts } = params.exchangeLimit as {
                forwardedFor: string;
                windowMs: number;
                maxAttempts: number;
              };
              const now = Date.now();
              const client = resolveRateLimitClient(
                {
                  headers: { "x-forwarded-for": forwardedFor },
                  socket: { remoteAddress: policy.peer },
                },
                policy.relayHop ? [...policy.trustedProxies, policy.peer] : policy.trustedProxies,
              );
              const old = exchanges.get(client);
              const bucket =
                old && old.deadline > now ? old : { count: 0, deadline: now + windowMs };
              exchanges.set(client, bucket);
              return { security, route: { ...match, rateLimited: ++bucket.count > maxAttempts } };
            }
            const route = REMOTE_HTTP_ROUTES.find(({ id }) => id === match.id)!;
            if (route.auth !== "bearer" && route.auth !== "bearer-or-query")
              return { route: match, security };
            try {
              if (typeof params.accessToken !== "string")
                throw new RemoteHttpError("missing_access_token", "Missing access token.", 401);
              const { sessionId } = auth.authenticateBearerToken(
                params.accessToken,
                route.scopeResolution === "procedure-defined" ? [] : route.scopes,
              );
              if (route.requiresCurrentProtocol === true) checkGeneration();
              return {
                route: {
                  ...match,
                  writer: route.requiresCurrentProtocol === true,
                  bearer: { sessionId },
                },
                security,
              };
            } catch (error) {
              if (!(error instanceof RemoteHttpError)) throw error;
              return { route: { ...match, bearer: { error } }, security };
            }
          }
          const security = fixtureSecurity(params.security as FixtureSecurityPolicy, params.method);
          const target = String(params.target ?? "/");
          const path = target.split("?", 1)[0] ?? "/";
          if (path === "/ws") {
            if (!security.allowed) return { kind: "primary", security };
            if (!params.allowPrimary) return { kind: "primary", security };
            if (!(auth instanceof RemoteAuthStore))
              throw new Error("Test socket admission requires fixture auth.");
            try {
              const { session, capabilities } = await auth.admitWebSocket(
                new URL(target, "http://localhost").searchParams,
                security.directLoopbackPeer,
              );
              return {
                kind: "primary",
                security,
                socket: { sessionId: session.sessionId, capabilities },
              };
            } catch (error) {
              if (!(error instanceof RemoteHttpError)) throw error;
              return { kind: "primary", security, socket: { error } };
            }
          }
          return { ...(matchEnvironmentProxyPath(target) ?? { kind: "other" }), security };
        }),
    });
  }
}

type FixtureSecurityPolicy = {
  origin: string;
  canonicalOrigin: string | null;
  chromeExtensionOrigin: boolean;
  host: string;
  peer: string;
  peerPresent: boolean;
  relayHop: boolean;
  forwardingHeaders: boolean;
  trustedProxies: readonly string[];
  allowedOrigins: readonly string[];
  hostnames: readonly string[];
  hostnamePorts: Record<string, readonly number[]>;
  localPort: number | null;
};

function fixtureSecurity(policy: FixtureSecurityPolicy, method: unknown) {
  const directLoopback =
    policy.peerPresent &&
    !policy.relayHop &&
    isDirectLoopbackPeer(
      {
        headers: policy.forwardingHeaders ? { "x-forwarded-for": "present" } : {},
        socket: { remoteAddress: policy.peer },
      },
      policy.trustedProxies,
    );
  let corsOrigin: string | null = null;
  let originAllowed = policy.origin === "";
  if (method === "UPGRADE" && policy.origin.trim().toLowerCase() === "file://") {
    originAllowed = true;
  } else if (policy.origin !== "" && policy.chromeExtensionOrigin && directLoopback) {
    originAllowed = true;
    corsOrigin = policy.origin;
  } else if (policy.origin !== "" && policy.canonicalOrigin) {
    let loopbackOrigin = false;
    try {
      const url = new URL(policy.canonicalOrigin);
      loopbackOrigin =
        ["https:", "http:"].includes(url.protocol) && isLoopbackHostname(url.hostname);
    } catch {
      // Invalid origins fail closed.
    }
    originAllowed = policy.allowedOrigins.includes(policy.canonicalOrigin) || loopbackOrigin;
    if (originAllowed) corsOrigin = policy.canonicalOrigin;
  }
  let hostAllowed = false;
  try {
    const parsed = new URL(`http://${policy.host.trim()}`);
    const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    const port = parsed.port ? Number(parsed.port) : null;
    if (!parsed.username && !parsed.password && !/[/?#]/.test(policy.host)) {
      if (hostname === "localhost" || isIP(hostname) !== 0) {
        hostAllowed = port === null || port === policy.localPort;
      } else {
        hostAllowed =
          policy.hostnames.includes(hostname) &&
          (port === null || (policy.hostnamePorts[hostname] ?? []).includes(port));
      }
    }
  } catch {
    // Invalid Host fails closed.
  }
  if (method === "OPTIONS") hostAllowed = true;
  return {
    allowed: originAllowed && hostAllowed,
    originAllowed,
    hostAllowed,
    corsOrigin,
    directLoopbackPeer: directLoopback,
  };
}
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Compiles a registry path template (`/api/threads/{threadId}/history`) into
 * an anchored matcher. `{param}` segments match exactly one raw (still
 * percent-encoded) path segment; decoding is each handler's own concern so
 * the historical per-route decode semantics are preserved verbatim.
 */
function compileRoutePath(path: string): { pattern: RegExp; paramNames: readonly string[] } {
  const paramNames: string[] = [];
  const source = path
    .split("/")
    .map((segment) => {
      const param = /^\{([A-Za-z][A-Za-z0-9]*)\}$/.exec(segment);
      if (!param) return escapeRegExp(segment);
      paramNames.push(param[1]!);
      return `(?<${param[1]!}>[^/]+)`;
    })
    .join("/");
  return { pattern: new RegExp(`^${source}$`), paramNames };
}

type Entry = ReturnType<typeof compileRoutePath> & { route: (typeof REMOTE_HTTP_ROUTES)[number] };
type Match = { id: string; params: Record<string, string> };
let fixtureRoutes: Entry[] | undefined;
function matchFixtureRoute(method: string, path: string): Match | null {
  fixtureRoutes ??= REMOTE_HTTP_ROUTES.map((route) => ({
    route,
    ...compileRoutePath(route.path),
  }));

  for (const { route, pattern, paramNames } of fixtureRoutes) {
    if (method !== route.method) continue;
    const match = pattern.exec(path);
    if (!match) continue;
    const params: Record<string, string> = {};
    for (const name of paramNames) params[name] = match.groups?.[name] ?? "";
    return { id: route.id, params };
  }
  return null;
}
function listenOnce(host: RemoteAccessServerHost): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      host.server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      host.server.off("error", onError);
      resolve();
    };
    host.server.once("error", onError);
    host.server.once("listening", onListening);
    try {
      host.server.listen(host.options.port, host.options.host);
    } catch (error) {
      host.server.off("error", onError);
      host.server.off("listening", onListening);
      reject(error);
    }
  });
}

function fixtureListener(tls: RemoteAccessServerHost["tls"]): RemoteListener {
  const context = { seq: 0 } as import("./server/context").RemoteServerContext;
  let guard: import("node:net").Server | null = null;
  let budget: ReturnType<typeof createSocketAuthority>;
  const socketResponsive = new Map<string, boolean>();
  return {
    reserveSocket: (principal, id) => budget.reserveSocket(principal, id),
    releaseSocket: (id) => budget.releaseSocket(id),
    eventEpoch: eventStreamEpochOf(context),
    verifyResume: async (sessionId, seq, resume) =>
      verifyResumeCursor(context, sessionId, seq, resume),
    openWebSocketSession: async (connectionId) => {
      socketResponsive.set(connectionId, true);
    },
    validateWebSocketMessage: async (_connectionId, text) => {
      try {
        return remoteWebSocketClientMessageSchema.parse(JSON.parse(text));
      } catch {
        return null;
      }
    },
    closeWebSocketSession: (connectionId) => {
      socketResponsive.delete(connectionId);
    },
    recordWebSocketPong: async (connectionId) => {
      if (socketResponsive.has(connectionId)) socketResponsive.set(connectionId, true);
    },
    sweepWebSocketSessions: async (connections) => {
      const ping: string[] = [];
      const terminate: string[] = [];
      for (const connection of connections) {
        if (
          connection.expiresAtMs <= Date.now() ||
          !socketResponsive.get(connection.connectionId)
        ) {
          terminate.push(connection.connectionId);
          socketResponsive.delete(connection.connectionId);
        } else {
          ping.push(connection.connectionId);
          socketResponsive.set(connection.connectionId, false);
        }
      }
      return { ping, terminate };
    },
    serveAsset: (req, res, asset) => serveManagedStaticAsset(req, res, asset as ManagedStaticAsset),
    ...(tls && "cert" in tls
      ? {
          createHttpServer: (handler: import("node:http").RequestListener) =>
            createHttpsServer({ cert: tls.cert, key: tls.key }, handler),
        }
      : {}),
    async bind(host) {
      budget = createSocketAuthority(host.principalAdmission.limits);
      await listenOnce(host);
      const { port } = host.server.address() as import("node:net").AddressInfo;
      if (isWildcardBindHost(host.options.host)) {
        guard = await reserveLoopbackPort(
          host.server,
          host.options.host.includes(":") ? "::1" : "127.0.0.1",
          port,
        );
      }
      return port;
    },
    close: () => releaseLoopbackPort(guard),
  };
}
