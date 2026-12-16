import { ManagedListener, type ShellListenerControl } from "@/shared/host/remote/managedListener";
import {
  CHROME_BRIDGE_REPLACED_CLOSE_CODE,
  CHROME_SIDEBAR_PROTOCOL_VERSION,
  chromeSidebarBootstrapRequestSchema,
  type ChromeSidebarHelloAck,
  resolveChromeSidebarExtensionIds,
} from "@/shared/chromeSidebarProtocol";
import type { ManagedLoopbackBootstrap } from "@/shared/managedLoopback";
import { createServer } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import { HttpServerConnections } from "@/shared/httpServerConnections";
import { joinRuntimeShutdown } from "@/shared/joinRuntimeShutdown";
import {
  removeChromeBridgeEntry,
  writeChromeBridgeEntry,
  writePrivateFile,
} from "@/shared/host/browser/external/chromeNativeHost";
import { ExternalChromeConnection } from "./ExternalChromeConnection";

/**
 * Localhost WebSocket endpoint the companion Chrome extension connects back to.
 *
 * Unlike the MCP ingress (a random port handed to agents via env), this server
 * is discovered *out of band* by the extension, so it prefers a stable port and
 * writes `{ port, token }` to a private (0600) pairing file. The socket is
 * bound to 127.0.0.1, but loopback is shared by every local process and OS
 * user and a WebSocket `Origin` header is client-asserted, so the origin is
 * never proof of identity:
 *
 * - A connection is *authenticated* only by the per-launch token: either a
 *   hello `clientProof` (an HMAC of a fresh nonce and this listener's port,
 *   see `chromeSidebarProtocol.ts`) or the manual/debug `?token=` query. The
 *   installed extension obtains the token from the per-user native messaging
 *   host (see `chromeNativeHost.ts`), which Chrome only launches for pinned
 *   extension IDs, and never sends it.
 * - Chat credentials are issued only to an authenticated connection from a
 *   pinned extension origin that negotiated the sidebar protocol.
 * - Pinned extension origins without a token (older extensions, or a browser
 *   without the native host) keep the CDP relay only, and can never displace
 *   an authenticated connection.
 * - Every accepted hello is answered with a `helloAck` reporting the sidebar
 *   protocol and authentication the connection got. A proven hello gets a
 *   `serverProof` back, so the extension can tell this bridge from an
 *   impostor on another scanned port before it trusts the connection.
 *
 * A single connection is held at a time — the most recent extension wins and
 * any previous connection is dropped.
 */

const PORT_RANGES = [
  { start: 47820, count: 13 },
  { start: 32120, count: 13 },
] as const;

/** Mints per connection while one is in flight; beyond this a request is refused at once. */
const MAX_QUEUED_BOOTSTRAPS = 4;
export interface ChromeBridgeInfo {
  port: number;
  token: string;
}

export interface ChromeBridgeOptions {
  listenerScope: ShellListenerControl;
  /** File to write `{ port, token }` to for extension pairing. */
  pairingFilePath: string;
  /** Override discovery ports for isolated integration fixtures. */
  ports?: readonly number[];
  /** A single-use local chat credential, issued only for an authenticated pinned extension. */
  getChatBootstrap?: () => Promise<ManagedLoopbackBootstrap | null>;
  /** Trusted extension IDs; defaults to the pinned IDs plus the development override. */
  extensionIds?: readonly string[];
  /** Private native-host directory to publish `{ port, token }` into for the extension. */
  nativeHostDir?: string;
}

export class ChromeBridgeServer {
  private readonly listener: ManagedListener;
  private readonly server = createServer((_, response) => {
    response.writeHead(404, { connection: "close" });
    response.end();
  });
  private readonly connections = new HttpServerConnections(this.server);
  private readonly wss = new WebSocketServer({
    noServer: true,
    maxPayload: 8 * 1024 * 1024,
    verifyClient: (info, cb) => this.verifyClient(info.origin, info.req.url, cb),
  });
  private connection: ExternalChromeConnection | null = null;
  private connectionAuthenticated = false;
  private nativeEntryPath: string | undefined;
  private info: ChromeBridgeInfo | null = null;
  private readonly changeListeners = new Set<() => void>();
  private starting: Promise<ChromeBridgeInfo> | undefined;
  private closing: Promise<void> | undefined;
  private stopping = false;

