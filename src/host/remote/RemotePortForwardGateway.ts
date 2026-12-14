import { randomBytes, randomUUID } from "node:crypto";
import type { ActivePortForward, DetectedPort } from "@/shared/remote";
import { NativeLoopbackPool } from "./server/nativeLoopbackPool";
import { RemoteHttpError } from "./auth";
import { isForwardableTargetPort, DEFAULT_FORWARDABLE_PORTS } from "./portForward/forwardablePorts";
import type { LoopbackHost } from "./portForward/loopback";
import { DEFAULT_PORT_PROBE_TIMEOUT_MS, scanPorts } from "./portForward/portScanner";
import {
  createNativeForwardGateway,
  type NativeForwardGatewayTransport,
} from "./nativeForwardGateway";
import {
  toPublic,
  type ForwardEntry,
  type ForwardLifetime,
  type RemotePortForwardGatewayOptions,
} from "./RemotePortForwardGateway.types";

export type {
  ForwardLifetime,
  RemotePortForwardGatewayOptions,
} from "./RemotePortForwardGateway.types";

const DEFAULT_MAX_FORWARDS = 10;
/** Connect tickets expire; a client re-opens the forward (the create route is
 * idempotent per target port and mints fresh) rather than holding a credential
 * forever. Matches the browser enter-token TTL. */
const DEFAULT_CONNECT_TICKET_TTL_MS = 10 * 60 * 1000;
/** How long an inbound connection may sit silent waiting for its credential
 * line before it is destroyed (bounds half-open socket hoarding). */
const DEFAULT_CONNECT_AUTH_TIMEOUT_MS = 10_000;
const MAX_CONNECT_AUTH_TIMEOUT_MS = 60_000;

/** Each forward owns a bounded Rust loopback pool and retires idle connections
 * after the same 5s window previously used by the Node global agent. */
const FORWARD_POOL_OPTIONS = {
  keepAlive: true,
  timeout: 5_000,
  maxSockets: 32,
  maxFreeSockets: 32,
};

/** Electron-free localhost port-forward gateway for remote and headless hosts. */
export class RemotePortForwardGateway {
  private readonly forwards = new Map<string, ForwardEntry>();
  /** Per-forward connect credentials (see {@link mintConnectTicket}): token →
   * owning forward id + session + expiry. Single-use and session-bound (V6
   * A.10); every ticket dies with its forward instance or its session. */
  private readonly connectTickets = new Map<
    string,
    { forwardId: string; sessionId: string; expiresAtMs: number }
  >();
  /** In-flight `startForward` calls keyed by targetPort, so concurrent callers
   * for the same port share one listener instead of racing two into
   * existence (see {@link startForward}). Removed on settle (success or
   * failure) so a subsequent call — retry included — starts fresh. */
  private readonly pendingStarts = new Map<number, Promise<ActivePortForward>>();
  private readonly openingForwardIds = new Set<string>();
  private readonly pendingStops = new Set<Promise<void>>();
  private readonly retiredTransportDisposals = new Set<Promise<void>>();
  private nativeTransport: NativeForwardGatewayTransport | undefined;
  private disposePromise: Promise<void> | undefined;
  /** Set by {@link dispose}; prevents an open command that is still pending
   * from publishing a listener after shutdown begins. */
  private disposed = false;

  constructor(private readonly options: RemotePortForwardGatewayOptions) {}

  /** The ONE forward allowlist backing discovery and creation (see
   * `portForward/forwardablePorts.ts`; `forwardablePorts` wins over the
   * legacy `candidatePorts` spelling). */
  private get forwardAllowlist(): readonly number[] {
    return (
      this.options.forwardablePorts ?? this.options.candidatePorts ?? DEFAULT_FORWARDABLE_PORTS
    );
  }

  async scanPorts(): Promise<DetectedPort[]> {
    if (this.disposed) {
      throw new RemoteHttpError(
        "gateway_disposed",
        "The port forward gateway has been disposed.",
        503,
      );
    }
    return scanPorts(
      this.forwardAllowlist,
      this.options.probeTimeoutMs ?? DEFAULT_PORT_PROBE_TIMEOUT_MS,
    );
  }

