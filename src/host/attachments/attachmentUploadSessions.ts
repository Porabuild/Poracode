import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import {
  ATTACHMENT_UPLOAD_CHUNK_BYTES,
  MAX_CHUNKED_ATTACHMENT_BYTES,
  MAX_PARALLEL_ATTACHMENT_CHUNKS,
} from "@/shared/attachmentUpload";
import { bindManagedHost } from "@/host/managedHost";
import { retainThreadAttachmentDirectory } from "./attachmentStorageState";

const DEFAULT_IDLE_TTL_MS = 15 * 60 * 1000;

type UploadOperation =
  | "host.upload.create"
  | "host.upload.append"
  | "host.upload.cancel"
  | "host.upload.dispose"
  | "host.attachment.saveEmpty";

export type AttachmentUploadNativeInvoke = <T>(
  op: UploadOperation,
  params: Record<string, unknown>,
) => Promise<T>;

export class AttachmentUploadSessionError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, status: number, message: string) {
    super(message);
    this.name = "AttachmentUploadSessionError";
    this.code = code;
    this.status = status;
  }
}

export interface AttachmentUploadCreateResult {
  readonly uploadId: string;
  readonly chunkBytes: number;
  readonly maxParallelChunks?: number;
}

export interface AttachmentUploadAppendResult {
  readonly received: number;
  readonly path?: string;
}

interface UploadOperationResult {
  readonly expiredUploadIds?: readonly string[];
  readonly retiring?: boolean;
}

/** Thin JS lifetime adapter around the managed host's native upload sessions. */
export class AttachmentUploadSessions {
  private readonly attachmentsDir: string;
  private readonly scopeKey: string;
  private readonly invoke: AttachmentUploadNativeInvoke;
  private readonly now: () => number;
  private readonly idleTtlMs: number;
  private readonly maxBytes: number;
  private readonly chunkBytes: number;
  private readonly maxParallelChunks: number;
  private readonly releases = new Map<string, () => void>();
  private readonly inFlightAppends = new Map<string, number>();
  private readonly retiredUploads = new Set<string>();
  private readonly pendingCreates = new Set<Promise<string | null>>();
  private disposePromise: Promise<void> | null = null;

  constructor(options: {
    attachmentsDir: string;
    /** Managed profile root; defaults to the parent of `attachmentsDir`. */
    managedRoot?: string;
    /** Optional isolated native scope key for tests. Production uses a random id. */
    scopeKey?: string;
    /** Native operation seam for focused adapter tests. */
    invoke?: AttachmentUploadNativeInvoke;
    now?: () => number;
    idleTtlMs?: number;
    /** Test injection. Production uses {@link MAX_CHUNKED_ATTACHMENT_BYTES}. */
    maxBytes?: number;
    /** Test injection. Production is capped at 4 MiB. */
    chunkBytes?: number;
    /** Test injection. Production uses {@link MAX_PARALLEL_ATTACHMENT_CHUNKS}. */
    maxParallelChunks?: number;
  }) {
    this.attachmentsDir = options.attachmentsDir;
    this.scopeKey = options.scopeKey ?? randomUUID();
    this.invoke =
      options.invoke ?? bindManagedHost(options.managedRoot ?? dirname(options.attachmentsDir));
    this.now = options.now ?? Date.now;
    this.idleTtlMs = options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
    this.maxBytes = options.maxBytes ?? MAX_CHUNKED_ATTACHMENT_BYTES;
    this.chunkBytes = Math.min(
      options.chunkBytes ?? ATTACHMENT_UPLOAD_CHUNK_BYTES,
      ATTACHMENT_UPLOAD_CHUNK_BYTES,
    );
    this.maxParallelChunks = Math.max(
      1,
      Math.min(
        options.maxParallelChunks ?? MAX_PARALLEL_ATTACHMENT_CHUNKS,
        MAX_PARALLEL_ATTACHMENT_CHUNKS,
      ),
    );
  }

  async create(input: {
    threadId: string;
    name: string;
    size: number;
  }): Promise<AttachmentUploadCreateResult> {
    validateCreate(input, this.maxBytes);
    const retain = retainThreadAttachmentDirectory(input.threadId);
    let retained = true;
    const release = (): void => {
      if (!retained) return;
      retained = false;
      retain();
    };
    let resolvePending!: (uploadId: string | null) => void;
    const pending = new Promise<string | null>((resolve) => {
      resolvePending = resolve;
    });
    this.pendingCreates.add(pending);
    try {
      const created = await this.invokeNative<AttachmentUploadCreateResult>("host.upload.create", {
        scopeKey: this.scopeKey,
        attachmentsDir: this.attachmentsDir,
        threadId: input.threadId,
        name: input.name,
        size: input.size,
        maxBytes: this.maxBytes,
        chunkBytes: this.chunkBytes,
        maxParallelChunks: this.maxParallelChunks,
        idleTtlMs: this.idleTtlMs,
        nowMs: this.now(),
      });
      if (
        !created ||
        typeof created.uploadId !== "string" ||
        !created.uploadId ||
        !Number.isSafeInteger(created.chunkBytes) ||
        created.chunkBytes < 1 ||
        created.chunkBytes > this.chunkBytes ||
        (created.maxParallelChunks !== undefined &&
          (!Number.isSafeInteger(created.maxParallelChunks) ||
            created.maxParallelChunks < 1 ||
            created.maxParallelChunks > this.maxParallelChunks))
      ) {
        throw new Error("Native attachment upload returned an invalid create result.");
      }
      this.releases.set(created.uploadId, release);
      resolvePending(created.uploadId);
      return created;
    } catch (error) {
      release();
      resolvePending(null);
      throw error;
    } finally {
      this.pendingCreates.delete(pending);
    }
  }

