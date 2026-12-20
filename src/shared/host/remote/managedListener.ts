import { resolveBundledWebClientDir } from "./bundledWebClient";
import { serveHttpApplication } from "./httpApplicationChannel";
import { requestNativeStaticAsset } from "./staticClientApp";
import type { IncomingMessage, Server as HttpServer, ServerResponse } from "node:http";
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rmdir } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { plaintextLanAcknowledged } from "./config";

type ListenerHostTls = { readonly fingerprint: string } & (
  | { readonly certPath: string; readonly keyPath: string }
  | { readonly cert: string; readonly key: string }
);

type ListenerHost = {
  readonly server: HttpServer;
  readonly stopping: boolean;
  readonly tls: ListenerHostTls | null;
  readonly localOwner?: "control" | "adoption" | undefined;
  readonly principalAdmission?: {
    readonly limits: {
      readonly maxSocketsPerPrincipal: number;
      readonly maxTotalSockets: number;
    };
  };
  readonly options: {
    readonly host: string;
    readonly port: number;
    readonly plaintextLanAcknowledged?: boolean | undefined;
  };
};
export interface ShellListenerControl {
  invoke<T>(op: string, params: Record<string, unknown>): Promise<T>;
  close(): Promise<void>;
}
type Owner = {
  <T>(
    op:
      | "host.listener.bind"
      | "host.listener.stop"
      | "host.listener.close"
      | "host.listener.admit"
      | "host.listener.reserveSocket"
      | "host.listener.releaseSocket"
      | "host.listener.resume"
      | "host.listener.ws.open"
      | "host.listener.ws.message"
      | "host.listener.ws.heartbeat"
      | "host.listener.ws.close",
    params: Record<string, unknown>,
  ): Promise<T>;
  assertActive?(): void;
};
async function listenerOwner(scope: ShellListenerControl): Promise<Owner> {
  return scope.invoke.bind(scope);
}

/** No public HTTP socket is opened here. The private pipe carries only
 * connections accepted by the generation that owns this profile. */
export class ManagedListener {
  private readonly id = randomUUID();
  private readonly secret = randomBytes(32);
  private readonly pending = new Set<Socket>();
  private owner: Owner | undefined;
  private bridge: Server | undefined;
  private directory: string | undefined;
  private webRoot: string | undefined;
  private pairingArtifacts = new Set<string>();

  private epoch: string | undefined;
  get eventEpoch() {
    if (!this.epoch) throw new Error("Event listener unavailable.");
    return this.epoch;
  }
  async verifyResume(
    sessionId: string,
    lastSeenSeq: number | null,
    epochResume: { lastSeenEpoch: string | null } | null,
  ) {
    const owner = this.owner;
    if (!owner) throw new Error("Event listener unavailable.");
    const result = await owner<{ verified: boolean; epoch: string }>("host.listener.resume", {
      id: this.id,
      sessionId,
      lastSeenSeq,
      epochResume,
    });
    if (this.owner !== owner || this.eventEpoch !== result.epoch)
      throw new Error("Event listener changed during upgrade.");
    return result.verified === true;
  }

  async openWebSocketSession(
    connectionId: string,
    leaseId: string,
    session: {
      readonly sessionId: string;
      readonly scopes: readonly string[];
      readonly expiresAtMs: number;
    },
  ): Promise<void> {
    const owner = this.owner;
    if (!owner || this.ingress) throw new Error("WebSocket session authority unavailable.");
    await owner("host.listener.ws.open", {
      id: this.id,
      connectionId,
      leaseId,
      principalId: session.sessionId,
      scopes: session.scopes,
      expiresAtMs: session.expiresAtMs,
    });
    if (this.owner !== owner) throw new Error("Listener closed during WebSocket admission.");
  }

  async validateWebSocketMessage(connectionId: string, text: string, expiresAtMs: number) {
    const owner = this.owner;
    if (!owner || this.ingress) throw new Error("WebSocket session authority unavailable.");
    const result = await owner<
      | { accepted: true; message: import("@/shared/remote").RemoteWebSocketClientMessage }
      | { accepted: false; reason: string }
    >("host.listener.ws.message", { id: this.id, connectionId, text, expiresAtMs });
    if (this.owner !== owner) throw new Error("Listener closed during WebSocket message.");
    return result.accepted ? result.message : null;
  }

  closeWebSocketSession(connectionId: string, leaseId: string) {
    const owner = this.owner;
    if (!owner) return;
    void owner("host.listener.ws.close", { id: this.id, connectionId, leaseId }).catch(() => {});
  }

