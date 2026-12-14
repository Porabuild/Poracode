import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { NativeHttpListener } from "@/supervisor/native/nativeHttpListener";
import {
  agentEventEnvelopeSchema,
  agentEventStateChangeSchema,
  type AgentEventDelivery,
  PROTOCOL_VERSION,
} from "@/shared/contracts/agentEvent";

/**
 * Receiver invoked for every accepted, version-compatible native event. The
 * supervisor's `ThreadSessionManager` registers a single receiver that
 * resolves the routing keys to a `SessionRuntime` and applies the state
 * change. The receiver should be cheap; long-running work must be deferred.
 */
export type HookEventReceiver = (event: AgentEventDelivery) => void;

export interface HookIngressBootInfo {
  /** Full URL plugins should POST to. Includes scheme, host, port, and path. */
  url: string;
  /** Bearer secret plugins must send as `Authorization: Bearer …`. */
  secret: string;
  /** Supervisor's max protocol version, exposed in `PORACODE_HOOK_PROTOCOL_VERSION`. */
  protocolVersion: number;
  /** TCP port the server bound to (after ephemeral fallback). */
  port: number;
}

export interface HookIngressOptions {
  /** Optional preferred port; falls back to `listen(0)` on `EADDRINUSE`. */
  preferredPort?: number;
  /** Receiver invoked once per accepted native event. */
  onEvent: HookEventReceiver;
  /** Logger hook for diagnostics — defaults to `console.warn` for failures. */
  onError?: (message: string, error?: unknown) => void;
}

const HOOK_PATH = "/v1/agent-event";
const MAX_BODY_BYTES = 64 * 1024;
const MAX_PENDING_HOOK_REQUESTS = 32;

export interface NativeHookAcceptResult {
  status: number;
  body: object;
  envelope?: unknown;
  change?: unknown;
}

export type NativeHookAccept = (body: string) => Promise<NativeHookAcceptResult>;

const nativeHookAcceptBindings: Array<{ id: symbol; accept: NativeHookAccept }> = [];

/** Bind the supervisor's managed native hook validator and dispatcher. */
export function bindNativeHookAccept(accept: NativeHookAccept): () => void {
  const binding = { id: Symbol("native-hook-accept"), accept };
  nativeHookAcceptBindings.push(binding);
  return () => {
    const index = nativeHookAcceptBindings.findIndex((entry) => entry.id === binding.id);
    if (index >= 0) nativeHookAcceptBindings.splice(index, 1);
  };
}

interface InternalState {
  listener: NativeHttpListener;
  ready: Promise<HookIngressBootInfo>;
  resolveReady: (info: HookIngressBootInfo) => void;
  rejectReady: (error: Error) => void;
  info?: HookIngressBootInfo;
  closed: boolean;
  started: boolean;
  pendingRequests: number;
  acceptTail: Promise<void>;
  startTask?: Promise<void>;
  disposeTask?: Promise<void>;
}

/**
 * Single localhost HTTP ingress shared across all agent threads in a
 * supervisor process. Created during supervisor boot; `listen()` is launched
 * as a background task so the Electron window is never blocked on it.
 *
 * Plugins authenticate with a per-run bearer secret. The server only binds
 * `127.0.0.1` so it cannot be reached over the network; the secret guards
 * against drive-by spoofing from other local processes.
 */
export class HookIngress {
  private readonly state: InternalState;
  private readonly secret: string;
  private readonly preferredPort: number | undefined;