  /**
   * Writes one chunk. Chunks are addressed by `offset`, which must be a
   * multiple of the chunk size; they may arrive in any order and up to
   * `maxParallelChunks` writes run at once. A chunk that is already stored is
   * acknowledged without rewriting. The response that completes the last
   * missing chunk (and only that one) carries the finalized `path`.
   */
  async append(
    uploadId: string,
    offset: number,
    data: Uint8Array,
  ): Promise<AttachmentUploadAppendResult> {
    this.inFlightAppends.set(uploadId, (this.inFlightAppends.get(uploadId) ?? 0) + 1);
    try {
      const result = await this.invokeNative<AttachmentUploadAppendResult>("host.upload.append", {
        scopeKey: this.scopeKey,
        attachmentsDir: this.attachmentsDir,
        uploadId,
        offset,
        dataBase64: Buffer.from(data).toString("base64"),
        chunkBytes: this.chunkBytes,
        idleTtlMs: this.idleTtlMs,
        nowMs: this.now(),
      });
      if (!result || !Number.isSafeInteger(result.received) || result.received < 0) {
        throw new Error("Native attachment upload returned an invalid append result.");
      }
      if (result.path !== undefined) {
        if (typeof result.path !== "string") {
          throw new Error("Native attachment upload returned an invalid finalized path.");
        }
        this.releaseUpload(uploadId);
      }
      return result;
    } catch (error) {
      if (isUploadNotFound(error) && !this.retiredUploads.has(uploadId)) {
        this.releaseUpload(uploadId);
      }
      throw error;
    } finally {
      const remaining = (this.inFlightAppends.get(uploadId) ?? 1) - 1;
      if (remaining <= 0) {
        this.inFlightAppends.delete(uploadId);
        if (this.retiredUploads.delete(uploadId)) {
          this.releaseUpload(uploadId);
        }
      } else {
        this.inFlightAppends.set(uploadId, remaining);
      }
    }
  }

  async save(input: { threadId: string; fileName: string; data: Uint8Array }): Promise<string> {
    if (input.data.byteLength === 0) {
      const release = retainThreadAttachmentDirectory(input.threadId);
      try {
        const result = await this.invokeNative<{ path: string }>("host.attachment.saveEmpty", {
          scopeKey: this.scopeKey,
          attachmentsDir: this.attachmentsDir,
          threadId: input.threadId,
          name: input.fileName,
        });
        if (typeof result.path !== "string") {
          throw new Error("Native attachment save returned an invalid path.");
        }
        return result.path;
      } finally {
        release();
      }
    }
    const created = await this.create({
      threadId: input.threadId,
      name: input.fileName,
      size: input.data.byteLength,
    });
    try {
      for (let offset = 0; offset < input.data.byteLength; offset += created.chunkBytes) {
        const end = Math.min(offset + created.chunkBytes, input.data.byteLength);
        const result = await this.append(
          created.uploadId,
          offset,
          input.data.subarray(offset, end),
        );
        if (end === input.data.byteLength) {
          if (!result.path) throw new Error("Native attachment upload did not finalize.");
          return result.path;
        }
      }
      throw new Error("Native attachment upload did not finalize.");
    } catch (error) {
      if (this.releases.has(created.uploadId)) {
        await this.cancel(created.uploadId).catch(() => undefined);
      }
      throw error;
    }
  }

  async cancel(uploadId: string): Promise<void> {
    try {
      const result = await this.invokeNative<UploadOperationResult>("host.upload.cancel", {
        scopeKey: this.scopeKey,
        attachmentsDir: this.attachmentsDir,
        uploadId,
      });
      if (result.retiring || (this.inFlightAppends.get(uploadId) ?? 0) > 0) {
        this.retiredUploads.add(uploadId);
      } else {
        this.releaseUpload(uploadId);
      }
    } catch (error) {
      if (isUploadNotFound(error)) this.releaseUpload(uploadId);
      throw error;
    }
  }

