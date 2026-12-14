import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { tryResolveHostdBinary } from "@/shared/native/hostdBinary";
import type { LoopbackHost } from "./portForward/loopback";

const MAX_REPLY_LINE_BYTES = 64 * 1024;
const OPEN_TIMEOUT_MS = 30_000;
const CLOSE_TIMEOUT_MS = 10_000;
const DISPOSE_GRACE_MS = 2_000;

export interface NativeForwardOpenRequest {
  readonly id: string;
  readonly host: string;
  readonly targetPort: number;
  readonly authTimeoutMs: number;
}

export interface NativeForwardOpenResult {
  readonly port: number;
  readonly shadowedLoopback: LoopbackHost | null;
}

export interface NativeForwardGatewayHandlers {
  readonly authorize: (id: string, nonce: string, credential: string) => Promise<boolean>;
  readonly onLoss: (error: Error) => void;
}

export interface NativeForwardGatewayTransport {
  readonly isAvailable: boolean;
  open(input: NativeForwardOpenRequest): Promise<NativeForwardOpenResult>;
  close(id: string): Promise<void>;
  admit(id: string, nonce: string, allowed: boolean): void;
  dispose(): Promise<void>;
}

/** Injection seam for deterministic transport-failure tests. */
export type NativeForwardGatewayFactory = (
  handlers: NativeForwardGatewayHandlers,
) => NativeForwardGatewayTransport;

interface PendingRequest {
  readonly operation: "open" | "close";
  readonly timer: ReturnType<typeof setTimeout>;
  readonly resolve: (value: NativeForwardOpenResult | void) => void;
  readonly reject: (error: Error) => void;
}

/** A lazy, line-oriented client for one native hostd forward gateway. */
export class NativeForwardGateway implements NativeForwardGatewayTransport {
  private child: ChildProcessWithoutNullStreams | undefined;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly decoder = new StringDecoder("utf8");
  private readonly processClosed: Promise<void>;
  private resolveProcessClosed!: () => void;
  private input = "";
  private stderrTail = "";
  private writeQueue: Promise<void> = Promise.resolve();
  private failure: Error | undefined;
  private disposed = false;
  private lossReported = false;
  private disposePromise: Promise<void> | undefined;

  constructor(private readonly handlers: NativeForwardGatewayHandlers) {
    this.processClosed = new Promise<void>((resolve) => {
      this.resolveProcessClosed = resolve;
    });
    const binary = tryResolveHostdBinary();
    if (!binary) {
      this.failure = new Error(
        "Missing native port-forward gateway. Rebuild or reinstall Poracode.",
      );
      return;
    }
    try {
      const child = spawn(binary, ["--forward-stdio"], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      this.child = child;
      child.stdout.on("data", this.onStdout);
      child.stderr.on("data", this.onStderr);
      child.stdin.on("error", this.onStdinError);
      child.once("error", this.onChildError);
      child.once("close", this.onChildClose);
    } catch (error) {
      this.fail(asError(error));
    }
  }

  get isAvailable(): boolean {
    return !this.failure && !this.disposed && Boolean(this.child);
  }

  open(input: NativeForwardOpenRequest): Promise<NativeForwardOpenResult> {
    return this.request("open", input.id, OPEN_TIMEOUT_MS, async () => {
      await this.send({ op: "open", ...input });
    }) as Promise<NativeForwardOpenResult>;
  }

  close(id: string): Promise<void> {
    if (this.failure || !this.child) return Promise.resolve();
    return this.request("close", id, CLOSE_TIMEOUT_MS, async () => {
      await this.send({ op: "close", id });
    }) as Promise<void>;
  }

  admit(id: string, nonce: string, allowed: boolean): void {
    void this.send({ op: "admit", id, nonce, allowed }).catch((error: unknown) => {
      if (!this.disposed) this.fail(asError(error));
    });
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposed = true;
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Native port-forward gateway disposed."));
      this.pending.delete(id);
    }
    this.disposePromise = this.shutdownChild();
    return this.disposePromise;
  }

