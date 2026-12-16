import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { tryResolveHostdBinary } from "@/shared/native/hostdBinary";
import {
  DEVICE_PREVIEW_MAX_BUFFER_BYTES,
  DEVICE_PREVIEW_MAX_PACKET_BYTES,
} from "@/shared/devicePreview";

const HELLO_TIMEOUT_MS = 30_000;
const CLOSE_TIMEOUT_MS = 1_000;
const MAX_FRAME_BYTES = DEVICE_PREVIEW_MAX_PACKET_BYTES + 1;
const OPEN = 1;
const CLOSED = 3;
type SafeFailure =
  | "connect-failed"
  | "handshake-failed"
  | "timeout"
  | "closed"
  | "invalid-request"
  | "invalid-frame";

type SpawnedProcess = ChildProcessWithoutNullStreams;
type SpawnProcess = (binary: string, args: readonly string[]) => SpawnedProcess;

/** Bounded raw-frame bridge to hostd's trusted device-preview WebSocket client. */
export class DevicePreviewUpstream extends EventEmitter {
  private child: SpawnedProcess | undefined;
  private state = 0;
  private readonly outputChunks: Buffer[] = [];
  private outputQueuedBytes = 0;
  private outputChunkOffset = 0;
  private frameHeader = Buffer.alloc(4);
  private frameHeaderBytes = 0;
  private currentFrame: Buffer | undefined;
  private currentFrameBytes = 0;
  private paused = false;
  private readyTimer: ReturnType<typeof setTimeout> | undefined;
  private closeTimer: ReturnType<typeof setTimeout> | undefined;
  private terminal = false;
  private closeEmitted = false;
  private pendingClosePayload: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  private gracefulClose: Promise<void> | undefined;

