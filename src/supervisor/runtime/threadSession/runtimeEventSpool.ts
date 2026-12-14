import type { RuntimeEvent } from "@/shared/contracts";
import {
  captureRuntimePayloadOrigin,
  serializeRuntimePayloadOrigins,
} from "@/shared/runtimePayloadOriginProtocol";
import { tryResolveHostdBinary } from "@/shared/native/hostdBinary";
import { SyncFramedWorker, SYNC_FRAMED_MAX_FRAME_BYTES } from "@/shared/native/syncFramedWorker";

const REQUEST_HEADER_BYTES = 13;
const OP_EVENT_GET = 6;
const OP_EVENT_DELETE = 7;
const OP_EVENT_PUT_BATCH = 8;
const OP_CLOSE = 4;
const NO_ORIGIN = 0xffff_ffff;
const MAX_APPEND_BATCH_RECORDS = 8_192;
const MAX_APPEND_BATCH_ESTIMATED_BYTES = 16 * 1024 * 1024;
const MAX_ERROR_REPLY_BYTES = 4 * 1024;

interface StoredEventMetadata {
  payloadBytes: number;
  originLength: number | null;
  estimatedBytes: number;
}

export type RuntimeEventSpoolRequestInterceptor = (
  frame: Buffer,
  maxResponseBytes: number,
  send: () => Buffer,
) => Buffer;