  private async request(
    operation: "open" | "close",
    id: string,
    timeoutMs: number,
    send: () => Promise<void>,
  ): Promise<NativeForwardOpenResult | void> {
    if (this.failure) throw this.failure;
    if (this.disposed || !this.child)
      throw new Error("Native port-forward gateway is unavailable.");
    if (this.pending.has(id))
      throw new Error("A native forward request is already active for this id.");
    return await new Promise<NativeForwardOpenResult | void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.rejectPending(id, new Error(`Native port-forward ${operation} timed out.`));
        this.fail(new Error(`Native port-forward ${operation} timed out.`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { operation, timer, resolve, reject });
      void send().catch((error: unknown) => this.rejectPending(id, asError(error)));
    });
  }

  private send(command: Record<string, unknown>): Promise<void> {
    if (this.failure) return Promise.reject(this.failure);
    const child = this.child;
    if (this.disposed || !child || child.stdin.destroyed || !child.stdin.writable) {
      return Promise.reject(new Error("Native port-forward gateway stdin is closed."));
    }
    const line = `${JSON.stringify(command)}\n`;
    const write = this.writeQueue.then(
      () =>
        new Promise<void>((resolve, reject) => {
          child.stdin.write(line, (error?: Error | null) => (error ? reject(error) : resolve()));
        }),
    );
    this.writeQueue = write.catch(() => undefined);
    return write;
  }

  private onStdout = (chunk: Buffer): void => {
    if (this.failure) return;
    this.input += this.decoder.write(chunk);
    if (
      Buffer.byteLength(this.input, "utf8") > MAX_REPLY_LINE_BYTES &&
      !this.input.includes("\n")
    ) {
      this.fail(new Error("Native port-forward gateway reply exceeds its limit."));
      return;
    }
    for (;;) {
      const newline = this.input.indexOf("\n");
      if (newline < 0) break;
      const line = this.input.slice(0, newline);
      this.input = this.input.slice(newline + 1);
      if (Buffer.byteLength(line, "utf8") > MAX_REPLY_LINE_BYTES) {
        this.fail(new Error("Native port-forward gateway reply exceeds its limit."));
        return;
      }
      if (!line.trim()) continue;
      this.readReply(line);
      if (this.failure) return;
    }
    if (
      Buffer.byteLength(this.input, "utf8") > MAX_REPLY_LINE_BYTES &&
      !this.input.includes("\n")
    ) {
      this.fail(new Error("Native port-forward gateway reply exceeds its limit."));
    }
  };

  private onStderr = (chunk: Buffer): void => {
    this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-4096);
  };

  private onStdinError = (error: Error): void => {
    if (!this.disposed) this.fail(error);
  };

  private onChildError = (error: Error): void => {
    if (!this.disposed) this.fail(error);
  };

  private onChildClose = (code: number | null, signal: NodeJS.Signals | null): void => {
    this.resolveProcessClosed();
    if (!this.disposed && !this.failure) {
      this.fail(
        new Error(
          `Native port-forward gateway exited (${code ?? signal ?? "unknown"})${this.stderrTail ? `: ${this.stderrTail.trim()}` : ""}`,
        ),
      );
    }
  };

  private readReply(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      this.fail(new Error("Native port-forward gateway sent malformed JSON."));
      return;
    }
    if (!isRecord(parsed) || typeof parsed.op !== "string") {
      this.fail(new Error("Native port-forward gateway sent a malformed reply."));
      return;
    }
    if (parsed.op === "authorize") {
      if (
        typeof parsed.id !== "string" ||
        parsed.id.length > 64 ||
        typeof parsed.nonce !== "string" ||
        parsed.nonce.length === 0 ||
        parsed.nonce.length > 128 ||
        typeof parsed.credential !== "string" ||
        Buffer.byteLength(parsed.credential, "utf8") > 512
      ) {
        this.fail(new Error("Native port-forward gateway sent a malformed authorization request."));
        return;
      }
      void this.handlers
        .authorize(parsed.id, parsed.nonce, parsed.credential)
        .then((allowed) => this.admit(parsed.id as string, parsed.nonce as string, allowed))
        .catch(() => this.admit(parsed.id as string, parsed.nonce as string, false));
      return;
    }
    if (typeof parsed.id !== "string") {
      this.fail(new Error("Native port-forward gateway reply has no request id."));
      return;
    }
    const pending = this.pending.get(parsed.id);
    if (!pending) return; // Late reply for an already-cancelled command.
    if (parsed.op === "error") {
      const message =
        typeof parsed.message === "string"
          ? parsed.message.slice(0, 1024)
          : "Native forward operation failed.";
      this.rejectPending(parsed.id, new Error(message));
      return;
    }
    if (parsed.op === "opened" && pending.operation === "open") {
      if (
        !Number.isInteger(parsed.port) ||
        (parsed.port as number) < 1 ||
        (parsed.port as number) > 65535 ||
        (parsed.shadowedLoopback !== null &&
          parsed.shadowedLoopback !== "127.0.0.1" &&
          parsed.shadowedLoopback !== "::1")
      ) {
        this.fail(new Error("Native port-forward gateway returned an invalid open result."));
        return;
      }
      this.resolvePending(parsed.id, {
        port: parsed.port as number,
        shadowedLoopback: parsed.shadowedLoopback as LoopbackHost | null,
      });
      return;
    }
    if (parsed.op === "closed" && pending.operation === "close") {
      this.resolvePending(parsed.id, undefined);
      return;
    }
    this.fail(new Error("Native port-forward gateway replied to the wrong operation."));
  }

  private resolvePending(id: string, value: NativeForwardOpenResult | void): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    pending.resolve(value);
  }

  private rejectPending(id: string, error: Error): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    pending.reject(error);
  }

  private fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    for (const id of this.pending.keys()) this.rejectPending(id, error);
    if (!this.disposed && !this.lossReported) {
      this.lossReported = true;
      this.handlers.onLoss(error);
    }
  }

  private async shutdownChild(): Promise<void> {
    const child = this.child;
    if (!child) {
      this.resolveProcessClosed();
      return;
    }
    if (!child.stdin.destroyed && child.stdin.writable) child.stdin.end();
    if (await waitFor(this.processClosed, DISPOSE_GRACE_MS)) return;
    child.kill("SIGTERM");
    if (await waitFor(this.processClosed, DISPOSE_GRACE_MS)) return;
    child.kill("SIGKILL");
    await this.processClosed;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

async function waitFor(promise: Promise<void>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export const createNativeForwardGateway: NativeForwardGatewayFactory = (handlers) =>
  new NativeForwardGateway(handlers);