  constructor(private readonly options: HookIngressOptions) {
    this.secret = randomBytes(32).toString("hex");
    this.preferredPort = options.preferredPort;

    let resolveReady!: (info: HookIngressBootInfo) => void;
    let rejectReady!: (error: Error) => void;
    const ready = new Promise<HookIngressBootInfo>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });

    const server = createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    server.on("error", (error) => {
      this.options.onError?.(`hook ingress server error`, error);
    });

    // Suppress unhandled-rejection noise when the consumer disposes the
    // ingress without ever awaiting `ready` (e.g. tests). The rejection is
    // still observable via `.ready` for code that opted in.
    ready.catch(() => undefined);

    this.state = {
      listener: new NativeHttpListener(server),
      ready,
      resolveReady,
      rejectReady,
      closed: false,
      started: false,
      pendingRequests: 0,
      acceptTail: Promise.resolve(),
    };
  }

  /** Promise resolved once the server has bound a port. */
  get ready(): Promise<HookIngressBootInfo> {
    return this.state.ready;
  }

  /** Synchronous accessor for the boot info — returns undefined before bind. */
  get info(): HookIngressBootInfo | undefined {
    return this.state.info;
  }

  /**
   * Synchronously expose the bearer secret. Available immediately after
   * construction (before `start()` resolves) so other components that share
   * the secret — e.g. the in-WSL hook bridge — can be configured without
   * awaiting the listener boot.
   */
  getSecret(): string {
    return this.secret;
  }

  /**
   * Synchronously expose the protocol version this ingress accepts. Used by
   * the WSL hook bridge to advertise its compatible window.
   */
  getProtocolVersion(): number {
    return PROTOCOL_VERSION;
  }

  /**
   * Begin listening as a background task. Returns synchronously so the
   * supervisor boot path is non-blocking; await `ready` only when a thread
   * spawn actually needs the URL.
   */
  start(): void {
    if (this.state.started || this.state.closed) return;
    this.state.started = true;
    this.state.startTask = this.bindListener();
  }

  private async bindListener(): Promise<void> {
    const preferredPort = this.preferredPort;
    try {
      let port: number;
      try {
        port = await this.state.listener.listen(preferredPort ?? 0, "127.0.0.1");
      } catch (error) {
        if (this.state.closed) return;
        const code = (error as NodeJS.ErrnoException).code;
        if (preferredPort === undefined || code !== "EADDRINUSE") throw error;
        this.options.onError?.(
          `hook ingress port ${preferredPort} in use; falling back to ephemeral port`,
        );
        port = await this.state.listener.listen(0, "127.0.0.1");
      }
      if (this.state.closed) {
        await this.state.listener.close();
        return;
      }
      const info: HookIngressBootInfo = {
        url: `http://127.0.0.1:${port}${HOOK_PATH}`,
        secret: this.secret,
        protocolVersion: PROTOCOL_VERSION,
        port,
      };
      this.state.info = info;
      this.state.resolveReady(info);
    } catch (error) {
      if (!this.state.closed) {
        this.state.rejectReady(error instanceof Error ? error : new Error(String(error)));
      }
    }
  }

  /** Stop listening and reject the ready promise if it was still pending. */
  async dispose(): Promise<void> {
    if (this.state.disposeTask) return this.state.disposeTask;
    if (this.state.closed) return;
    this.state.closed = true;
    if (this.state.started && !this.state.info) {
      this.state.rejectReady(new Error("hook ingress disposed before listen completed"));
    }
    this.state.disposeTask = (async () => {
      await this.state.listener.close();
      await this.state.startTask?.catch(() => undefined);
    })();
    return this.state.disposeTask;
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== "POST") {
      this.respond(res, 405, { error: "method_not_allowed" });
      return;
    }
    const url = req.url ?? "";
    if (!url.startsWith(HOOK_PATH)) {
      this.respond(res, 404, { error: "not_found" });
      return;
    }

    const auth = req.headers["authorization"];
    if (typeof auth !== "string" || auth !== `Bearer ${this.secret}`) {
      this.respond(res, 401, { error: "unauthorized" });
      return;
    }

    if (this.state.pendingRequests >= MAX_PENDING_HOOK_REQUESTS) {
      this.respond(res, 503, { error: "busy" });
      req.resume();
      return;
    }
    this.state.pendingRequests += 1;
    try {
      await this.handleAuthorizedRequest(req, res);
    } finally {
      this.state.pendingRequests -= 1;
    }
  }

  private async handleAuthorizedRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body: string;
    try {
      body = await this.readBody(req);
    } catch (error) {
      // 413 must be sent BEFORE we tear down the connection, otherwise the
      // client (e.g. plugin forwarder) sees `ECONNRESET` instead of a real
      // HTTP error and retries forever.
      this.respond(res, 413, { error: "payload_too_large" });
      this.options.onError?.(
        "hook ingress: rejected oversized payload",
        error instanceof Error ? error.message : error,
      );
      return;
    }

    const accept = nativeHookAcceptBindings.at(-1)?.accept;
    if (!accept) {
      this.respond(res, 503, { error: "native_host_unavailable" });
      this.options.onError?.("hook ingress: native host accept is unavailable");
      return;
    }

    await this.acceptInOrder(accept, body, res);
  }

  private acceptInOrder(
    accept: NativeHookAccept,
    body: string,
    res: ServerResponse,
  ): Promise<void> {
    const task = this.state.acceptTail.then(async () => {
      if (this.state.closed) return;
      try {
        const result = await accept(body);
        if (this.state.closed) return;
        const delivery =
          result.envelope === undefined
            ? undefined
            : (() => {
                const envelope = agentEventEnvelopeSchema.safeParse(result.envelope);
                const change = agentEventStateChangeSchema.nullable().safeParse(result.change);
                if (!envelope.success || !change.success) {
                  throw new Error("native host returned an invalid hook event");
                }
                return {
                  envelope: envelope.data,
                  change: change.data,
                } satisfies AgentEventDelivery;
              })();
        if (
          !Number.isInteger(result.status) ||
          result.status < 100 ||
          result.status > 599 ||
          !result.body ||
          typeof result.body !== "object" ||
          Array.isArray(result.body)
        ) {
          throw new Error("native host returned an invalid hook response");
        }
        const accepted = result.status === 200 || result.status === 202;
        if (accepted !== (delivery !== undefined)) {
          throw new Error("native host returned an inconsistent hook acceptance");
        }
        this.respond(res, result.status, result.body);
        if (delivery) this.notifyReceiver(delivery);
      } catch (error) {
        if (this.state.closed) return;
        this.respond(res, 503, { error: "native_host_unavailable" });
        this.options.onError?.("hook ingress: native host accept failed", error);
      }
    });
    const settled = task.then(
      () => undefined,
      () => undefined,
    );
    this.state.acceptTail = settled;
    return settled;
  }

  private notifyReceiver(event: AgentEventDelivery): void {
    try {
      this.options.onEvent(event);
    } catch (error) {
      this.options.onError?.("hook ingress: receiver threw", error);
    }
  }

  private respond(res: ServerResponse, status: number, body: object): void {
    if (res.writableEnded || res.destroyed) return;
    res.statusCode = status;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(body));
  }

  private readBody(req: IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
      let total = 0;
      let oversized = false;
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (oversized) return;
        if (total > MAX_BODY_BYTES) {
          // Stop accumulating but keep draining the socket so the client
          // sends `end` and we can write a clean 413 back. Destroying mid-
          // stream would surface as `ECONNRESET` to the plugin instead.
          oversized = true;
          chunks.length = 0;
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => {
        if (oversized) {
          reject(new Error(`payload exceeds ${MAX_BODY_BYTES} bytes`));
          return;
        }
        resolve(Buffer.concat(chunks).toString("utf8"));
      });
      req.on("error", reject);
    });
  }
}
