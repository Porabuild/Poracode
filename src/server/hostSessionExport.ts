import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { HostControlContext } from "@/backend/ownership/HostControlServer";
import { getRuntimeThreadGapNotice } from "@/host/db";
import { fenceRefusalError } from "@/host/db/runtimeItems";
import {
  beginRuntimeFence,
  flushRuntimeFence,
  readRuntimeFenceAsync,
  releaseRuntimeFence,
} from "@/host/db/runtimePersistenceRuntime";
import type { RuntimeFenceToken } from "@/host/db/runtimePersistenceTypes";
import { resolveHostDbWriterBinary } from "@/host/db/shadow/rustWriter";
import { toRemoteRuntimeHistoryNotice } from "@/host/remote/server/runtimeHistoryNoticeGate";
import {
  SESSION_EXPORT_CHUNK_BYTES,
  SESSION_EXPORT_FORMAT_VERSION,
  type SessionExportCommand,
} from "@/shared/contracts/sessionExport";
import { HOST_ADMIN_TIMEOUT_MS } from "@/shared/hostAdminProtocol";
import { sessionExportStderrSchema } from "./sessionExportProtocol";

/**
 * Worker options for one owner. `writerBinary` is the
 * `poracode-hostdb-writer` executable spawned with `--export-session`;
 * `path` is the deprecated legacy field name carrying the same value
 * (older compositions still pass it). When neither is set the binary is
 * resolved via `resolveHostDbWriterBinary()` at export start.
 */
export interface HostSessionExportWorkerOptions {
  dbPath: string;
  writerBinary?: string;
  path?: string;
}

interface ExportJob {
  id: string;
  threadId: string;
  createdAt: number;
  lastRead: number;
  ready: ReturnType<typeof Promise.withResolvers<void>>;
  closed: ReturnType<typeof Promise.withResolvers<number | null>>;
  started: ReturnType<typeof Promise.withResolvers<void>>;
  hash: ReturnType<typeof createHash>;
  offset: number;
  reading: boolean;
  cancelled: boolean;
  phase: "initializing" | "ready" | "streaming" | "complete";
  fence?: RuntimeFenceToken;
  child?: ChildProcess;
  retiring?: Promise<void>;
  error?: Error;
  completed?: { bytes: number; sha256: string };
  // Stdout is consumed into this paused queue from spawn: a fast child can
  // exit before the first chunk read, and an unread Node pipe then reports
  // EOF with its buffered bytes lost. Pausing after each chunk preserves
  // backpressure between chunk reads.
  pending: Buffer[];
  pendingOffset: number;
  stdoutEnded: boolean;
  waiters: Array<() => void>;
  wakeReaders?: () => void;
}

const NO_WORKER_MESSAGE =
  "This owner has no session export worker. Upgrade its runtime explicitly, then retry.";
const WORKER_FAILED_MESSAGE = "The read-only export worker failed. Run doctor before retrying.";

/** One bounded read-only snapshot per owner; no provider or credential store is opened. */
export class HostSessionExports {
  private closed = false;
  private job: ExportJob | undefined;
  private readonly retired = new Map<string, string>();
  private readonly starts = new Set<Promise<void>>();
  private readonly timer = setInterval(() => {
    const job = this.job;
    if (job && this.expired(job)) void this.retire(job).catch(() => undefined);
  }, 30_000);

  constructor(private readonly worker: HostSessionExportWorkerOptions | undefined) {
    this.timer.unref();
  }

  async execute(command: SessionExportCommand, context: HostControlContext) {
    context.assertActive();
    if (this.closed) throw new Error("Session exports are shutting down.");
    if (command.action === "sessions-export-start") return this.start(command.threadId, context);
    const job = this.job;
    if (!job || job.id !== command.exportId || job.threadId !== command.threadId) {
      if (
        command.action === "sessions-export-cancel" &&
        this.retired.get(command.exportId) === command.threadId
      )
        return { ...this.metadata(command.exportId, command.threadId), closed: true };
      throw new Error(
        "This export is unknown or has expired. Start a new export in the same profile.",
      );
    }
    if (command.action === "sessions-export-cancel") {
      await this.retire(job);
      return { ...this.metadata(job.id, job.threadId), closed: true };
    }
    if (job.reading) throw new Error("An export chunk is already being read.");
    if (command.offset !== job.offset)
      throw new Error("Export offset mismatch; restart the export.");
    this.assertActive(job, context);
    job.reading = true;
    job.lastRead = Date.now();
    const cancel = () => void this.retire(job).catch(() => undefined);
    context.signal.addEventListener("abort", cancel, { once: true });
    try {
      const data = await this.readChunk(job);
      this.assertActive(job, context);
      if (data) {
        job.hash.update(data);
        job.offset += data.length;
        return {
          ...this.metadata(job.id, job.threadId),
          offset: command.offset,
          nextOffset: job.offset,
          data: data.toString("base64"),
          finished: false,
        };
      }
      const code = await job.closed.promise;
      this.assertActive(job, context);
      const digest = job.hash.digest("hex");
      if (code !== 0 || job.completed?.bytes !== job.offset || job.completed.sha256 !== digest)
        throw new Error(
          "The export did not complete with a matching checksum. No file was published.",
        );
      await this.retire(job);
      return {
        ...this.metadata(job.id, job.threadId),
        offset: command.offset,
        nextOffset: job.offset,
        data: "",
        sha256: digest,
        finished: true,
      };
    } catch (error) {
      await this.retire(job);
      throw error;
    } finally {
      context.signal.removeEventListener("abort", cancel);
      job.reading = false;
    }
  }