  async dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    const activeUploadIds = [...this.releases.keys()];
    const pendingCreates = [...this.pendingCreates];
    const operation = (async () => {
      const createdBeforeDispose = await Promise.all(pendingCreates);
      const uploadIds = [
        ...new Set([
          ...activeUploadIds,
          ...createdBeforeDispose.filter((uploadId): uploadId is string => uploadId !== null),
        ]),
      ];
      await this.invokeNative<UploadOperationResult>("host.upload.dispose", {
        scopeKey: this.scopeKey,
        attachmentsDir: this.attachmentsDir,
        uploadIds,
      });
      for (const uploadId of uploadIds) {
        this.retiredUploads.delete(uploadId);
        this.releaseUpload(uploadId);
      }
    })();
    this.disposePromise = operation;
    try {
      await operation;
    } finally {
      if (this.disposePromise === operation) this.disposePromise = null;
    }
  }

  private async invokeNative<T>(op: UploadOperation, params: Record<string, unknown>): Promise<T> {
    try {
      const result = await this.invoke<T | NativeUploadErrorReply>(op, params);
      if (result && typeof result === "object" && "expiredUploadIds" in result) {
        this.releaseExpired(result as UploadOperationResult);
      }
      if (isNativeUploadErrorReply(result)) throw uploadError(result.error);
      return stripExpiredMetadata(result) as T;
    } catch (error) {
      if (error && typeof error === "object" && "expiredUploadIds" in error) {
        this.releaseExpired(error as UploadOperationResult);
      }
      if (error instanceof AttachmentUploadSessionError) throw error;
      const details = nativeErrorDetails(error);
      if (details) throw uploadError(details);
      throw error;
    }
  }

  private releaseExpired(result: UploadOperationResult): void {
    for (const uploadId of result.expiredUploadIds ?? []) this.releaseUpload(uploadId);
  }

  private releaseUpload(uploadId: string): void {
    const release = this.releases.get(uploadId);
    if (!release) return;
    this.releases.delete(uploadId);
    release();
  }
}

/** One-shot bounded native save for callers that do not expose session methods. */
export async function saveAttachmentWithNativeUploads(
  paths: { readonly attachmentsDir: string; readonly managedRoot?: string },
  input: { readonly threadId: string; readonly fileName: string; readonly data: Uint8Array },
): Promise<string> {
  const uploads = new AttachmentUploadSessions(paths);
  try {
    return await uploads.save(input);
  } finally {
    await uploads.dispose();
  }
}

interface NativeUploadErrorReply {
  readonly error: { readonly code: string; readonly status: number; readonly message: string };
}

function isNativeUploadErrorReply(value: unknown): value is NativeUploadErrorReply {
  if (!value || typeof value !== "object" || !("error" in value)) return false;
  const error = (value as { error?: unknown }).error;
  return Boolean(
    error &&
    typeof error === "object" &&
    typeof (error as Record<string, unknown>).code === "string" &&
    typeof (error as Record<string, unknown>).status === "number" &&
    typeof (error as Record<string, unknown>).message === "string",
  );
}

function stripExpiredMetadata<T>(value: T): T {
  if (!value || typeof value !== "object" || !("expiredUploadIds" in value)) return value;
  const { expiredUploadIds: _expiredUploadIds, ...publicValue } = value as unknown as Record<
    string,
    unknown
  >;
  return publicValue as T;
}

function nativeErrorDetails(error: unknown): NativeUploadErrorReply["error"] | null {
  if (!error || typeof error !== "object") return null;
  const record = error as Record<string, unknown>;
  if (
    typeof record.code === "string" &&
    typeof record.status === "number" &&
    typeof record.message === "string"
  ) {
    return { code: record.code, status: record.status, message: record.message };
  }
  if (typeof record.message === "string") {
    try {
      const parsed = JSON.parse(record.message) as unknown;
      if (isNativeUploadErrorReply(parsed)) return parsed.error;
    } catch {
      // Non-JSON host errors remain their original transport errors.
    }
  }
  return null;
}

function uploadError(error: NativeUploadErrorReply["error"]): AttachmentUploadSessionError {
  return new AttachmentUploadSessionError(error.code, error.status, error.message);
}

function validateCreate(
  input: { threadId: string; name: string; size: number },
  maxBytes: number,
): void {
  if (
    typeof input?.threadId !== "string" ||
    input.threadId.length < 1 ||
    typeof input.name !== "string" ||
    input.name.length < 1 ||
    input.name.length > 255 ||
    typeof input.size !== "number" ||
    !Number.isSafeInteger(input.size) ||
    input.size < 1
  ) {
    throw invalidAttachment("An attachment thread id, file name, and size are required.");
  }
  if (input.size > maxBytes) {
    throw new AttachmentUploadSessionError(
      "attachment_too_large",
      413,
      "The attachment is too large.",
    );
  }
}

function invalidAttachment(message: string): AttachmentUploadSessionError {
  return new AttachmentUploadSessionError("invalid_attachment", 400, message);
}

function isUploadNotFound(error: unknown): boolean {
  return (
    error instanceof AttachmentUploadSessionError && error.code === "attachment_upload_not_found"
  );
}