  constructor(private readonly options: ChromeBridgeOptions) {
    this.listener = new ManagedListener(options.listenerScope, {
      kind: "chrome",
      extensionIds: options.extensionIds ?? resolveChromeSidebarExtensionIds(process.env),
      sidebar: !!options.getChatBootstrap,
    });
    this.server.on("upgrade", (request, socket, head) => {
      if (this.stopping) {
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(request, socket, head, (client) =>
        this.handleConnection(client, request.headers.origin, this.requestToken(request.url)),
      );
    });
  }

  start(): Promise<ChromeBridgeInfo> {
    if (this.stopping) return Promise.reject(new Error("Chrome bridge is stopping."));
    if (this.starting) return this.starting;
    const barrier = Promise.withResolvers<ChromeBridgeInfo>();
    this.starting = barrier.promise;
    void this.listenOnAvailablePort()
      .then((port) => {
        if (this.stopping) throw new Error("Chrome bridge is stopping.");
        this.info = { port, token: this.listener.credential() };
        this.writePairingFile(this.info);
        this.publishNativeEntry(this.info);
        // eslint-disable-next-line no-console
        console.log(
          `[poracode] Chrome bridge listening on ws://127.0.0.1:${port} — pairing file: ${this.options.pairingFilePath}`,
        );
        return this.info;
      })
      .then(barrier.resolve, (error: unknown) => {
        if (!this.stopping) this.starting = undefined;
        barrier.reject(error);
      });
    return barrier.promise;
  }

  getInfo(): ChromeBridgeInfo | null {
    return this.stopping ? null : this.info;
  }

  getConnection(): ExternalChromeConnection | null {
    return this.connection;
  }

  /** Subscribe to connect/disconnect transitions. Returns an unsubscribe. */
  onChange(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  dispose(): Promise<void> {
    if (this.closing) return this.closing;
    this.stopping = true;
    const barrier = Promise.withResolvers<void>();
    this.closing = barrier.promise;
    this.connection?.dispose();
    this.connection = null;
    this.connectionAuthenticated = false;
    if (this.nativeEntryPath && this.info)
      removeChromeBridgeEntry(this.nativeEntryPath, this.info.token);
    this.nativeEntryPath = undefined;
    for (const client of this.wss.clients) client.close();
    void Promise.resolve(this.starting)
      .catch(() => undefined)
      .then(async () => {
        const websocketClose = new Promise<void>((resolve, reject) => {
          this.wss.close((error) => (error ? reject(error) : resolve()));
        });
        await joinRuntimeShutdown(
          [() => websocketClose, () => this.listener.close(), () => this.connections.close(250)],
          "Chrome bridge shutdown is unconfirmed.",
        );
        this.info = null;
        this.changeListeners.clear();
      })
      .then(barrier.resolve, barrier.reject);
    return barrier.promise;
  }

  private notifyChange(): void {
    for (const listener of this.changeListeners) {
      try {
        listener();
      } catch {}
    }
  }

  private async listenOnAvailablePort(): Promise<number> {
    const ports =
      this.options.ports ??
      PORT_RANGES.flatMap(({ start, count }) =>
        Array.from({ length: count }, (_, index) => start + index),
      );
    for (const [index, port] of ports.entries()) {
      if (this.stopping) throw new Error("Chrome bridge is stopping.");
      try {
        return await this.listener.bind({
          server: this.server,
          stopping: this.stopping,
          tls: null,
          options: { host: "127.0.0.1", port },
        });
      } catch (error) {
        if (
          !error ||
          typeof error !== "object" ||
          !("code" in error) ||
          error.code !== "EADDRINUSE" ||
          index === ports.length - 1
        )
          throw error;
      }
    }
    throw new Error("No Chrome bridge discovery ports are configured.");
  }

  private verifyClient(
    origin: string | undefined,
    url: string | undefined,
    cb: (ok: boolean, code?: number) => void,
  ): void {
    void this.listener
      .admit<boolean>("upgrade", {
        origin: this.extensionOrigin(origin),
        token: this.requestToken(url),
      })
      .then(
        (allowed) => cb(allowed === true && !this.stopping, 401),
        () => cb(false, 401),
      );
  }

  private requestToken(url: string | undefined): string | null {
    if (!url) return null;
    try {
      const value = new URL(url, "ws://127.0.0.1").searchParams.get("token");
      return value?.length === 48 ? value : null;
    } catch {
      return null;
    }
  }

  private extensionOrigin(value: string | undefined) {
    return value && value.length <= 128 ? value : null;
  }

  private handleConnection(
    socket: WebSocket,
    origin: string | undefined,
    token: string | null,
  ): void {
    if (this.stopping) {
      socket.terminate();
      return;
    }
    // The `hello` frame carries the extension version; wait for it before
    // publishing the connection so consumers see a populated status.
    const onFirst = async (data: unknown): Promise<void> => {
      if (this.stopping) {
        socket.terminate();
        return;
      }
      let hello: { extensionVersion?: string } = {};
      let sidebarVersion: unknown;
      let nonce: unknown;
      let clientProof: unknown;
      try {
        const text = Buffer.isBuffer(data) ? data.toString("utf8") : String(data);
        const parsed = JSON.parse(text) as Record<string, unknown>;
        if (parsed.type === "hello" && typeof parsed.extensionVersion === "string") {
          hello = { extensionVersion: parsed.extensionVersion };
          sidebarVersion = parsed.sidebarBootstrapVersion;
          nonce = parsed.nonce;
          clientProof = parsed.clientProof;
        }
      } catch {}
      const ack = await this.listener.admit<ChromeSidebarHelloAck>("hello", {
        token,
        origin: this.extensionOrigin(origin),
        version: typeof sidebarVersion === "number" ? sidebarVersion : null,
        nonce: typeof nonce === "string" && nonce.length === 64 ? nonce : null,
        clientProof:
          typeof clientProof === "string" && clientProof.length === 64 ? clientProof : null,
      });
      if (this.stopping || socket.readyState !== socket.OPEN) {
        socket.terminate();
        return;
      }
      const { authenticated } = ack;
      // An unauthenticated origin can be asserted by any local process, so it
      // may only take over from another unauthenticated relay.
      if (!authenticated && this.connection && this.connectionAuthenticated) {
        socket.close(1008, "An authenticated extension is connected.");
        return;
      }
      const sidebarNegotiated = ack.sidebarBootstrapVersion === CHROME_SIDEBAR_PROTOCOL_VERSION;
      // Replace any previous connection (latest extension wins). Install the
      // new connection first so disposing the old one cannot emit a transient
      // disconnect.
      const previous = this.connection;
      const conn: ExternalChromeConnection = new ExternalChromeConnection(
        socket,
        hello,
        () => {
          if (this.connection === conn) {
            this.connection = null;
            this.connectionAuthenticated = false;
            this.notifyChange();
          }
        },
        sidebarNegotiated
          ? {
              onUnhandledMessage: this.sidebarResponder(
                socket,
                authenticated,
                () => this.connection === conn,
              ),
            }
          : {},
      );
      this.connection = conn;
      this.connectionAuthenticated = authenticated;
      // Lets the extension tell an app that predates its sidebar protocol
      // (no ack) from one whose native host is not reachable yet.
      socket.send(JSON.stringify(ack));
      previous?.dispose({
        code: CHROME_BRIDGE_REPLACED_CLOSE_CODE,
        reason: "Replaced by a newer extension connection.",
      });
      this.notifyChange();
    };
    socket.once("message", (data) => {
      void onFirst(data).catch(() => socket.terminate());
    });
  }

  /**
   * Answers `sidebarBootstrap` requests one at a time. Concurrent requests
   * queue rather than share a credential (each pairing URL is single-use);
   * an unauthenticated connection, or a request past the queue or the
   * per-minute cap, gets an immediate `null`, never silence.
   */
  private sidebarResponder(
    socket: WebSocket,
    authenticated: boolean,
    isCurrent: () => boolean,
  ): (message: Record<string, unknown>) => void {
    const queue: string[] = [];
    let draining = false;
    const reply = (requestId: string, bootstrap: ManagedLoopbackBootstrap | null): void => {
      if (socket.readyState !== socket.OPEN) return;
      socket.send(
        JSON.stringify({
          type: "sidebarBootstrapResult",
          version: CHROME_SIDEBAR_PROTOCOL_VERSION,
          requestId,
          bootstrap,
        }),
      );
    };
    const drain = async (): Promise<void> => {
      draining = true;
      while (queue.length > 0) {
        const requestId = queue.shift()!;
        const bootstrap =
          !this.stopping &&
          isCurrent() &&
          (await this.listener.admit<boolean>("mint").catch(() => false)) &&
          !this.stopping &&
          isCurrent()
            ? await this.options.getChatBootstrap!().catch(() => null)
            : null;
        // A replaced or closing connection gets nothing; its socket is closing.
        if (this.stopping || !isCurrent()) {
          queue.length = 0;
          break;
        }
        reply(requestId, bootstrap);
      }
      draining = false;
    };
    return (message) => {
      const request = chromeSidebarBootstrapRequestSchema.safeParse(message);
      if (!request.success || this.stopping || !isCurrent()) return;
      if (!authenticated || queue.length >= MAX_QUEUED_BOOTSTRAPS) {
        reply(request.data.requestId, null);
        return;
      }
      queue.push(request.data.requestId);
      if (!draining) void drain();
    };
  }

  private publishNativeEntry(info: ChromeBridgeInfo): void {
    if (!this.options.nativeHostDir) return;
    try {
      this.nativeEntryPath = writeChromeBridgeEntry(
        this.options.nativeHostDir,
        this.options.pairingFilePath,
        info,
      );
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("[poracode] failed to publish Chrome bridge for the native host:", err);
    }
  }

  private writePairingFile(info: ChromeBridgeInfo): void {
    try {
      writePrivateFile(
        this.options.pairingFilePath,
        `${JSON.stringify({ port: info.port, token: info.token }, null, 2)}\n`,
      );
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("[poracode] failed to write Chrome bridge pairing file:", err);
    }
  }
}
