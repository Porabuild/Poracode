import { STATUS_CODES, type IncomingMessage, type ServerResponse } from "node:http";
import { type Socket } from "node:net";
import { PassThrough, type Duplex } from "node:stream";
import type { NativeLoopbackPool } from "./nativeLoopbackPool";
import {
  LoopbackWireReader,
  readLoopbackBody,
  writeLoopbackBody,
  writeLoopbackRequest,
} from "./loopbackWire";
import {
  orderedLoopbackHosts,
  rememberLoopbackHost,
  type LoopbackHost,
} from "../portForward/loopback";
import { writeText } from "./httpResponses";

/**
 * The shared loopback reverse-proxy core.
 *
 * Both consumers (the browser port-forward child-origin proxy and the
 * environment parent proxy) forward to a loopback target over an owned
 * lifetime: every stream rides an abort signal that fires synchronously on
 * revocation, dials go through the owner's private native pool, Rust handles
 * loopback family fallback, and both directions stream with bounded buffering.
 * Only the per-consumer policy differs:
 *
 * - how the upstream request path and header set are built (Host rewrite,
 *   cookie stripping, internal-header stripping, hop-by-hop handling),
 * - which upstream response headers reach the visitor (`set-cookie` policy,
 *   CORS authority),
 * - an optional bounded replacement of small JSON responses (the environment
 *   descriptor rewrite).
 *
 * The public port-forward entry points (`portForwardProxy.ts`) are thin
 * wrappers over this module, so both paths share one proxy implementation —
 * never a parallel stack.
 */

/** The narrow lifetime both consumers must supply. Structurally satisfied by
 * `ForwardLifetime` (port forwarding) and by the environment proxy's
 * per-leg handle, so revocation and pool ownership stay with each owner. */
export interface LoopbackProxyLifetime {
  readonly targetPort: number;
  readonly signal: AbortSignal;
  /** The owner's private native loopback tunnel pool. Revocation destroys
   * this pool separately after active proxy operations close their sockets. */
  readonly pool: NativeLoopbackPool;
  /** The loopback family this owner's own listener shadows, if any — excluded
   * from the dial fallback chain so the proxy can never dial itself. */
  readonly shadowedLoopback?: LoopbackHost | null;
}

/** A fully buffered upstream response used by a bounded transform. */
export interface LoopbackProxyReplacement {
  readonly status: number;
  readonly headers: Record<string, string | string[]>;
  readonly body: Buffer;
}

/** Hop-by-hop headers (RFC 7230 §6.1) plus `upgrade`/`connection`, which the
 * plain-HTTP path never forwards (the WS path preserves them deliberately). */
const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
  "te",
  "trailer",
]);

export function isHopByHopHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.startsWith("proxy-") || HOP_BY_HOP_HEADERS.has(lower);
}

export interface LoopbackProxyResponsePolicy {
  /**
   * Whether one streamed upstream response header is copied to the visitor.
   * Defaults to dropping hop-by-hop headers; `set-cookie` is handled by
   * {@link setCookie} instead.
   */
  readonly keepResponseHeader?: (name: string, value: string | string[]) => boolean;
  /**
   * Filters `set-cookie` values on both the streamed response path and the
   * parsed WS handshake. Return `null` or an empty array to drop the header
   * entirely. Defaults to passing every value through.
   */
  readonly setCookie?: (values: readonly string[]) => readonly string[] | null;
  /**
   * Optional filter for the PARSED WebSocket responses (the 101 handshake and
   * any non-101 rejection). It complements {@link keepResponseHeader}, which
   * only governs the streamed HTTP path: an upgrade's required headers
   * (`connection`, `upgrade`, `sec-websocket-accept`) must always ride
   * verbatim, so a consumer uses this only to drop response policy headers
   * such as a child's `access-control-*`. Unset keeps the historical
   * pass-through behavior (both port-forward consumers).
   */
  readonly keepUpgradeResponseHeader?: (name: string, value: string) => boolean;
}