class RuntimeEventSpoolRequestError extends Error {
  constructor(
    message: string,
    readonly commitUncertain: boolean,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/** A private FIFO backed by the hostd-owned anonymous SQLite scratch store. */
export class RuntimeEventSpool {
  private readonly worker: SyncFramedWorker;
  private readonly interceptRequest: RuntimeEventSpoolRequestInterceptor | undefined;
  private serial = 0;
  private sequence = 0;
  private readAfter = 0;
  private closed = false;
  private readonly storedBySequence = new Map<number, StoredEventMetadata>();
  records = 0;
  bytes = 0;

  constructor(options: { interceptRequest?: RuntimeEventSpoolRequestInterceptor } = {}) {
    const command = tryResolveHostdBinary();
    if (!command) throw new Error("Missing native runtime scratch helper.");
    this.worker = new SyncFramedWorker(command, ["--queue-spill"], SYNC_FRAMED_MAX_FRAME_BYTES);
    this.interceptRequest = options.interceptRequest;
  }

  append(threadId: string, event: RuntimeEvent, bytes: number): void {
    this.appendBatch([{ threadId, event, bytes }]);
  }

  appendBatch(
    records: readonly { threadId: string; event: RuntimeEvent; bytes: number }[],
  ): void {
    if (records.length === 0) return;
    if (records.length > MAX_APPEND_BATCH_RECORDS)
      throw new Error("Runtime event spill batch exceeds its record limit.");
    const prepared: Array<{
      eventBytes: Buffer;
      originBytes?: Buffer;
      estimatedBytes: number;
    }> = [];
    let payloadLength = 4;
    let estimatedBytes = 0;
    for (const { threadId, event, bytes } of records) {
      if (!Number.isSafeInteger(bytes) || bytes < 0)
        throw new Error("Invalid runtime event byte count.");
      estimatedBytes += bytes;
      if (estimatedBytes > MAX_APPEND_BATCH_ESTIMATED_BYTES)
        throw new Error("Runtime event spill batch exceeds its byte limit.");
      const envelope = serializeRuntimePayloadOrigins(
        { type: "thread-runtime-event", threadId, event },
        "spool",
      ) as {
        event: RuntimeEvent;
        runtimePayloadOrigins?: { entries: Array<[number, number, string]> };
      };
      const serialized = JSON.stringify(envelope.event);
      if (typeof serialized !== "string") throw new Error("Runtime event cannot be serialized.");
      const eventBytes = Buffer.from(serialized, "utf8");
      const origin = envelope.runtimePayloadOrigins?.entries[0]?.[2];
      const originBytes = origin === undefined ? undefined : Buffer.from(origin, "utf8");
      payloadLength += 16 + (originBytes?.length ?? 0) + eventBytes.length;
      if (payloadLength > SYNC_FRAMED_MAX_FRAME_BYTES - REQUEST_HEADER_BYTES)
        throw new Error("Runtime event exceeds the spill frame limit.");
      prepared.push({ eventBytes, ...(originBytes ? { originBytes } : {}), estimatedBytes: bytes });
    }
    if (!Number.isSafeInteger(this.bytes + estimatedBytes))
      throw new Error("Runtime event spool byte count overflow.");
    const startSequence = this.sequence + 1;
    if (!Number.isSafeInteger(startSequence + records.length - 1))
      throw new Error("Runtime event spool sequence exhausted.");
    const payload = Buffer.allocUnsafe(payloadLength);
    payload.writeUInt32BE(records.length, 0);
    let offset = 4;
    for (const record of prepared) {
      payload.writeBigUInt64BE(BigInt(record.estimatedBytes), offset);
      payload.writeUInt32BE(record.originBytes?.length ?? NO_ORIGIN, offset + 8);
      payload.writeUInt32BE(record.eventBytes.length, offset + 12);
      offset += 16;
      if (record.originBytes) {
        record.originBytes.copy(payload, offset);
        offset += record.originBytes.length;
      }
      record.eventBytes.copy(payload, offset);
      offset += record.eventBytes.length;
    }
    try {
      this.request(OP_EVENT_PUT_BATCH, startSequence, payload, 0);
    } catch (error) {
      // A framed error reply confirms the transaction was rejected, so keep
      // the previously committed prefix readable. A timeout or malformed
      // reply is uncertain; retire that helper and never retry the batch.
      if (!(error instanceof RuntimeEventSpoolRequestError) || error.commitUncertain) {
        this.closed = true;
        this.worker.dispose();
      }
      throw error;
    }
    for (const [index, record] of prepared.entries()) {
      this.storedBySequence.set(startSequence + index, {
        payloadBytes: (record.originBytes?.length ?? 0) + record.eventBytes.length,
        originLength: record.originBytes?.length ?? null,
        estimatedBytes: record.estimatedBytes,
      });
    }
    this.sequence = startSequence + records.length - 1;
    this.records += records.length;
    this.bytes += estimatedBytes;
  }

  nextBytes(): number {
    const metadata = this.storedBySequence.get(this.firstStoredSequence());
    if (!metadata) throw this.invalidReply();
    return metadata.estimatedBytes;
  }

  peek(): { event: RuntimeEvent; bytes: number } {
    const firstSequence = this.firstStoredSequence();
    const metadata = this.storedBySequence.get(firstSequence);
    if (!metadata) throw this.invalidReply();
    const { payload } = this.request(
      OP_EVENT_GET,
      this.readAfter,
      Buffer.alloc(0),
      20 + metadata.payloadBytes,
    );
    if (payload.length !== 20 + metadata.payloadBytes) throw this.invalidReply();
    const nextSeq = Number(payload.readBigUInt64BE(0));
    const bytes = Number(payload.readBigUInt64BE(8));
    if (
      !Number.isSafeInteger(nextSeq) ||
      nextSeq !== firstSequence ||
      !Number.isSafeInteger(bytes) ||
      bytes !== metadata.estimatedBytes
    )
      throw this.invalidReply();
    const originLength = payload.readUInt32BE(16);
    if (
      (metadata.originLength === null && originLength !== NO_ORIGIN) ||
      (metadata.originLength !== null && originLength !== metadata.originLength)
    )
      throw this.invalidReply();
    let offset = 20;
    let origin: string | undefined;
    if (originLength !== NO_ORIGIN) {
      if (originLength > payload.length - offset) throw this.invalidReply();
      origin = payload.subarray(offset, offset + originLength).toString("utf8");
      offset += originLength;
    }
    let event: RuntimeEvent;
    try {
      event = JSON.parse(payload.subarray(offset).toString("utf8")) as RuntimeEvent;
    } catch (error) {
      throw new Error("Invalid event in runtime event spool.", { cause: error });
    }
    if (!event || typeof event !== "object") throw this.invalidReply();
    return { event: origin ? captureRuntimePayloadOrigin(event, origin) : event, bytes };
  }

  /** Commit delivery even when SQLite cannot reclaim the delivered row. */
  consume(): unknown {
    const seq = this.firstStoredSequence();
    const metadata = this.storedBySequence.get(seq);
    if (!metadata) throw this.invalidReply();
    this.records -= 1;
    this.bytes -= metadata.estimatedBytes;
    try {
      this.request(OP_EVENT_DELETE, seq, Buffer.alloc(0), 0);
      this.storedBySequence.delete(seq);
      return undefined;
    } catch (error) {
      // Delivery was committed by the caller before cleanup. If the helper's
      // reply is lost, deletion may already have succeeded; in either case
      // skip this sequence so the acknowledged event cannot be replayed.
      this.readAfter = seq;
      this.storedBySequence.delete(seq);
      return error;
    }
  }

  shift(): { event: RuntimeEvent; bytes: number } {
    const record = this.peek();
    this.consume();
    return record;
  }

  close(): void {
    if (this.closed) return;
    try {
      this.request(OP_CLOSE, 0, Buffer.alloc(0), 0);
    } catch {
      // Scratch cleanup must not invalidate events already delivered.
    } finally {
      this.closed = true;
      this.worker.dispose();
    }
  }

  private firstStoredSequence(): number {
    for (const seq of this.storedBySequence.keys())
      if (seq > this.readAfter) return seq;
    throw new Error("Runtime event spool is empty");
  }

  private request(
    op: number,
    seq: number,
    payload: Buffer,
    maxReplyPayload: number,
  ): { payload: Buffer } {
    if (this.closed) throw new Error("Runtime event spool is closed.");
    if (!Number.isSafeInteger(seq) || seq < 0) throw new Error("Invalid runtime event sequence.");
    const id = (this.serial = (this.serial + 1) >>> 0);
    const frame = Buffer.allocUnsafe(REQUEST_HEADER_BYTES + payload.length);
    frame[0] = op;
    frame.writeUInt32BE(id, 1);
    frame.writeBigUInt64BE(BigInt(seq), 5);
    payload.copy(frame, REQUEST_HEADER_BYTES);
    let reply: Buffer;
    try {
      // Rust sends bounded diagnostic text on status=1 even when the success
      // payload is empty. Reserve that small error allowance so a definite
      // SQLite rejection is distinguishable from a lost/oversized reply.
      const maxResponseBytes = 5 + Math.max(maxReplyPayload, MAX_ERROR_REPLY_BYTES);
      const send = () => this.worker.request(frame, maxResponseBytes);
      reply = this.interceptRequest
        ? this.interceptRequest(frame, maxResponseBytes, send)
        : send();
    } catch (error) {
      throw new RuntimeEventSpoolRequestError(
        "Native runtime event spool operation failed.",
        true,
        { cause: error },
      );
    }
    if (reply.length < 5 || reply.readUInt32BE(1) !== id)
      throw new RuntimeEventSpoolRequestError("Invalid runtime event spool reply.", true);
    if (reply[0] !== 0) {
      const message = reply.subarray(5).toString("utf8");
      throw new RuntimeEventSpoolRequestError(
        message || "Native runtime event spool operation failed.",
        false,
      );
    }
    if (reply.length - 5 > maxReplyPayload)
      throw new RuntimeEventSpoolRequestError("Invalid runtime event spool reply.", true);
    return { payload: reply.subarray(5) };
  }

  private invalidReply(): Error {
    this.worker.dispose();
    this.closed = true;
    return new Error("Invalid native runtime event spool response.");
  }
}
