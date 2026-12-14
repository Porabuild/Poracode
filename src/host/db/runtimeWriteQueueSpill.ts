import { tryResolveHostdBinary } from "@/shared/native/hostdBinary";
import {
  SyncFramedWorker,
  SYNC_FRAMED_MAX_FRAME_BYTES,
} from "@/shared/native/syncFramedWorker";

// Queue admission is synchronous. Shared native-helper transport runs on a
// dedicated worker so pipe IO can continue while the caller waits.
const REQUEST_HEADER_BYTES = 13;
const OP = { put: 1, get: 2, delete: 3, close: 4 } as const;

/** A parked prefix could not be read; this is not a failure of the main database. */
export class RuntimeScratchReadError extends Error {
  constructor(cause: unknown) {
    super("Unable to read parked runtime text.", { cause });
    this.name = "RuntimeScratchReadError";
  }
}

/**
 * Private anonymous SQLite store, released when its final row leaves or on reset.
 * Parked rows are bounded by the queue event-count limit times the maximum
 * single-event size (at most twice its estimated UTF-8 bytes for UTF-16 text,
 * plus SQLite overhead), not by command length.
 * FULL auto-vacuum returns pages as rows leave; a failed cleanup disables puts.
 */
export class RuntimeWriteQueueSpill {
  private readonly worker: SyncFramedWorker;
  private closed = false;
  private serial = 0;
  private readonly sizes = new Map<number, number>();
  private bytesValue = 0;
  private writable = true;

  get records(): number {
    return this.sizes.size;
  }
  get bytes(): number {
    return this.bytesValue;
  }

  constructor() {
    const command = tryResolveHostdBinary();
    if (!command) throw new Error("Missing native runtime scratch helper.");
    this.worker = new SyncFramedWorker(
      command,
      ["--queue-spill"],
      SYNC_FRAMED_MAX_FRAME_BYTES,
    );
  }

  private request(op: "get" | "put" | "delete" | "close", seq: number, text?: string): string {
    if (this.closed) throw new Error("Runtime scratch helper unavailable.");
    const bytes = op === "get" ? this.sizes.get(seq) : (text?.length ?? 0) * 2;
    if (
      !Number.isSafeInteger(seq) ||
      seq < 0 ||
      bytes === undefined ||
      bytes > SYNC_FRAMED_MAX_FRAME_BYTES - REQUEST_HEADER_BYTES
    )
      throw new Error("Invalid runtime scratch record size.");
    this.serial = (this.serial + 1) >>> 0;
    const payloadBytes = op === "put" ? bytes : 0;
    const request = Buffer.allocUnsafe(REQUEST_HEADER_BYTES + payloadBytes);
    request[0] = OP[op];
    request.writeUInt32BE(this.serial, 1);
    request.writeBigUInt64BE(BigInt(seq), 5);
    if (text) request.write(text, REQUEST_HEADER_BYTES, "utf16le");
    const reply = this.worker.request(request, op === "get" ? bytes + 5 : 5);
    if (reply[0] !== 0 || reply.readUInt32BE(1) !== this.serial) {
      if (reply[0] !== 0) throw new Error("Native runtime scratch operation failed.");
      this.worker.dispose();
      throw new Error("Native runtime scratch reply did not match its request.");
    }
    if (op === "get") {
      if (reply.length - 5 !== bytes) {
        this.worker.dispose();
        throw new Error("Native runtime scratch reply size mismatch.");
      }
      return reply.subarray(5).toString("utf16le");
    }
    if (reply.length !== 5) {
      this.worker.dispose();
      throw new Error("Unexpected native runtime scratch response payload.");
    }
    return "";
  }

  put(seq: number, text: string): void {
    if (!this.writable) throw new Error("Runtime scratch store is unavailable.");
    this.request("put", seq, text);
    const bytes = text.length * 2;
    this.bytesValue += bytes - (this.sizes.get(seq) ?? 0);
    this.sizes.set(seq, bytes);
  }

  get(seq: number): string {
    return this.request("get", seq);
  }

  delete(seq: number): void {
    const size = this.sizes.get(seq);
    if (size === undefined) return;
    try {
      this.request("delete", seq);
    } catch {
      // Do not turn optional cleanup into a main database failure. Avoid adding
      // more rows to a store whose physical cleanup is no longer reliable.
      this.writable = false;
    }
    this.sizes.delete(seq);
    this.bytesValue -= size;
  }

  close(): void {
    if (this.closed) return;
    try {
      this.request("close", 0);
    } catch {
      // Private scratch cleanup must never invalidate an already committed flush.
      this.worker.dispose();
    } finally {
      this.closed = true;
      this.worker.dispose();
    }
  }
}