export interface LoopbackProxyRequestPlan extends LoopbackProxyResponsePolicy {
  /** Upstream path for one HTTP request. Defaults to the visitor's raw URL. */
  readonly httpPath?: (req: IncomingMessage) => string;
  /** Upstream path for one WS upgrade. Defaults to `/` (the port-forward
   * behavior: only the origin's root socket is proxied). */
  readonly upgradePath?: (req: IncomingMessage) => string;
  /** The complete upstream request header set. The consumer owns Host rewrite,
   * cookie policy, and internal-header stripping. */
  readonly headers: (
    req: IncomingMessage,
    options: { readonly forUpgrade: boolean },
  ) => Record<string, string | string[]>;
  /** Bounded replacement hook for small JSON responses (descriptor rewrite).
   * Returning `null` streams the response unchanged; a returned replacement is
   * written in place of the upstream response. The hook owns its byte/time
   * bounds and must never read a body it will stream. */
  readonly transformResponse?: (
    upstreamRes: IncomingMessage,
    signal: AbortSignal,
  ) => Promise<LoopbackProxyReplacement | null>;
  /** Plain-text 502 body when the upstream cannot be reached. */
  readonly badGatewayMessage?: string;
}

const DEFAULT_BAD_GATEWAY_MESSAGE = "Bad Gateway: the upstream server is not reachable.";

/**
 * The loopback families the proxy may dial for this lifetime: the cached
 * fallback chain minus the family the owner's own listener shadows.
 */
function dialHosts(lifetime: LoopbackProxyLifetime): readonly LoopbackHost[] {
  return orderedLoopbackHosts(lifetime.targetPort).filter(
    (host) => host !== lifetime.shadowedLoopback,
  );
}

/** Destroy a stream and keep the owning operation alive until its close event. */
function destroyAndWaitForClose(stream: {
  readonly closed?: boolean;
  once(event: "close", listener: () => void): unknown;
  destroy(): void;
}): Promise<void> {
  if (stream.closed === true) {
    stream.destroy();
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    stream.once("close", resolve);
    stream.destroy();
  });
}

/** Copies an upstream response's headers to a visitor-bound record under the
 * plan's policy. `set-cookie` goes through the cookie filter; everything else
 * through `keepResponseHeader` (hop-by-hop dropped by default). Exported so a
 * bounded transform can build replacement headers from the same policy. */
export function copyLoopbackResponseHeaders(
  upstreamRes: IncomingMessage,
  policy: LoopbackProxyResponsePolicy,
): Record<string, string | string[]> {
  const keep = policy.keepResponseHeader ?? ((name: string) => !isHopByHopHeader(name));
  const filterSetCookie = policy.setCookie ?? ((values: readonly string[]) => values);
  const headers: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(upstreamRes.headers)) {
    if (value === undefined) continue;
    if (name === "set-cookie") {
      const filtered = filterSetCookie(Array.isArray(value) ? value : [value]);
      if (filtered && filtered.length > 0) headers[name] = [...filtered];
      continue;
    }
    if (!keep(name, value)) continue;
    headers[name] = value;
  }
  return headers;
}

/**
 * Reverse-proxies one HTTP request to the target port on loopback, unbuffered:
 * the request body streams upstream as it arrives and the upstream response
 * streams back. The whole operation rides `lifetime` — an aborted lifetime on
 * entry never dials, and revocation mid-connect/mid-stream destroys both legs.
 * Requests go through `lifetime.pool`; Rust applies the cached loopback
 * family order and retries connection failures before forwarding the body.
 */