  async recordWebSocketPong(connectionId: string): Promise<void> {
    const owner = this.owner;
    if (!owner) throw new Error("WebSocket session authority unavailable.");
    await owner("host.listener.ws.heartbeat", { id: this.id, action: "pong", connectionId });
    if (this.owner !== owner) throw new Error("Listener closed during WebSocket heartbeat.");
  }

  async sweepWebSocketSessions(
    connections: readonly { readonly connectionId: string; readonly expiresAtMs: number }[],
    generation: number,
    sweepId: number,
  ) {
    const owner = this.owner;
    if (!owner) throw new Error("WebSocket session authority unavailable.");
    const result = await owner<{
      ping: string[];
      terminate: string[];
    }>("host.listener.ws.heartbeat", {
      id: this.id,
      action: "sweep",
      connections,
      generation,
      sweepId,
    });
    if (this.owner !== owner) throw new Error("Listener closed during WebSocket heartbeat.");
    return result;
  }

  private token: string | undefined;

  constructor(
    private readonly scope: ShellListenerControl,
    private readonly ingress?:
      | { kind: "mcp" }
      | { kind: "chrome"; extensionIds: readonly string[]; sidebar: boolean },
  ) {}

  credential(): string {
    if (!this.token) throw new Error("Listener has no credential.");
    return this.token;
  }

  async admit<T>(
    action: "mcp" | "hello" | "upgrade" | "mint",
    params: Record<string, unknown> = {},
  ): Promise<T> {
    const owner = this.owner;
    if (!owner || !this.ingress) throw new Error("Listener is unavailable.");
    const result = await owner<T>("host.listener.admit", { ...params, id: this.id, action });
    if (owner !== this.owner) throw new Error("Listener closed during admission.");
    return result;
  }

  async reserveSocket(
    principalId: string,
    leaseId: string,
  ): Promise<"accepted" | "principal" | "total"> {
    const owner = this.owner;
    if (!owner || this.ingress) throw new Error("Socket authority unavailable.");
    const result = await owner<
      { accepted: true } | { accepted: false; reason: "principal" | "total" }
    >("host.listener.reserveSocket", { id: this.id, principalId, leaseId });
    if (this.owner !== owner) throw new Error("Listener closed during socket admission.");
    if (result.accepted === true) return "accepted";
    if (result.accepted === false && (result.reason === "principal" || result.reason === "total"))
      return result.reason;
    throw new Error("Invalid socket admission receipt.");
  }
  releaseSocket(leaseId: string) {
    const owner = this.owner;
    if (!owner) return;
    void owner("host.listener.releaseSocket", { id: this.id, leaseId }).catch((error: unknown) => {
      if (this.owner === owner) console.warn("[remote] socket release failed", error);
    });
  }

