import { spawnSync } from "node:child_process";
import { tryResolveHostdBinary } from "@/host/hostd/HostdClient";
import { bindManagedHost } from "@/host/managedHost";
import { dirname, join } from "node:path";
import type { RemoteAuditEventKind } from "@/shared/remote/auditKinds";

export type { RemoteAuditEventKind } from "@/shared/remote/auditKinds";

/**
 * Gate 6 item 4.7 (S7): the remote trust surface's structured audit log.
 *
 * One JSON object per line (JSONL), appended to a single file under the host
 * data root. Lines are self-describing (`v` + `at` + `kind` + optional
 * `sessionId`/`detail`) and never carry credentials: tokens, pairing
 * credentials, and ticket values are recorded only as their server-side ids or
 * scope names.
 *
 * One bounded queue coalesces bursts into private host requests. Rust owns
 * permissions, byte accounting, append and rotation across listener changes.
 */

export const REMOTE_AUDIT_LOG_VERSION = 1 as const;
export const REMOTE_AUDIT_QUEUE_LIMIT = 20_000;

/**
 * Bounded string/number/boolean/null detail values only — the audit file is
 * line-oriented JSON and detail content must stay greppable. Callers must not
 * put credentials, raw tokens, or file content here.
 */
export type RemoteAuditEventDetail = Record<string, string | number | boolean | null>;

export interface RemoteAuditEvent {
  readonly v: typeof REMOTE_AUDIT_LOG_VERSION;
  /** ISO-8601 UTC timestamp of the moment the event was recorded. */
  readonly at: string;
  readonly kind: RemoteAuditEventKind;
  /** Authenticated remote session that performed the event, when one exists. */
  readonly sessionId?: string;
  readonly detail?: RemoteAuditEventDetail;
}

/** Where the remote server sends audit events. Injection point for tests. */
export interface RemoteAuditSink {
  record(event: RemoteAuditEvent): void;
  /**
   * Rotation seam. File-backed sinks rotate by a running byte counter once the
   * live file exceeds `maxBytes`; test sinks may no-op.
   */
  rotate(): void;
  /** Drain queued lines to disk. Optional on test fakes. */
  flush?(): Promise<void>;
  /** Flush and refuse further records. Optional on test fakes. */
  stop?(): Promise<void>;
  /** Last-resort sync drain for process-fatal handlers. Optional on test fakes. */
  flushSync?(): void;
}

/** The audit file lives at the host data root, next to the other owned markers. */
export function remoteAuditLogPath(hostRoot: string): string {
  return join(hostRoot, "remote-audit.jsonl");
}

export type AuditRotation = { readonly maxBytes: number; readonly maxFiles: number };
export type RemoteAuditLogWrite = (
  path: string,
  chunk: string,
  rotation: AuditRotation,
) => Promise<void>;
type RemoteAuditBatchWrite = (
  path: string,
  events: readonly RemoteAuditEvent[],
  rotation: AuditRotation,
) => Promise<void>;
export class RemoteAuditLog implements RemoteAuditSink {
  private queue: RemoteAuditEvent[] = [];
  private writing: Promise<void> | undefined;
  private stopped = false;
  private dropped = 0;
  constructor(
    private readonly path: string,
    private readonly rotation: AuditRotation = { maxBytes: 10 * 1024 * 1024, maxFiles: 5 },
    private readonly writeChunk: RemoteAuditLogWrite,
    private readonly writeBatch?: RemoteAuditBatchWrite,
  ) {}

  /** Lines dropped because the bounded queue was full (audited on flush). */
  droppedCount(): number {
    return this.dropped;
  }

  /** Lines currently buffered awaiting the writer (introspection seam). */
  queuedCount(): number {
    return this.queue.length;
  }

  record(event: RemoteAuditEvent): void {
    if (this.stopped) return;
    if (this.queue.length >= REMOTE_AUDIT_QUEUE_LIMIT) {
      this.queue.shift();
      this.dropped += 1;
    }
    // Snapshot the record at admission, as the former JSONL queue did.
    this.queue.push(JSON.parse(JSON.stringify(event)) as RemoteAuditEvent);
    void this.scheduleDrain();
  }

  rotate(): void {
    // Rotation is driven by the async writer via the byte counter.
  }

  private scheduleDrain() {
    this.writing ??= Promise.resolve().then(async () => {
      try {
        while (this.queue.length) await this.drain();
      } finally {
        this.writing = undefined;
      }
    });
    return this.writing;
  }

  flush() {
    this.enqueueDroppedCounter();
    return this.scheduleDrain();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.flush();
  }

  /** Last-resort drain for process-fatal handlers that cannot await. */
  flushSync(): void {
    this.enqueueDroppedCounter();
    const leftover = this.queue.splice(0);
    if (leftover.length === 0) return;
    try {
      // The CLI fatal handler exits synchronously. A separate native drain
      // takes the same audit lock without waiting on the JS event loop.
      const binary = tryResolveHostdBinary();
      if (!binary) throw new Error("Missing native audit writer");
      const result = spawnSync(binary, ["--drain-audit-v1", dirname(this.path)], {
        windowsHide: true,
        timeout: 5000,
        encoding: "utf8",
        input: JSON.stringify({ ...this.rotation, chunk: encodeEvents(leftover) }),
      });
      if (result.error) throw result.error;
      if (result.status !== 0) throw new Error(result.stderr || "Audit drain failed");
    } catch (error) {
      console.warn("[poracode] failed to flush remote audit entry:", error);
    }
  }

  private enqueueDroppedCounter(): void {
    if (this.dropped === 0) return;
    const count = this.dropped;
    this.dropped = 0;
    this.queue.push({
      v: REMOTE_AUDIT_LOG_VERSION,
      at: new Date().toISOString(),
      kind: "audit_queue_dropped",
      detail: { dropped: count },
    });
  }

  private async drain(): Promise<void> {
    if (this.queue.length === 0) return;
    // A full native queue can also contain the drop-counter record.
    // Bound each IPC call and let the drain loop send the rest in order.
    const batch = this.writeBatch ? this.queue.splice(0, 512) : this.queue.splice(0);
    try {
      if (this.writeBatch) await this.writeBatch(this.path, batch, this.rotation);
      else await this.writeChunk(this.path, encodeEvents(batch), this.rotation);
    } catch (error) {
      console.warn("[poracode] failed to append remote audit entry:", error);
    }
  }
}

/** Creates the file-backed sink at the host data root. */
export function createRemoteAuditLog(hostRoot: string): RemoteAuditLog {
  const invoke = bindManagedHost(hostRoot);
  return new RemoteAuditLog(
    remoteAuditLogPath(hostRoot),
    undefined,
    async () => {},
    async (_path, events, rotation) => invoke("host.audit.append", { ...rotation, events }),
  );
}

function encodeEvents(events: readonly RemoteAuditEvent[]): string {
  return events.map((event) => `${JSON.stringify(event)}\n`).join("");
}
