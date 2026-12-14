import { Worker } from "node:worker_threads";

const workerSource = String.raw`
const { parentPort, workerData } = require("node:worker_threads");
const { spawn } = require("node:child_process");
const child = spawn(workerData.command, workerData.args, {
  stdio: ["pipe", "pipe", "ignore"], windowsHide: true
});
const dead = new Int32Array(workerData.dead);
let pending;
let stopped = false;
let frameHeader = Buffer.alloc(4);
let headerBytes = 0;
let body;
let bodyBytes = 0;

function settle(status, response) {
  if (!pending) return;
  const request = pending;
  pending = undefined;
  if (response) {
    const target = Buffer.from(request.response, 8);
    if (response.length > target.length) {
      Atomics.store(new Int32Array(request.response, 0, 1), 0, -2);
      Atomics.notify(new Int32Array(request.response, 0, 1), 0);
      return;
    }
    response.copy(target);
    new DataView(request.response).setUint32(4, response.length, true);
  }
  Atomics.store(new Int32Array(request.response, 0, 1), 0, status);
  Atomics.notify(new Int32Array(request.response, 0, 1), 0);
}
function stop() {
  if (stopped) return;
  stopped = true;
  Atomics.store(dead, 0, 1);
  settle(-1);
  child.stdin.destroy();
  child.stdout.destroy();
  if (child.exitCode === null && child.signalCode === null) child.kill();
  parentPort.close();
}
child.on("error", stop);
child.stdin.on("error", stop);
child.stdout.on("error", stop);
child.on("close", stop);
parentPort.on("close", stop);
parentPort.on("message", request => {
  if (request?.dispose === true) return stop();
  if (pending || stopped) return stop();
  pending = request;
  const frame = Buffer.from(request.frame);
  if (frame.length < 5 || frame.length > workerData.maxFrame + 4 || frame.readUInt32BE(0) !== frame.length - 4) return settle(-2);
  child.stdin.write(frame);
});
child.stdout.on("data", chunk => {
  if (!pending || stopped) return stop();
  let offset = 0;
  if (!body) {
    const copied = chunk.copy(frameHeader, headerBytes, offset, offset + 4 - headerBytes);
    headerBytes += copied;
    offset += copied;
    if (headerBytes < 4) return;
    const length = frameHeader.readUInt32BE();
    if (length === 0 || length > workerData.maxFrame) return stop();
    body = Buffer.allocUnsafe(length);
    bodyBytes = 0;
  }
  const copied = Math.min(chunk.length - offset, body.length - bodyBytes);
  bodyBytes += chunk.copy(body, bodyBytes, offset, offset + copied);
  offset += copied;
  if (bodyBytes < body.length) return;
  if (offset !== chunk.length) return stop();
  const response = body;
  body = undefined;
  bodyBytes = 0;
  headerBytes = 0;
  settle(1, response);
});
`;

export const SYNC_FRAMED_MAX_FRAME_BYTES = 24 * 1024 * 1024;
const RESPONSE_HEADER_BYTES = 8;
const REQUEST_DEADLINE_MS = 5_000;

/** A bounded, synchronous request/reply channel over a native helper's framed stdio. */
export class SyncFramedWorker {
  private readonly worker: Worker;
  private readonly dead = new Int32Array(new SharedArrayBuffer(4));
  private serializing = false;
  private closed = false;

  constructor(
    command: string,
    args: readonly string[],
    readonly maxFrame = SYNC_FRAMED_MAX_FRAME_BYTES,
  ) {
    this.worker = new Worker(workerSource, {
      eval: true,
      execArgv: [],
      workerData: { command, args: [...args], dead: this.dead.buffer, maxFrame },
    });
    this.worker.on("error", () => Atomics.store(this.dead, 0, 1));
    this.worker.unref();
  }

  request(body: Uint8Array, maxResponseBytes = this.maxFrame): Buffer {
    if (this.closed || Atomics.load(this.dead, 0)) throw new Error("Native helper unavailable.");
    if (this.serializing) throw new Error("Native helper request already pending.");
    if (body.byteLength === 0 || body.byteLength > this.maxFrame)
      throw new Error("Native helper request exceeds its frame limit.");
    const frame = Buffer.allocUnsafe(4 + body.byteLength);
    frame.writeUInt32BE(body.byteLength, 0);
    Buffer.from(body.buffer, body.byteOffset, body.byteLength).copy(frame, 4);
    if (
      !Number.isSafeInteger(maxResponseBytes) ||
      maxResponseBytes < 1 ||
      maxResponseBytes > this.maxFrame
    )
      throw new Error("Invalid native helper response limit.");
    const response = new SharedArrayBuffer(RESPONSE_HEADER_BYTES + maxResponseBytes);
    const signal = new Int32Array(response, 0, 1);
    this.serializing = true;
    try {
      this.worker.postMessage({ frame, response });
      Atomics.wait(signal, 0, 0, REQUEST_DEADLINE_MS);
      const status = Atomics.load(signal, 0);
      if (status !== 1) {
        if (status !== -2) this.dispose();
        throw new Error(
          status === -2
            ? "Native helper rejected the frame."
            : "Native helper disconnected or timed out.",
        );
      }
      const length = new DataView(response).getUint32(4, true);
      if (length === 0 || length > maxResponseBytes) {
        this.dispose();
        throw new Error("Native helper returned an invalid frame.");
      }
      return Buffer.from(response, RESPONSE_HEADER_BYTES, length);
    } finally {
      this.serializing = false;
    }
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    this.worker.postMessage({ dispose: true });
    const termination = setTimeout(() => void this.worker.terminate(), 100);
    termination.unref?.();
  }
}