  /** Idempotent per `targetPort`: a second call for an already-forwarded port
   * returns the existing forward rather than opening a duplicate listener.
   * Concurrent calls for the same port share the single in-flight open (see
   * `pendingStarts`) so two listeners can never be raced into existence.
   * Refuses ports outside the forward allowlist with `port_not_forwardable`
   * (403) and the server's own port with `invalid_port`. Callers that serve
   * raw-TCP clients (the authenticated `POST /api/ports/forward` route) mint
   * the connect credential for the result via {@link mintConnectTicket}. */
  async startForward(targetPort: number): Promise<ActivePortForward> {
    this.validateTargetPort(targetPort);
    if (this.disposed) {
      throw new RemoteHttpError(
        "gateway_disposed",
        "The port forward gateway has been disposed.",
        503,
      );
    }
    const existing = [...this.forwards.values()].find((entry) => entry.targetPort === targetPort);
    if (existing) return toPublic(existing);

    const pending = this.pendingStarts.get(targetPort);
    if (pending) return pending;

    const maxForwards = this.options.maxForwards ?? DEFAULT_MAX_FORWARDS;
    // Count pending starts too: otherwise concurrent calls for *different*
    // ports could each pass this check before any of them finishes
    // registering, blowing past the cap.
    if (this.forwards.size + this.pendingStarts.size >= maxForwards) {
      throw new RemoteHttpError(
        "forward_limit_reached",
        `Cannot open more than ${maxForwards} port forwards at once.`,
        429,
      );
    }

    const startPromise = this.openForward(targetPort).finally(() => {
      this.pendingStarts.delete(targetPort);
    });
    this.pendingStarts.set(targetPort, startPromise);
    return startPromise;
  }

  /** Opens one native listener. hostd mirrors the target port when possible,
   * falls back to an ephemeral listener, and reports the loopback family the
   * successful bind shadows. */
  private async openForward(targetPort: number): Promise<ActivePortForward> {
    const id = randomUUID();
    let transport: NativeForwardGatewayTransport;
    let opened: { port: number; shadowedLoopback: LoopbackHost | null };
    try {
      transport = this.getNativeTransport();
      this.openingForwardIds.add(id);
      opened = await transport.open({
        id,
        host: this.options.bindHost,
        targetPort,
        authTimeoutMs: this.connectAuthTimeoutMs(),
      });
    } catch (error) {
      throw this.nativeError(error);
    } finally {
      this.openingForwardIds.delete(id);
    }

    // A helper can exit between writing the open reply and this continuation.
    // Never publish a stale listener after loss or disposal.
    if (this.disposed || this.nativeTransport !== transport || !transport.isAvailable) {
      await Promise.resolve()
        .then(() => transport.close(id))
        .catch(() => undefined);
      throw new RemoteHttpError(
        this.disposed ? "gateway_disposed" : "forward_gateway_unavailable",
        this.disposed
          ? "The port forward gateway has been disposed."
          : "The native port forward gateway is unavailable.",
        503,
      );
    }

    const lifetime = new AbortController();
    const pool = new NativeLoopbackPool(FORWARD_POOL_OPTIONS);
    const entry: ForwardEntry = {
      id,
      targetPort,
      listenPort: opened.port,
      createdAt: Date.now(),
      shadowedLoopback: opened.shadowedLoopback,
      transport,
      lifetime,
      pool,
    };
    this.forwards.set(id, entry);
    return toPublic(entry);
  }

  /** Closes a native listener and destroys its private native socket pool. Revocation
   * happens synchronously before waiting for the native close reply. */
  async stopForward(id: string): Promise<boolean> {
    const entry = this.forwards.get(id);
    if (!entry) return false;
    this.forwards.delete(id);
    this.clearConnectTickets(id);
    entry.lifetime.abort();
    entry.pool.destroy();
    const closing = Promise.resolve()
      .then(() => entry.transport.close(id))
      .catch((error: unknown) => {
        this.onNativeTransportLoss(entry.transport, this.asError(error));
      });
    this.pendingStops.add(closing);
    await closing;
    this.pendingStops.delete(closing);
    return true;
  }

  listForwards(): ActivePortForward[] {
    return [...this.forwards.values()].map(toPublic);
  }

