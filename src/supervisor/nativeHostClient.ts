import { randomUUID } from "node:crypto";
import {
  FRAMED_IPC_MAX_FRAME_BYTES,
  type FramedIpcTransport,
} from "@/shared/ipc/transport/framedIpcTransport";
import {
  parseSupervisorNativeHostRequest,
  type SupervisorNativeHostOperation,
  type SupervisorNativeHostReply,
  type SupervisorNativeHostRequest,
  SUPERVISOR_NATIVE_HOST_PROTOCOL_VERSION,
  SUPERVISOR_NATIVE_HOST_REQUEST,
} from "@/shared/supervisorNativeHostProtocol";

// Never fill the Rust relay's request queue. A slow external service must
// leave the shared stream available for ordinary IPC and graceful shutdown.
const MAX_ACTIVE = 4;
const MAX_PENDING = 4096;
type Job = {
  request: SupervisorNativeHostRequest;
  bytes: number;
  timer: NodeJS.Timeout;
  resolve(value: unknown): void;
  reject(error: Error): void;
};

export function createNativeHostClient(
  channel: Pick<FramedIpcTransport, "sendNativeRequest" | "isConnected"> & {
    ready: Promise<unknown>;
  },
) {
  const queued = new Map<string, Job>();
  const active = new Map<string, Job>();
  let retainedBytes = 0;
  let closed = false;

  function complete(id: string) {
    const job = active.get(id);
    if (!job) return;
    active.delete(id);
    retainedBytes -= job.bytes;
    clearTimeout(job.timer);
    dispatch();
    return job;
  }

  function dispatch() {
    if (closed || !channel.isConnected) return;
    for (const [id, job] of queued) {
      if (active.size >= MAX_ACTIVE) break;
      queued.delete(id);
      active.set(id, job);
      channel.sendNativeRequest(job.request, (error) => {
        if (error) complete(id)?.reject(error);
      });
    }
  }

  async function request<T>(
    operation: SupervisorNativeHostOperation,
    payload: Record<string, unknown> = {},
    timeoutMs = 10_000,
  ): Promise<T> {
    await channel.ready;
    if (closed || !channel.isConnected) throw new Error("Native host is disconnected.");
    const id = randomUUID();
    const message = parseSupervisorNativeHostRequest({
      kind: SUPERVISOR_NATIVE_HOST_REQUEST,
      version: SUPERVISOR_NATIVE_HOST_PROTOCOL_VERSION,
      id,
      operation,
      payload,
    });
    if (!message) throw new Error("Invalid supervisor request for the native host.");
    const bytes = Buffer.byteLength(JSON.stringify(message));
    if (
      queued.size + active.size >= MAX_PENDING ||
      retainedBytes + bytes > FRAMED_IPC_MAX_FRAME_BYTES
    )
      throw new Error("Native host request queue is full.");
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        // A sent request still occupies a worker until its late reply or
        // disconnect. Reusing the slot early would defeat flow control.
        if (queued.delete(id)) retainedBytes -= bytes;
        reject(new Error("Native host operation timed out."));
      }, timeoutMs);
      retainedBytes += bytes;
      queued.set(id, { request: message, bytes, timer, resolve, reject });
      dispatch();
    });
  }

  function receive(reply: SupervisorNativeHostReply) {
    const job = complete(reply.id);
    if (reply.ok) job?.resolve(reply.data);
    else job?.reject(new Error(reply.error));
  }

  function close() {
    closed = true;
    for (const jobs of [queued, active]) {
      for (const job of jobs.values()) {
        clearTimeout(job.timer);
        job.reject(new Error("Native host disconnected during an operation."));
      }
      jobs.clear();
    }
    retainedBytes = 0;
  }
  return { request, receive, close };
}
