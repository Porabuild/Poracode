import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { tryResolveHostdBinary } from "@/shared/host/hostd/HostdClient";

const MAX_FRAME_BYTES = 16 * 1024;
const MAX_PENDING_REQUESTS = 128;
const CLOSE_GRACE_MS = 1_000;

interface PendingCall {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
}

interface ShellReply {
  readonly id: number;
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: string;
}

export interface NativeShellListenersOptions {
  /** Override the installed hostd resolver in isolated tests. */
  readonly binaryPath?: string;
  readonly maxFrameBytes?: number;
  readonly maxPendingRequests?: number;
  readonly closeGraceMs?: number;
}

/**
 * One main-process-owned hostd instance for shell listeners. It is deliberately
 * independent of the backend host and owns no profile or SQLite state.
 */
export class NativeShellListeners {
  private child: ChildProcessWithoutNullStreams | null = null;
  private startFlight: Promise<ChildProcessWithoutNullStreams> | null = null;
  private closeFlight: Promise<void> | null = null;
  private terminalError: Error | null = null;
  private closed = false;
  private nextId = 0;
  private carry = "";
  private readonly pending = new Map<number, PendingCall>();
  private exitPromise: Promise<void> = Promise.resolve();
  private readonly maxFrameBytes: number;
  private readonly maxPendingRequests: number;
  private readonly closeGraceMs: number;

  constructor(private readonly options: NativeShellListenersOptions = {}) {
    this.maxFrameBytes = options.maxFrameBytes ?? MAX_FRAME_BYTES;
    this.maxPendingRequests = options.maxPendingRequests ?? MAX_PENDING_REQUESTS;
    this.closeGraceMs = options.closeGraceMs ?? CLOSE_GRACE_MS;
  }

  private assertReady(): void {
    if (this.closed) throw new Error("Native shell listeners are closed.");
    if (this.terminalError) throw this.terminalError;
    if (this.pending.size >= this.maxPendingRequests) {
      throw new Error("Native shell listener request limit reached.");
    }
  }