  async bind(host: ListenerHost) {
    if (this.bridge) throw new Error("Remote listener already bound.");
    const owner = await listenerOwner(this.scope);
    const bridge = createServer((socket) => this.authenticate(socket, host));
    this.bridge = bridge;
    try {
      const pipe =
        process.platform === "win32"
          ? "\\\\.\\pipe\\poracode-" + randomUUID()
          : join((this.directory = await mkdtemp("/tmp/pora-")), "in");
      await new Promise<void>((resolve, reject) => {
        bridge.once("error", reject);
        bridge.listen(pipe, () => {
          bridge.off("error", reject);
          resolve();
        });
      });
      this.owner = owner;
      const candidateWebRoot =
        this.ingress || host.localOwner
          ? undefined
          : resolveBundledWebClientDir().replace(
              /(^|[\\/])app\.asar([\\/])/u,
              "$1app.asar.unpacked$2",
            );
      this.webRoot =
        candidateWebRoot && existsSync(candidateWebRoot) ? candidateWebRoot : undefined;
      const result = await owner<
        | {
            localOwner?: string;
            applicationProtocol: number;
            port: number;
            eventEpoch: string;
            token: string | null;
            pairingArtifacts?: string[];
          }
        | { code: "EADDRINUSE" }
      >("host.listener.bind", {
        applicationProtocol: 1,
        localOwner: host.localOwner,
        id: this.id,
        pipe,
        ingress: this.ingress,
        cancelOnDisconnect: this.ingress?.kind === "mcp",
        socketLimits: host.principalAdmission && {
          maxSocketsPerPrincipal: host.principalAdmission.limits.maxSocketsPerPrincipal,
          maxTotalSockets: host.principalAdmission.limits.maxTotalSockets,
        },
        webRoot: this.webRoot,
        secret: [...this.secret],
        host: host.options.host,
        port: host.options.port,
        tls: host.tls,
        plaintextLanAcknowledged:
          host.options.plaintextLanAcknowledged ?? plaintextLanAcknowledged(),
      });
      if ("code" in result) {
        this.owner = undefined;
        throw Object.assign(new Error("Remote port already in use"), result);
      }
      if (
        result.applicationProtocol !== 1 ||
        (host.localOwner && result.localOwner !== host.localOwner)
      )
        throw new Error("Incompatible native listener. Rebuild or reinstall Poracode.");
      if (!Number.isInteger(result.port) || result.port < 1 || result.port > 65535)
        throw new Error("Invalid native listener port.");
      this.epoch = result.eventEpoch;
      this.pairingArtifacts = new Set(result.pairingArtifacts ?? []);
      if (this.ingress) {
        if (!result.token || result.token.length !== (this.ingress.kind === "mcp" ? 64 : 48))
          throw new Error("Invalid listener credential.");
        this.token = result.token;
      }
      return result.port;
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  async serveAsset(
    req: IncomingMessage,
    res: ServerResponse,
    asset: { relativePath: string },
  ): Promise<boolean> {
    if (!this.owner || this.ingress || !this.webRoot) return false;
    if (res.destroyed || res.writableEnded) return true;
    if (
      ["index.html", "manifest.webmanifest", "app-icon.svg", "service-worker.js"].includes(
        asset.relativePath,
      ) &&
      !this.pairingArtifacts.has(asset.relativePath)
    )
      return false;
    const channel = res.socket;
    if (!requestNativeStaticAsset(req, res, asset)) return false;
    // The directive ends the application response immediately. Rust holds
    // this request's channel until Hyper releases the file stream, so a slow
    // public reader continues to occupy its original ingress slot.
    if (channel && !channel.destroyed)
      await new Promise<void>((resolve) => channel.once("close", resolve));
    return true;
  }

  private authenticate(socket: Socket, host: ListenerHost) {
    if (host.stopping || this.pending.size >= 1024) return void socket.destroy();
    this.pending.add(socket);
    const challenge = randomBytes(32);
    const reject = () => {
      socket.destroy();
    };
    const timer = setTimeout(reject, 5000);
    const clear = () => {
      clearTimeout(timer);
      this.pending.delete(socket);
      socket.off("readable", read);
      socket.off("error", reject);
      socket.off("close", clear);
    };
    const read = () => {
      // Rust sends a 32-byte challenge, 128 bytes of padded peer metadata
      // and a SHA-256 MAC. No HTTP header can populate socket properties.
      const frame: Buffer | null = socket.read(192);
      if (!frame) return;
      if (frame.length !== 192 || host.stopping) return reject();
      const proof = (role: string) =>
        createHmac("sha256", this.secret)
          .update(role)
          .update(challenge)
          .update(frame.subarray(0, 160))
          .digest();
      if (!timingSafeEqual(proof("peer"), frame.subarray(160))) return reject();
      try {
        if (!this.owner) return reject();
        this.owner.assertActive?.();
        const [remoteAddress, remotePort, localAddress, localPort] = JSON.parse(
          frame.toString("utf8", 32, 160).replace(/\0+$/, ""),
        ) as [string, number, string, number];
        Object.defineProperties(socket, {
          remoteAddress: { value: remoteAddress },
          remotePort: { value: remotePort },
          remoteFamily: { value: remoteAddress.includes(":") ? "IPv6" : "IPv4" },
          localAddress: { value: localAddress },
          localPort: { value: localPort },
          localFamily: { value: localAddress.includes(":") ? "IPv6" : "IPv4" },
          encrypted: { value: host.tls !== null },
        });
      } catch {
        return reject();
      }
      const postClearGuard = () => {
        socket.destroy();
      };
      socket.on("error", postClearGuard);
      clear();
      socket.write(proof("bridge"));
      host.server.emit("applicationChannel", socket);
      if (!socket.destroyed) serveHttpApplication(socket, host.server);
      socket.off("error", postClearGuard);
    };
    socket.once("error", reject);
    socket.once("close", clear);
    socket.on("readable", read);
    socket.write(challenge);
  }

  async close() {
    const { bridge, directory, owner } = this;
    this.bridge = undefined;
    this.directory = undefined;
    this.owner = undefined;
    this.token = undefined;
    this.epoch = undefined;
    this.webRoot = undefined;
    this.pairingArtifacts.clear();
    const drained = new Promise<void>((resolve) => {
      if (bridge?.listening) bridge.close(() => resolve());
      else resolve();
    });
    for (const socket of this.pending) socket.destroy();
    try {
      await owner?.("host.listener.stop", { id: this.id });
    } finally {
      await drained;
      try {
        await owner?.("host.listener.close", { id: this.id });
      } finally {
        if (directory) await rmdir(directory);
      }
    }
  }
}