  private metadata(exportId: string, threadId: string) {
    return {
      formatVersion: SESSION_EXPORT_FORMAT_VERSION,
      scope: "persisted-thread",
      exportId,
      threadId,
    };
  }

  private assertActive(job: ExportJob, context: HostControlContext) {
    context.assertActive();
    if (this.expired(job)) void this.retire(job).catch(() => undefined);
    if (this.closed || job.cancelled || this.job !== job)
      throw new Error("Session export was cancelled or expired; no file was published.");
    if (job.error) throw job.error;
  }

  private expired(job: ExportJob) {
    return (
      Date.now() - job.lastRead >= 120_000 || Date.now() - job.createdAt >= HOST_ADMIN_TIMEOUT_MS
    );
  }

  private resolveBinary(): string | undefined {
    const configured = this.worker?.writerBinary || this.worker?.path;
    if (configured) return configured;
    try {
      return resolveHostDbWriterBinary();
    } catch {
      return undefined;
    }
  }

  private async start(threadId: string, context: HostControlContext) {
    if (!this.worker) throw new Error(NO_WORKER_MESSAGE);
    const binary = this.resolveBinary();
    if (!binary || !existsSync(binary)) throw new Error(NO_WORKER_MESSAGE);
    if (this.job && this.expired(this.job)) await this.retire(this.job);
    context.assertActive();
    if (this.closed) throw new Error("Session exports are shutting down.");
    if (this.job)
      throw new Error(
        "Another session export is active. Finish it or wait for its idle lease to expire.",
      );
    const now = Date.now();
    const job: ExportJob = {
      id: randomUUID(),
      threadId,
      createdAt: now,
      lastRead: now,
      ready: Promise.withResolvers<void>(),
      closed: Promise.withResolvers<number | null>(),
      started: Promise.withResolvers<void>(),
      hash: createHash("sha256"),
      offset: 0,
      reading: false,
      cancelled: false,
      phase: "initializing",
      pending: [],
      pendingOffset: 0,
      stdoutEnded: false,
      waiters: [],
    };
    void job.ready.promise.catch(() => undefined);
    this.job = job;
    this.starts.add(job.started.promise);
    const cancel = () => void this.retire(job).catch(() => undefined);
    context.signal.addEventListener("abort", cancel, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      job.fence = beginRuntimeFence(threadId);
      const fence = await flushRuntimeFence(job.fence);
      if (fence.kind !== "committed") throw fenceRefusalError(threadId, fence);
      await readRuntimeFenceAsync(job.fence, async () => {
        this.assertActive(job, context);
        const notice = getRuntimeThreadGapNotice(threadId);
        const env = Object.fromEntries(
          Object.entries(process.env).filter(([key]) =>
            /^(?:path|systemroot|windir|comspec|pathext|temp|tmp|home|userprofile|appdata|localappdata)$/i.test(
              key,
            ),
          ),
        );
        const args = [
          "--export-session",
          "--database",
          this.worker!.dbPath,
          "--thread-id",
          threadId,
          ...(notice
            ? ["--runtime-notice", JSON.stringify(toRemoteRuntimeHistoryNotice(notice))]
            : []),
        ];
        const child = spawn(binary, args, {
          env,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
        job.child = child;
        const fail = (error?: Error) => {
          job.error ??= error ?? new Error(WORKER_FAILED_MESSAGE);
          job.ready.reject(job.error);
          cancel();
        };
        child.stdout!.on("error", () => fail());
        child.on("error", () => fail());
        const wakeReaders = () => {
          for (const wake of job.waiters.splice(0)) wake();
        };
        job.wakeReaders = wakeReaders;
        child.stdout!.on("data", (chunk: Buffer) => {
          job.pending.push(chunk);
          child.stdout!.pause();
          wakeReaders();
        });
        child.stdout!.on("end", () => {
          job.stdoutEnded = true;
          wakeReaders();
        });
        // Stderr carries one JSON protocol line at a time: `ready` once the
        // read-only snapshot is pinned, then `complete`/`error`. The socket
        // buffers any trailing line until `close` so the completion footer
        // cannot race process exit.
        let stderrBuffer = "";
        const handleLine = (line: string) => {
          if (job.cancelled || job.error) return;
          const parsed = sessionExportStderrSchema.safeParse(JSON.parse(line));
          if (!parsed.success) return fail();
          if (parsed.data.kind === "ready" && job.phase === "initializing") {
            job.phase = "ready";
            job.ready.resolve();
          } else if (
            parsed.data.kind === "complete" &&
            (job.phase === "streaming" || job.phase === "ready")
          ) {
            job.phase = "complete";
            job.completed = parsed.data;
          } else if (parsed.data.kind === "error") {
            fail(
              parsed.data.code === "not_found"
                ? new Error("Persisted session not found.")
                : undefined,
            );
          } else {
            fail();
          }
        };
        const drainLines = (flush: boolean) => {
          let newline = stderrBuffer.indexOf("\n");
          while (newline >= 0) {
            const line = stderrBuffer.slice(0, newline).trim();
            stderrBuffer = stderrBuffer.slice(newline + 1);
            if (line) {
              try {
                handleLine(line);
              } catch {
                fail();
              }
            }
            newline = stderrBuffer.indexOf("\n");
          }
          if (flush && stderrBuffer.trim()) {
            const line = stderrBuffer.trim();
            stderrBuffer = "";
            try {
              handleLine(line);
            } catch {
              fail();
            }
          }
        };
        child.stderr!.on("data", (chunk: Buffer) => {
          stderrBuffer += chunk.toString("utf8");
          drainLines(false);
        });
        child.once("close", (code) => {
          drainLines(true);
          job.stdoutEnded = true;
          wakeReaders();
          job.closed.resolve(code);
          job.ready.reject(new Error("The export worker exited before its snapshot was ready."));
        });
        // Match the existing async reader's deadline before a five-second fence can expire.
        timer = setTimeout(() => fail(), 4_000);
        await job.ready.promise;
        clearTimeout(timer);
      });
      this.assertActive(job, context);
      job.phase = "streaming";
      return {
        ...this.metadata(job.id, threadId),
        format: "poracode-session-json",
        chunkBytes: SESSION_EXPORT_CHUNK_BYTES,
        expiresAt: now + HOST_ADMIN_TIMEOUT_MS,
      };
    } catch (error) {
      await this.retire(job);
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
      context.signal.removeEventListener("abort", cancel);
      job.started.resolve();
      this.starts.delete(job.started.promise);
    }
  }

  private readChunk(job: ExportJob): Promise<Buffer | null> {
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        const index = job.waiters.indexOf(attempt);
        if (index >= 0) job.waiters.splice(index, 1);
      };
      const attempt = () => {
        if (job.cancelled || job.error) {
          cleanup();
          reject(job.error ?? new Error("Session export cancelled."));
          return;
        }
        if (job.pending.length > 0) {
          const parts: Buffer[] = [];
          let remaining = SESSION_EXPORT_CHUNK_BYTES;
          while (remaining > 0 && job.pending.length > 0) {
            const head = job.pending[0]!;
            const available = head.length - job.pendingOffset;
            const take = Math.min(available, remaining);
            parts.push(head.subarray(job.pendingOffset, job.pendingOffset + take));
            remaining -= take;
            job.pendingOffset += take;
            if (job.pendingOffset >= head.length) {
              job.pending.shift();
              job.pendingOffset = 0;
            }
          }
          if (job.pending.length === 0 && !job.stdoutEnded) job.child?.stdout?.resume();
          cleanup();
          resolve(parts.length === 1 ? Buffer.from(parts[0]!) : Buffer.concat(parts));
          return;
        }
        if (job.stdoutEnded) {
          cleanup();
          resolve(null);
          return;
        }
        if (!job.waiters.includes(attempt)) job.waiters.push(attempt);
      };
      attempt();
    });
  }

  private retire(job: ExportJob): Promise<void> {
    if (job.retiring) return job.retiring;
    job.cancelled = true;
    job.ready.reject(new Error("Session export cancelled."));
    job.wakeReaders?.();
    if (job.fence) releaseRuntimeFence(job.fence);
    const pending = (async () => {
      if (job.child) {
        job.child.stdout?.destroy();
        job.child.stderr?.destroy();
        if (job.child.exitCode === null && job.child.signalCode === null) job.child.kill("SIGKILL");
        await job.closed.promise;
      }
      if (this.job === job) this.job = undefined;
      this.retired.set(job.id, job.threadId);
      if (this.retired.size > 32) this.retired.delete(this.retired.keys().next().value!);
    })();
    job.retiring = pending;
    void pending.catch(() => {
      delete job.retiring;
    });
    return pending;
  }

  async dispose() {
    this.closed = true;
    clearInterval(this.timer);
    if (this.job) await this.retire(this.job);
    await Promise.all(this.starts);
  }
}