  /** O(1) lookup of a single open forward by id (the map's own key), or `null`
   * if none is open — the hot-path check behind the `/api/ports/enter`
   * existence guard and `PortProxy.consumeEnterToken`, both of which only need
   * one forward, not the whole `listForwards()` snapshot. */
  getForward(id: string): ActivePortForward | null {
    const entry = this.forwards.get(id);
    return entry ? toPublic(entry) : null;
  }

  /**
   * Mints a per-forward connect ticket for an OPEN forward — the raw-TCP
   * counterpart of the browser enter token, and the credential a paired
   * client presents on a raw connection to the forward's listener. Called
   * by the authenticated `POST /api/ports/forward` route so the ticket is
   * minted at forward creation and returned in the forward result (throwing
   * for an unknown id).
   *
   * Tickets are opaque 32-byte base64url tokens bound to the exact forward
   * instance AND the minting session (V6 A.10): they are single-use, stopping
   * the forward destroys every ticket for it, and session revocation burns
   * remaining tickets for that session.
   */
  mintConnectTicket(forwardId: string, sessionId: string): string {
    if (this.disposed || !this.forwards.has(forwardId)) {
      throw new RemoteHttpError("forward_not_found", "Port forward not found.", 404);
    }
    this.pruneConnectTickets();
    const token = randomBytes(32).toString("base64url");
    this.connectTickets.set(token, {
      forwardId,
      sessionId,
      expiresAtMs: Date.now() + (this.options.connectTicketTtlMs ?? DEFAULT_CONNECT_TICKET_TTL_MS),
    });
    return token;
  }

  /** Burns every unused connect ticket minted for `sessionId` (V6 A.10). */
  revokeSessionTickets(sessionId: string): void {
    for (const [token, ticket] of this.connectTickets) {
      if (ticket.sessionId === sessionId) this.connectTickets.delete(token);
    }
  }

  /** Whether `credential` authorizes a raw connection to `forwardId`: a live
   * per-forward ticket for THIS forward instance, or — when a validator is
   * wired — the paired bearer token. */
  private async authorizeInboundConnect(forwardId: string, credential: string): Promise<boolean> {
    if (!credential) return false;
    this.pruneConnectTickets();
    const ticket = this.connectTickets.get(credential);
    if (
      ticket &&
      ticket.forwardId === forwardId &&
      ticket.expiresAtMs > Date.now() &&
      this.forwards.has(forwardId)
    ) {
      this.connectTickets.delete(credential);
      return true;
    }
    const authorize = this.options.authorizeConnectToken;
    if (!authorize) return false;
    try {
      return Boolean(await authorize(credential));
    } catch {
      // A validator signals rejection by throwing (e.g. the auth store's
      // `authenticateBearerToken`); a throw is a "no", never a crash.
      return false;
    }
  }

  private pruneConnectTickets(): void {
    const now = Date.now();
    for (const [token, ticket] of this.connectTickets) {
      if (ticket.expiresAtMs <= now) this.connectTickets.delete(token);
    }
  }

  private clearConnectTickets(forwardId: string): void {
    for (const [token, ticket] of this.connectTickets) {
      if (ticket.forwardId === forwardId) this.connectTickets.delete(token);
    }
  }

  private getNativeTransport(): NativeForwardGatewayTransport {
    if (this.nativeTransport?.isAvailable) return this.nativeTransport;
    let transport: NativeForwardGatewayTransport | undefined;
    const factory = this.options.nativeForwardGatewayFactory ?? createNativeForwardGateway;
    transport = factory({
      authorize: async (id, _nonce, credential) => {
        if (this.disposed) return false;
        const normalizedCredential = credential.trim().replace(/^Bearer\s+/i, "");
        const authorized = await this.authorizeInboundConnect(id, normalizedCredential);
        return (
          authorized &&
          !this.disposed &&
          (this.forwards.has(id) || this.openingForwardIds.has(id))
        );
      },
      onLoss: (error) => {
        if (transport) this.onNativeTransportLoss(transport, error);
      },
    });
    this.nativeTransport = transport.isAvailable ? transport : undefined;
    return transport;
  }