export async function proxyLoopbackHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  lifetime: LoopbackProxyLifetime,
  plan: LoopbackProxyRequestPlan,
): Promise<void> {
  const { targetPort, signal, pool } = lifetime;
  const headers = plan.headers(req, { forUpgrade: false });
  const upstreamPath = plan.httpPath ? plan.httpPath(req) : (req.url ?? "/");
  const badGatewayMessage = plan.badGatewayMessage ?? DEFAULT_BAD_GATEWAY_MESSAGE;

  const sendBadGateway = () => {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    writeText(res, 502, badGatewayMessage, "text/plain; charset=utf-8");
  };

  let socket: Socket | undefined;
  let reader: LoopbackWireReader | undefined;
  let responseClosed = false;
  const onRevoke = (): void => {
    res.destroy();
    socket?.destroy();
  };
  if (signal.aborted) {
    await destroyAndWaitForClose(res);
    return;
  }
  signal.addEventListener("abort", onRevoke, { once: true });
  res.once("close", () => {
    responseClosed = true;
    signal.removeEventListener("abort", onRevoke);
    socket?.destroy();
  });

  try {
    socket = await pool.open(signal);
    if (signal.aborted || res.destroyed) {
      socket.destroy();
      return;
    }
    reader = new LoopbackWireReader(socket);
    await writeLoopbackRequest(socket, {
      method: req.method ?? "GET",
      path: upstreamPath,
      headers: wireHeaders(headers),
      hosts: dialHosts(lifetime),
      port: targetPort,
      upgrade: false,
    });
    // The native side handles loopback family fallback and safe stale-socket
    // retry. Keep upload and response directions concurrent and bounded.
    const upload = writeLoopbackBody(socket, req).catch(() => undefined);
    const head = await reader.readHeader();
    if (!head) {
      sendBadGateway();
      socket.destroy();
      return;
    }
    const response = parseResponseHead(head);
    if (!response) {
      sendBadGateway();
      socket.destroy();
      return;
    }
    rememberResponseHost(targetPort, response.host);
    const upstreamRes = makeIncomingMessage(response);
    if (!plan.transformResponse) {
      res.writeHead(response.status, copyLoopbackResponseHeaders(upstreamRes, plan));
      await readLoopbackBody(reader, res);
      return;
    }

    const body = upstreamRes as unknown as PassThrough;
    // A bounded transform may detach its temporary error listener on abort
    // just before the loopback reader observes EOF. Keep the error observed
    // while preserving delivery to any active transform listeners.
    body.on("error", () => undefined);
    const download = readLoopbackBody(reader, body).catch((error: unknown) => {
      if (signal.aborted || res.destroyed) {
        body.destroy();
      } else {
        body.destroy(error instanceof Error ? error : new Error(String(error)));
      }
    });
    const replacement = await plan.transformResponse(upstreamRes, signal);
    if (res.destroyed || signal.aborted) {
      body.destroy();
      socket.destroy();
      await download;
      return;
    }
    if (replacement) {
      body.destroy();
      res.writeHead(replacement.status, replacement.headers);
      res.end(replacement.body);
    } else {
      res.writeHead(response.status, copyLoopbackResponseHeaders(upstreamRes, plan));
      body.pipe(res);
    }
    await download;
  } catch {
    if (!res.destroyed && !signal.aborted) sendBadGateway();
    socket?.destroy();
  } finally {
    signal.removeEventListener("abort", onRevoke);
    reader?.detach();
    const closeTasks: Promise<void>[] = [];
    if (socket) {
      if (signal.aborted || (res.destroyed && !res.writableFinished))
        closeTasks.push(pool.cancel(socket));
      closeTasks.push(destroyAndWaitForClose(socket));
    }
    if (res.destroyed && !responseClosed) closeTasks.push(destroyAndWaitForClose(res));
    await Promise.all(closeTasks);
  }
}

/**
 * Reverse-proxies one WebSocket upgrade to the target port on loopback. The
 * upstream handshake is a fully PARSED response, re-serialized to the visitor
 * under the plan's `set-cookie` policy while every other header rides verbatim
 * (keeping `sec-websocket-accept` verifiable). After the handshake the raw
 * socket pair is piped bidirectionally with buffered `head` bytes replayed, so
 * frames stay byte-transparent. The pending dial and both legs are revoked by
 * `lifetime`; a client going away cancels only its own operation.
 *
 * `onUpgraded` runs once, after a validated 101 has been relayed and both legs
 * are piped — never for a rejection, a failed dial, or a revoked or abandoned
 * handshake. The returned promise still settles only when both legs close.
 */