  readonly invoke = async <T>(op: string, params: Record<string, unknown>): Promise<T> => {
    this.assertReady();
    if (typeof op !== "string" || op.length === 0 || op.length > 128) {
      throw new Error("Invalid native shell listener operation.");
    }
    const child = await this.start();
    this.assertReady();
    const id = this.allocateId();
    const line = JSON.stringify({ id, op, params }) + "\n";
    if (Buffer.byteLength(line, "utf8") > this.maxFrameBytes) {
      throw new Error("Native shell listener request exceeds its frame limit.");
    }
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
      });
      child.stdin.write(line, "utf8", (error) => {
        if (!error) return;
        this.fail(new Error(`Native shell listener write failed: ${error.message}`));
      });
    });
  };

  async close(): Promise<void> {
    if (this.closeFlight) return this.closeFlight;
    this.closed = true;
    this.rejectPending(new Error("Native shell listeners are closed."));
    this.closeFlight = this.closeProcess();
    return this.closeFlight;
  }

  private async start(): Promise<ChildProcessWithoutNullStreams> {
    if (this.terminalError) throw this.terminalError;
    if (this.child) return this.child;
    if (this.startFlight) return this.startFlight;
    const binaryPath = this.options.binaryPath ?? tryResolveHostdBinary("shell-listener");
    if (!binaryPath) {
      const error = new Error(
        "Could not resolve the poracode-hostd executable for shell listeners.",
      );
      this.terminalError = error;
      throw error;
    }

    this.startFlight = Promise.resolve()
      .then(() => {
        const child = spawn(binaryPath, ["--shell-listeners-v1"], {
          shell: false,
          windowsHide: true,
          detached: false,
          stdio: ["pipe", "pipe", "pipe"],
          env: process.env,
        });
        this.child = child;
        child.stdout.setEncoding("utf8");
        child.stderr.resume();
        child.stdout.on("data", (chunk: string) => this.read(chunk));
        child.stdout.on("error", (error) =>
          this.fail(new Error(`Native shell listener output failed: ${error.message}`)),
        );
        child.stdin.on("error", (error) =>
          this.fail(new Error(`Native shell listener input failed: ${error.message}`)),
        );
        child.on("error", (error) =>
          this.fail(new Error(`Failed to launch native shell listeners: ${error.message}`)),
        );
        child.on("exit", (code, signal) => {
          if (!this.closed && !this.terminalError) {
            this.fail(
              new Error(
                `Native shell listeners exited unexpectedly (code ${String(code)}, signal ${String(signal)}).`,
              ),
            );
          }
        });
        this.exitPromise = new Promise<void>((resolve) => child.once("close", () => resolve()));
        return child;
      })
      .catch((cause: unknown) => {
        const error = cause instanceof Error ? cause : new Error(String(cause));
        this.fail(error);
        throw error;
      })
      .finally(() => {
        this.startFlight = null;
      });
    return this.startFlight;
  }

  private allocateId(): number {
    if (this.nextId >= Number.MAX_SAFE_INTEGER) {
      const error = new Error("Native shell listener request id space exhausted.");
      this.fail(error);
      throw error;
    }
    this.nextId += 1;
    return this.nextId;
  }

  private read(chunk: string): void {
    this.carry += chunk;
    if (Buffer.byteLength(this.carry, "utf8") > this.maxFrameBytes && !this.carry.includes("\n")) {
      this.fail(new Error("Native shell listener response exceeds its frame limit."));
      return;
    }
    let newline = this.carry.indexOf("\n");
    while (newline !== -1) {
      const line = this.carry.slice(0, newline);
      this.carry = this.carry.slice(newline + 1);
      if (Buffer.byteLength(line, "utf8") > this.maxFrameBytes) {
        this.fail(new Error("Native shell listener response exceeds its frame limit."));
        return;
      }
      if (line.length > 0) {
        try {
          this.dispatch(JSON.parse(line) as unknown);
        } catch (cause) {
          this.fail(
            new Error(
              `Invalid native shell listener response: ${cause instanceof Error ? cause.message : String(cause)}`,
            ),
          );
          return;
        }
      }
      newline = this.carry.indexOf("\n");
    }
  }

  private dispatch(value: unknown): void {
    if (!isRecord(value) || !Number.isSafeInteger(value.id) || typeof value.ok !== "boolean") {
      throw new Error("response envelope is malformed");
    }
    const id = value.id as number;
    const pending = this.pending.get(id);
    if (!pending) throw new Error("response id does not match a pending request");
    const reply = value as unknown as ShellReply;
    if (reply.ok) {
      if (!("result" in value)) throw new Error("successful response is missing result");
      this.pending.delete(id);
      pending.resolve(reply.result);
      return;
    }
    if (typeof reply.error !== "string") throw new Error("failed response is missing error text");
    this.pending.delete(id);
    pending.reject(new Error(reply.error));
  }

  private fail(error: Error): void {
    if (this.terminalError || this.closed) return;
    this.terminalError = error;
    this.rejectPending(error);
    const child = this.child;
    if (child && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill();
      } catch {
        // The terminal transport error is already delivered to every caller.
      }
    }
  }

  private rejectPending(error: Error): void {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }

  private async closeProcess(): Promise<void> {
    const startup = this.startFlight;
    if (startup) await startup.catch(() => undefined);
    const child = this.child;
    if (!child) return;
    if (child.exitCode !== null || child.signalCode !== null) {
      await this.exitPromise;
      return;
    }
    try {
      child.stdin.end();
    } catch {
      // Continue to the bounded process join.
    }
    if (await this.waitForExit(this.closeGraceMs)) return;
    try {
      child.kill("SIGTERM");
    } catch {
      // The final join reports a process that could not be stopped.
    }
    if (await this.waitForExit(this.closeGraceMs)) return;
    try {
      child.kill("SIGKILL");
    } catch {
      // Wait once more and report failure if the process remains alive.
    }
    if (!(await this.waitForExit(this.closeGraceMs))) {
      throw new Error("Native shell listeners did not exit after shutdown escalation.");
    }
  }

  private async waitForExit(timeoutMs: number): Promise<boolean> {
    if (this.child && (this.child.exitCode !== null || this.child.signalCode !== null)) {
      await this.exitPromise;
      return true;
    }
    const exit = this.exitPromise.then(() => true as const);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    const result = await Promise.race([exit, timeout]);
    if (timer) clearTimeout(timer);
    return result;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