  /** Helper loss synchronously invalidates every forward it owned. */
  private onNativeTransportLoss(
    transport: NativeForwardGatewayTransport,
    _error: Error,
  ): void {
    if (this.nativeTransport !== transport) return;
    this.nativeTransport = undefined;
    this.connectTickets.clear();
    for (const [id, entry] of this.forwards) {
      this.forwards.delete(id);
      entry.lifetime.abort();
      entry.pool.destroy();
    }
    const disposal = Promise.resolve()
      .then(() => transport.dispose())
      .catch(() => undefined);
    this.retiredTransportDisposals.add(disposal);
    void disposal.then(() => this.retiredTransportDisposals.delete(disposal));
  }

  private connectAuthTimeoutMs(): number {
    const configured = this.options.connectAuthTimeoutMs ?? DEFAULT_CONNECT_AUTH_TIMEOUT_MS;
    if (!Number.isFinite(configured) || configured <= 0) return DEFAULT_CONNECT_AUTH_TIMEOUT_MS;
    return Math.min(MAX_CONNECT_AUTH_TIMEOUT_MS, Math.max(1, Math.floor(configured)));
  }

  private nativeError(error: unknown): RemoteHttpError {
    if (error instanceof RemoteHttpError) return error;
    return new RemoteHttpError(
      "forward_gateway_unavailable",
      error instanceof Error ? error.message : "The native port forward gateway failed.",
      503,
    );
  }

  private asError(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error));
  }

  /** The hot path behind proxy session resolution (`PortProxy.resolveSession`):
   * resolves to the exact open forward instance — revocation signal and
   * private native pool — or `null` once stopped/disposed: a stopped forward's port
   * can be re-forwarded, and its stale sessions must never reach the new
   * occupant. Allocates only the handle; the controller and agent live on the
   * entry. */
  acquireForwardLifetime(forwardId: string): ForwardLifetime | null {
    const entry = this.forwards.get(forwardId);
    if (!entry) return null;
    return {
      forwardId: entry.id,
      targetPort: entry.targetPort,
      signal: entry.lifetime.signal,
      pool: entry.pool,
      shadowedLoopback: entry.shadowedLoopback,
    };
  }

  /** Close all listeners, then join pending starts, closes and the helper. */
  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposed = true;
    this.connectTickets.clear();
    const entries = [...this.forwards.values()];
    this.forwards.clear();
    for (const entry of entries) {
      entry.lifetime.abort();
      entry.pool.destroy();
    }
    const transport = this.nativeTransport;
    const closes = entries.map((entry) => {
      const closing = Promise.resolve()
        .then(() => entry.transport.close(entry.id))
        .catch(() => undefined);
      this.pendingStops.add(closing);
      void closing.finally(() => this.pendingStops.delete(closing));
      return closing;
    });
    this.disposePromise = (async () => {
      await Promise.allSettled([
        ...this.pendingStarts.values(),
        ...closes,
        ...this.pendingStops,
      ]);
      await Promise.allSettled([...this.retiredTransportDisposals]);
      if (transport) await transport.dispose();
      if (this.nativeTransport === transport) this.nativeTransport = undefined;
    })();
    return this.disposePromise;
  }

  /** The forward-creation gate: an in-range port inside the SAME allowlist
   * the discovery scan uses (see `portForward/forwardablePorts.ts`), never
   * the remote-access server's own port. */
  private validateTargetPort(targetPort: number): void {
    if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
      throw new RemoteHttpError("invalid_port", "targetPort must be between 1 and 65535.", 400);
    }
    if (this.options.remoteAccessPort && targetPort === this.options.remoteAccessPort) {
      throw new RemoteHttpError(
        "invalid_port",
        "Cannot forward the remote access server's own port.",
        400,
      );
    }
    if (
      !isForwardableTargetPort(targetPort, {
        forwardablePorts: this.forwardAllowlist,
        ...(this.options.remoteAccessPort
          ? { remoteAccessPort: this.options.remoteAccessPort }
          : {}),
      })
    ) {
      throw new RemoteHttpError(
        "port_not_forwardable",
        `Port ${targetPort} is not on this host's forwardable-port allowlist.`,
        403,
      );
    }
  }
}