export async function proxyLoopbackWebSocketUpgrade(
  req: IncomingMessage,
  clientSocket: Duplex,
  head: Buffer,
  lifetime: LoopbackProxyLifetime,
  plan: LoopbackProxyRequestPlan,
  onUpgraded?: () => void,
): Promise<void> {
  const { targetPort, signal, pool } = lifetime;
  const headers = plan.headers(req, { forUpgrade: true });
  const upstreamPath = plan.upgradePath ? plan.upgradePath(req) : "/";
  const filterSetCookie = plan.setCookie ?? ((values: readonly string[]) => values);
  let settled = false;
  let upstream: Socket | undefined;
  let reader: LoopbackWireReader | undefined;

  const teardown = (): void => {
    if (settled) return;
    settled = true;
    signal.removeEventListener("abort", onRevoke);
    clientSocket.destroy();
    upstream?.destroy();
  };
  const onRevoke = (): void => teardown();
  signal.addEventListener("abort", onRevoke);
  clientSocket.on("error", teardown);
  clientSocket.on("close", teardown);
  if (signal.aborted || clientSocket.destroyed) {
    teardown();
    return;
  }
  const onAbandoned = (): void => teardown();
  clientSocket.on("data", onAbandoned);
  clientSocket.on("end", onAbandoned);

  const writeParsedResponse = (response: NativeLoopbackResponseHead): void => {
    const lines = [`HTTP/1.1 ${response.status} ${STATUS_CODES[response.status] ?? ""}`.trimEnd()];
    for (const [name, value] of response.headers) {
      if (name.toLowerCase() === "set-cookie") {
        const filtered = filterSetCookie([value]);
        if (!filtered) continue;
        for (const cookie of filtered) lines.push(`${name}: ${cookie}`);
        continue;
      }
      if (plan.keepUpgradeResponseHeader && !plan.keepUpgradeResponseHeader(name, value)) continue;
      lines.push(`${name}: ${value}`);
    }
    clientSocket.write(`${lines.join("\r\n")}\r\n\r\n`);
  };

  try {
    upstream = await pool.open(signal);
    if (settled || signal.aborted || clientSocket.destroyed) {
      upstream.destroy();
      teardown();
      return;
    }
    reader = new LoopbackWireReader(upstream);
    await writeLoopbackRequest(upstream, {
      method: req.method ?? "GET",
      path: upstreamPath,
      headers: wireHeaders(headers),
      hosts: dialHosts(lifetime),
      port: targetPort,
      upgrade: true,
    });
    const rawHead = await reader.readHeader();
    const response = rawHead ? parseResponseHead(rawHead) : null;
    if (!response) {
      teardown();
      return;
    }
    rememberResponseHost(targetPort, response.host);
    writeParsedResponse(response);
    answeredUpgrade(response.status);
    clientSocket.removeListener("data", onAbandoned);
    clientSocket.removeListener("end", onAbandoned);

    if (response.status === 101) {
      // After the validated handshake the private tunnel switches to raw
      // duplex bytes; restore any coalesced frame bytes before piping.
      reader.detach();
      if (head.length > 0) upstream.write(head);
      upstream.on("error", teardown);
      upstream.on("close", teardown);
      const closed = new Promise<void>((resolve) => {
        clientSocket.once("close", resolve);
        upstream?.once("close", resolve);
      });
      clientSocket.pipe(upstream);
      upstream.pipe(clientSocket);
      onUpgraded?.();
      await closed;
      return;
    }

    await readLoopbackBody(reader, clientSocket);
    clientSocket.end();
  } catch {
    teardown();
  } finally {
    signal.removeEventListener("abort", onRevoke);
    reader?.detach();
    if (settled && upstream) {
      upstream.destroy();
      if (signal.aborted) await pool.cancel(upstream);
    }
  }

  function answeredUpgrade(status: number): void {
    if (status !== 101) settled = true;
  }
}

export interface NativeLoopbackResponseHead {
  readonly status: number;
  readonly headers: readonly (readonly [string, string])[];
  readonly host: string;
}

function wireHeaders(headers: Record<string, string | string[]>): Record<string, string[]> {
  return Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [
      name,
      Array.isArray(value) ? [...value] : [value],
    ]),
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseResponseHead(bytes: Buffer): NativeLoopbackResponseHead | null {
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString("utf8")) as unknown;
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  const status = value.status;
  if (typeof status !== "number" || !Number.isInteger(status) || status < 100 || status > 599) {
    return null;
  }
  if (
    !Array.isArray(value.headers) ||
    !value.headers.every(
      (header) =>
        Array.isArray(header) &&
        header.length === 2 &&
        typeof header[0] === "string" &&
        typeof header[1] === "string",
    ) ||
    typeof value.host !== "string"
  ) {
    return null;
  }
  return {
    status,
    headers: value.headers as [string, string][],
    host: value.host,
  };
}

function rememberResponseHost(port: number, host: string): void {
  if (host === "127.0.0.1" || host === "::1") rememberLoopbackHost(port, host);
}

function makeIncomingMessage(response: NativeLoopbackResponseHead): IncomingMessage {
  const stream = new PassThrough() as PassThrough & Partial<IncomingMessage>;
  const headers: Record<string, string | string[] | undefined> = {};
  for (const [name, value] of response.headers) {
    const key = name.toLowerCase();
    const existing = headers[key];
    if (existing === undefined) headers[key] = value;
    else if (Array.isArray(existing)) existing.push(value);
    else headers[key] = [existing, value];
  }
  Object.assign(stream, {
    statusCode: response.status,
    headers,
    rawHeaders: response.headers.flatMap(([name, value]) => [name, value]),
  });
  return stream as unknown as IncomingMessage;
}
