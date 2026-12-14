import { stopProviderTransport } from "@/shared/native/stopProviderTransport";
import {
  startProviderTransport,
  type NativeProviderMessage,
  type NativeTransportCapability,
  type ProviderTransportProcess,
} from "@/shared/native/providerTransportClient";

export const PI_TRANSPORT: NativeTransportCapability = {
  transportFlag: "--pi-transport",
  inputMode: "json-rpc",
};

export interface PiRpcResponse {
  success: boolean;
  data?: unknown;
  error?: string;
}

export type PiRpcEvent = Record<string, unknown>;
export type PiRpcEventHandler = (event: PiRpcEvent) => void;

export interface PiRpcSpawnSpec {
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
}

interface PendingRequest {
  resolve(response: PiRpcResponse): void;
  reject(error: Error): void;
}

/**
 * Minimal JSONL client for `pi --mode rpc`. Pi speaks newline-delimited JSON
 * over stdio: commands written to stdin (optionally with an `id`), responses
 * (`{ type: "response", id, success, data? }`) and asynchronous events streamed
 * on stdout. This client owns the subprocess lifecycle and request/response
 * correlation; the session layer maps events onto canonical runtime events.
 */
export class PiRpcClient {
  readonly spawnReady: Promise<void>;
  private readonly child: ProviderTransportProcess;
  private readonly exitPromise: Promise<void>;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly eventHandlers = new Set<PiRpcEventHandler>();
  private readonly exitHandlers = new Set<() => void>();
  private readonly stderrTail: string[] = [];
  private sequence = 0;
  private closed = false;
  private closePromise: Promise<void> | undefined;

  private constructor(child: ProviderTransportProcess, ready: Promise<void>) {
    this.child = child;
    this.spawnReady = ready.catch((error: unknown) => {
      throw new Error(
        `Pi RPC agent failed to start: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
    this.exitPromise = new Promise<void>((resolve) => {
      child.on("exit", () => resolve());
    });
    void this.exitPromise.then(() => this.handleClose());
    child.requestMessages.on("error", (error: Error) => this.abortPendingAndClose(error));
    child.messages.on("data", (message: NativeProviderMessage) => this.onMessage(message));
    child.stderr?.on("data", (chunk: Buffer | string) => {
      this.stderrTail.push(String(chunk));
      if (this.stderrTail.length > 20) this.stderrTail.shift();
    });
  }

  static async spawn(spec: PiRpcSpawnSpec): Promise<PiRpcClient> {
    const { child, ready } = await startProviderTransport(PI_TRANSPORT, {
      command: spec.command,
      args: spec.args,
      ...(spec.cwd ? { cwd: spec.cwd } : {}),
      env: { TERM: "xterm-256color", ...(spec.env ?? {}) },
    });
    return new PiRpcClient(child, ready);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get stderr(): string {
    return this.stderrTail.join("").trim();
  }

  onEvent(handler: PiRpcEventHandler): () => void {
    this.eventHandlers.add(handler);
    return () => {
      this.eventHandlers.delete(handler);
    };
  }

  onExit(handler: () => void): () => void {
    if (this.child.exitCode !== null || this.child.signalCode !== null) {
      handler();
      return () => undefined;
    }
    this.exitHandlers.add(handler);
    return () => {
      this.exitHandlers.delete(handler);
    };
  }

  /** Send a command and await its correlated response. */
  async request(command: string, params: Record<string, unknown> = {}): Promise<PiRpcResponse> {
    if (this.closed) throw new Error("Pi RPC session is closed.");
    await this.spawnReady;
    if (this.closed) throw new Error("Pi RPC session is closed.");
    const requestId = `pi-rpc-${++this.sequence}`;
    return new Promise<PiRpcResponse>((resolve, reject) => {
      this.pending.set(requestId, { resolve, reject });
      try {
        this.child.requestMessages.write({
          pi: "request",
          requestId,
          message: { type: command, ...params },
        });
      } catch (error) {
        this.pending.delete(requestId);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  /** Send an uncorrelated message while preserving provider-owned fields such as UI ids. */
  notify(message: Record<string, unknown>): void {
    if (this.closed) return;
    this.child.requestMessages.write({ pi: "send", message });
  }

  close(): Promise<void> {
    this.closed = true;
    this.closePromise ??= stopProviderTransport(this.child).catch((error: unknown) => {
      this.closePromise = undefined;
      throw error;
    });
    return this.closePromise;
  }

  private onMessage({ raw, classification }: NativeProviderMessage): void {
    if (!raw || typeof raw !== "object") {
      this.failProtocol("Native Pi transport emitted an invalid classified message.");
      return;
    }
    const message = raw as PiRpcEvent;
    if (classification === "response" && typeof message.id === "string") {
      const pending = this.pending.get(message.id);
      if (pending) {
        this.pending.delete(message.id);
        pending.resolve({
          success: message.success === true,
          ...(message.data !== undefined ? { data: message.data } : {}),
          ...(message.error !== undefined ? { error: String(message.error) } : {}),
        });
      }
      return;
    }
    for (const handler of this.eventHandlers) handler(message);
  }

  private abortPendingAndClose(error: Error): void {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    if (!this.closed) void this.close().catch(() => undefined);
  }

  private failProtocol(reason: string): void {
    this.abortPendingAndClose(new Error(reason));
  }

  private handleClose(): void {
    this.closed = true;
    for (const pending of this.pending.values()) {
      pending.reject(new Error("Pi RPC session closed."));
    }
    this.pending.clear();
    for (const handler of this.exitHandlers) handler();
    this.exitHandlers.clear();
  }
}