  constructor(
    url: string,
    token: string,
    private readonly spawnProcess: SpawnProcess = (binary, args) =>
      spawn(binary, [...args], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        shell: false,
      }),
  ) {
    super();
    const binary = tryResolveHostdBinary();
    if (!binary) {
      queueMicrotask(() => this.fail("connect-failed"));
      return;
    }
    try {
      const child = this.spawnProcess(binary, ["--device-preview-stdio"]);
      this.child = child;
      child.stderr.resume();
      child.stdout.on("data", this.onStdout);
      child.stdin.on("error", this.onChildError);
      child.once("error", this.onChildError);
      child.once("close", this.onChildClose);
      this.readyTimer = setTimeout(() => this.fail("timeout"), HELLO_TIMEOUT_MS);
      this.readyTimer.unref?.();
      const request = Buffer.from(
        JSON.stringify({ url, token, timeoutMs: HELLO_TIMEOUT_MS }),
        "utf8",
      );
      if (request.length > 8 * 1024) {
        queueMicrotask(() => this.fail("invalid-request"));
        return;
      }
      const header = Buffer.allocUnsafe(4);
      header.writeUInt32BE(request.length);
      child.stdin.write(Buffer.concat([header, request]), (error) => {
        if (error) this.fail("connect-failed");
      });
    } catch {
      queueMicrotask(() => this.fail("connect-failed"));
    }
  }

  get readyState(): number {
    return this.state;
  }

  get bufferedAmount(): number {
    return this.child?.stdin.writableLength ?? 0;
  }

  pause(): void {
    this.paused = true;
    this.child?.stdout.pause();
  }

  resume(): void {
    if (this.terminal) return;
    this.paused = false;
    this.drainFrames();
    if (!this.paused) this.child?.stdout.resume();
  }

  send(
    data: Buffer | string,
    options: { binary?: boolean },
    callback?: (error?: Error | null) => void,
  ): void {
    const child = this.child;
    if (
      this.terminal ||
      this.state !== OPEN ||
      !child ||
      child.stdin.destroyed ||
      !child.stdin.writable
    ) {
      callback?.(new Error("device preview upstream is closed"));
      return;
    }
    const payload = typeof data === "string" ? Buffer.from(data, "utf8") : data;
    const kind = options.binary ? 1 : 0;
    if (payload.length < 1 || payload.length > DEVICE_PREVIEW_MAX_PACKET_BYTES) {
      callback?.(new Error("device preview frame exceeds limit"));
      return;
    }
    this.writeFrame(kind, payload, callback ? (error) => callback(error ?? undefined) : undefined);
  }

  terminate(): void {
    if (this.gracefulClose) return;
    this.gracefulClose = new Promise<void>((resolve) => {
      const child = this.child;
      if (!child) {
        resolve();
        return;
      }
      const finish = () => {
        if (this.closeTimer) clearTimeout(this.closeTimer);
        this.closeTimer = undefined;
        resolve();
      };
      child.once("close", finish);
      if (child.stdin.destroyed || !child.stdin.writable) {
        child.kill();
      } else if (this.terminal || this.state !== OPEN) {
        child.stdin.end();
      } else {
        this.writeFrame(3, Buffer.alloc(0), () => child.stdin.end());
      }
      this.closeTimer = setTimeout(() => {
        if (!child.killed) child.kill();
      }, CLOSE_TIMEOUT_MS);
      this.closeTimer.unref?.();
    });
    void this.gracefulClose;
  }

  private readonly onStdout = (chunk: Buffer | Uint8Array | string): void => {
    if (this.terminal) return;
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (bytes.length) {
      this.outputChunks.push(bytes);
      this.outputQueuedBytes += bytes.length;
    }
    if (
      this.outputQueuedBytes + (this.currentFrame?.length ?? 0) >
      DEVICE_PREVIEW_MAX_BUFFER_BYTES
    ) {
      this.fail("invalid-frame");
      return;
    }
    this.drainFrames();
  };

  private drainFrames(): void {
    while (!this.paused && !this.terminal) {
      if (!this.currentFrame) {
        const copied = this.copyOutput(
          this.frameHeader,
          this.frameHeaderBytes,
          4 - this.frameHeaderBytes,
        );
        this.frameHeaderBytes += copied;
        if (this.frameHeaderBytes < 4) return;
        const length = this.frameHeader.readUInt32BE(0);
        this.frameHeader = Buffer.alloc(4);
        this.frameHeaderBytes = 0;
        if (length < 1 || length > MAX_FRAME_BYTES) {
          this.fail("invalid-frame");
          return;
        }
        this.currentFrame = Buffer.allocUnsafe(length);
        this.currentFrameBytes = 0;
      }
      const current = this.currentFrame!;
      const copied = this.copyOutput(
        current,
        this.currentFrameBytes,
        current.length - this.currentFrameBytes,
      );
      this.currentFrameBytes += copied;
      if (this.currentFrameBytes < current.length) return;
      this.currentFrame = undefined;
      this.currentFrameBytes = 0;
      const kind = current[0]!;
      if (!this.acceptFrame(kind, current.subarray(1))) return;
    }
  }

  private copyOutput(target: Buffer, targetOffset: number, limit: number): number {
    let copied = 0;
    while (copied < limit && this.outputChunks.length) {
      const chunk = this.outputChunks[0]!;
      const available = chunk.length - this.outputChunkOffset;
      const take = Math.min(available, limit - copied);
      chunk.copy(
        target,
        targetOffset + copied,
        this.outputChunkOffset,
        this.outputChunkOffset + take,
      );
      copied += take;
      this.outputChunkOffset += take;
      this.outputQueuedBytes -= take;
      if (this.outputChunkOffset === chunk.length) {
        this.outputChunks.shift();
        this.outputChunkOffset = 0;
      }
    }
    return copied;
  }

  private acceptFrame(kind: number, payload: Buffer): boolean {
    if (kind === 2) {
      if (payload.length || this.state !== 0) {
        this.fail("invalid-frame");
        return false;
      }
      this.state = OPEN;
      if (this.readyTimer) clearTimeout(this.readyTimer);
      this.readyTimer = undefined;
      this.emit("open");
      return true;
    }
    if (kind === 0 || kind === 1) {
      if (this.state !== OPEN || !payload.length) {
        this.fail("invalid-frame");
        return false;
      }
      this.emit("message", payload, kind === 1);
      return true;
    }
    if (kind === 3) {
      if (payload.length === 1 || payload.length > 125) {
        this.fail("invalid-frame");
        return false;
      }
      this.pendingClosePayload = payload;
      this.terminal = true;
      return false;
    }
    if (kind === 4) {
      const value = payload.toString("utf8");
      const safe: readonly SafeFailure[] = [
        "connect-failed",
        "handshake-failed",
        "timeout",
        "closed",
        "invalid-request",
        "invalid-frame",
      ];
      this.fail(safe.includes(value as SafeFailure) ? (value as SafeFailure) : "connect-failed");
      return false;
    }
    this.fail("invalid-frame");
    return false;
  }

  private writeFrame(
    kind: number,
    payload: Buffer,
    callback?: (error?: Error | null) => void,
  ): void {
    const child = this.child;
    if (!child || child.stdin.destroyed || !child.stdin.writable || (this.terminal && kind !== 3)) {
      callback?.(new Error("device preview transport is closed"));
      return;
    }
    const frame = Buffer.allocUnsafe(payload.length + 5);
    frame.writeUInt32BE(payload.length + 1, 0);
    frame[4] = kind;
    payload.copy(frame, 5);
    if (callback) child.stdin.write(frame, callback);
    else child.stdin.write(frame);
  }

  private readonly onChildError = (): void => this.fail("connect-failed");

  private readonly onChildClose = (): void => {
    if (!this.terminal) this.fail(this.state === OPEN ? "closed" : "handshake-failed");
    this.finishClose(this.pendingClosePayload);
  };

  private fail(code: SafeFailure): void {
    if (this.terminal) return;
    this.terminal = true;
    this.clearOutput();
    this.clearTimers();
    this.child?.kill();
    const error = new Error(`Device preview upstream ${code}.`);
    this.emit("error", error);
    if (!this.child) this.finishClose(Buffer.alloc(0));
  }

  private finishClose(payload: Buffer): void {
    if (this.closeEmitted) return;
    this.closeEmitted = true;
    this.terminal = true;
    this.clearOutput();
    this.clearTimers();
    this.state = CLOSED;
    this.emit("close", payload.length >= 2 ? payload.readUInt16BE(0) : 1000, payload.subarray(2));
  }

  private clearOutput(): void {
    this.outputChunks.length = 0;
    this.outputQueuedBytes = 0;
    this.outputChunkOffset = 0;
    this.frameHeaderBytes = 0;
    this.currentFrame = undefined;
    this.currentFrameBytes = 0;
  }

  private clearTimers(): void {
    if (this.readyTimer) clearTimeout(this.readyTimer);
    if (this.closeTimer) clearTimeout(this.closeTimer);
    this.readyTimer = undefined;
    this.closeTimer = undefined;
  }
}
