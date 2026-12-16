import { WebSocket } from "ws";
import { webSocketSessionIdentityOf } from "./wsSessionIdentity";

export const DEFAULT_WEBSOCKET_HEARTBEAT_INTERVAL_MS = 30_000;

/**
 * Owns the server-side ping timer that prunes half-open remote sockets. The
 * orchestrator drives its lifecycle (start on listen, stop on dispose) while
 * this keeps the timer state and interval resolution local to the WS module.
 */
export class WebSocketHeartbeat {
  private timer: ReturnType<typeof setInterval> | null = null;
  private generation = 0;
  private nextSweepId = 0;
  private readonly sweeping = new Set<number>();

  constructor(
    private readonly deps: {
      readonly intervalMs: number | undefined;
      readonly clients: ReadonlyMap<WebSocket, unknown>;
      /**
       * B3: sends the sweep's liveness ping through the budgeted outbound
       * control-frame path. Required — a raw `ws.ping` here would reopen the
       * unaccounted protocol-frame bypass for a peer that never sends
       * application messages.
       */
      readonly sendPing: (ws: WebSocket) => void;
      /** B3: runs after each liveness sweep to audit aggregate queued-output
       * budgets (a frozen peer never triggers an admission point). */
      readonly onSweep?: () => void;
      /** The native host owns ping/pong liveness when configured. */
      readonly nativeSweep: (
        generation: number,
        sweepId: number,
      ) => Promise<{
        readonly ping: readonly string[];
        readonly terminate: readonly string[];
      }>;
    },
  ) {}

  private async sweep(generation: number): Promise<void> {
    if (generation !== this.generation || this.sweeping.has(generation)) return;
    this.sweeping.add(generation);
    const sweepId = ++this.nextSweepId;
    try {
      const state = await this.deps.nativeSweep(generation, sweepId);
      if (generation !== this.generation || this.timer === null) return;
      const pings = new Set(state.ping);
      const terminate = new Set(state.terminate);
      for (const client of this.deps.clients.keys()) {
        const connectionId = webSocketSessionIdentityOf(client)?.connectionId;
        if (!connectionId || terminate.has(connectionId) || client.readyState !== WebSocket.OPEN) {
          client.terminate();
        } else if (pings.has(connectionId)) {
          try {
            this.deps.sendPing(client);
          } catch {
            client.terminate();
          }
        }
      }
      this.deps.onSweep?.();
    } catch {
      if (generation !== this.generation || this.timer === null) return;
      // Native liveness state is authoritative. If it is unavailable, close
      // these sockets so they reconnect through a fresh authenticated owner.
      for (const client of this.deps.clients.keys()) client.terminate();
    } finally {
      this.sweeping.delete(generation);
    }
  }

  start(): void {
    if (this.timer) return;
    const intervalMs = this.deps.intervalMs ?? DEFAULT_WEBSOCKET_HEARTBEAT_INTERVAL_MS;
    if (intervalMs <= 0) return;
    const generation = ++this.generation;
    this.nextSweepId = 0;
    this.timer = setInterval(() => {
      void this.sweep(generation);
    }, intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
    this.generation++;
  }
}
