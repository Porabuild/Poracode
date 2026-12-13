import { constants } from "node:fs";
import {
  copyFile,
  link,
  mkdir,
  open,
  readdir,
  stat,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import { join } from "node:path";
import {
  ATTACHMENT_UPLOAD_CHUNK_BYTES,
  MAX_ACTIVE_ATTACHMENT_UPLOADS,
  MAX_CHUNKED_ATTACHMENT_BYTES,
  MAX_PARALLEL_ATTACHMENT_CHUNKS,
} from "@/shared/attachmentUpload";
import {
  attachmentPathForSuffix,
  getThreadAttachmentDir,
  retainThreadAttachmentDirectory,
  sanitizedAttachmentName,
} from "./attachmentStorage";

const DEFAULT_IDLE_TTL_MS = 15 * 60 * 1000;
const LINK_COPY_FALLBACK = new Set(["EPERM", "ENOTSUP", "EXDEV", "ENOSYS"]);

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

interface UploadSession {
  readonly uploadId: string;
  readonly threadId: string;
  readonly name: string;
  readonly size: number;
  readonly threadDir: string;
  readonly partPath: string;
  readonly release: () => void;
  /** One handle for the whole upload; closed before the part is claimed or removed. */
  handle: FileHandle | undefined;
  /** Number of chunks the declared size splits into. */
  readonly chunkCount: number;
  /** Indices of chunks whose bytes are fully written. */
  readonly receivedChunks: Set<number>;
  /** Indices of chunks with a write in flight. */
  readonly writingChunks: Set<number>;
  /** Total bytes of completed chunks. */
  received: number;
  lastActivity: number;
  /** Set once the last missing chunk is written; the part is being claimed. */
  finalizing: boolean;
  /** Resolves once an in-flight finalization (or its error cleanup) has settled. */
  finalizePromise: Promise<void> | undefined;
  /** Set by cancel while writes were in flight; the part is removed once they settle. */
  cancelled: boolean;
  /** Resolves cleanup of a cancelled session once its in-flight writes settle. */
  settleCancelled: (() => void) | undefined;
}

export interface AttachmentUploadCreateResult {
  readonly uploadId: string;
  readonly chunkBytes: number;
}

export interface AttachmentUploadAppendResult {
  readonly received: number;
  readonly path?: string;
}

/**
 * In-memory staging for one host's chunked attachment uploads. The part file
 * lives beside the thread's attachment directory until the declared size is
 * reached, then it is claimed with the same sanitized `name (n)` scheme as a
 * single-request save.
 */
export class AttachmentUploadSessions {
  private readonly attachmentsDir: string;
  private readonly now: () => number;
  private readonly idleTtlMs: number;
  private readonly maxBytes: number;
  private readonly chunkBytes: number;
  private readonly maxParallelChunks: number;
  private readonly sessions = new Map<string, UploadSession>();
  /** Creates past the cap check that have not been inserted into the session map yet. */
  private pendingCreates = 0;
  /** Cancelled sessions whose in-flight writes have not settled yet. */
  private readonly retiring = new Set<Promise<void>>();

  constructor(options: {
    attachmentsDir: string;
    now?: () => number;
    /** Drop sessions idle longer than this. Default 15 minutes. */
    idleTtlMs?: number;
    /** Test injection. Production uses {@link MAX_CHUNKED_ATTACHMENT_BYTES}. */
    maxBytes?: number;
    /** Test injection. Production uses {@link ATTACHMENT_UPLOAD_CHUNK_BYTES}. */
    chunkBytes?: number;
    /** Test injection. Production uses {@link MAX_PARALLEL_ATTACHMENT_CHUNKS}. */
    maxParallelChunks?: number;
  }) {
    this.attachmentsDir = options.attachmentsDir;
    this.now = options.now ?? Date.now;
    this.idleTtlMs = options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
    this.maxBytes = options.maxBytes ?? MAX_CHUNKED_ATTACHMENT_BYTES;
    this.chunkBytes = options.chunkBytes ?? ATTACHMENT_UPLOAD_CHUNK_BYTES;
    this.maxParallelChunks = options.maxParallelChunks ?? MAX_PARALLEL_ATTACHMENT_CHUNKS;
  }

  async create(input: {
    threadId: string;
    name: string;
    size: number;
  }): Promise<AttachmentUploadCreateResult> {
    await this.sweep();
    const threadId = input?.threadId;
    const name = input?.name;
    const size = input?.size;
    if (typeof threadId !== "string" || threadId.length < 1) {
      throw invalidAttachment("An attachment thread id, file name, and size are required.");
    }
    if (typeof name !== "string" || name.length < 1 || name.length > 255) {
      throw invalidAttachment("An attachment thread id, file name, and size are required.");
    }
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 1) {
      throw invalidAttachment("An attachment thread id, file name, and size are required.");
    }
    if (size > this.maxBytes) {
      throw new AttachmentUploadSessionError(
        "attachment_too_large",
        413,
        "The attachment is too large.",
      );
    }
    if (
      this.sessions.size + this.pendingCreates + this.retiring.size >=
      MAX_ACTIVE_ATTACHMENT_UPLOADS
    ) {
      throw new AttachmentUploadSessionError(
        "attachment_upload_limit",
        429,
        "Too many attachment uploads are in progress.",
      );
    }
    this.pendingCreates += 1;
    let release: (() => void) | undefined;
    let createdHandle: FileHandle | undefined;
    let inserted = false;
    try {
      const uploadId = crypto.randomUUID();
      const releaseDirectory = retainThreadAttachmentDirectory(threadId);
      release = releaseDirectory;
      const threadDir = getThreadAttachmentDir({ attachmentsDir: this.attachmentsDir }, threadId);
      const partPath = join(threadDir, `.upload-${uploadId}.part`);
      await mkdir(threadDir, { recursive: true });
      await this.removeStaleOrphanParts(threadDir);
      const handle = await open(partPath, "wx");
      createdHandle = handle;
      this.sessions.set(uploadId, {
        uploadId,
        threadId,
        name,
        size,
        threadDir,
        partPath,
        release: releaseDirectory,
        handle,
        chunkCount: Math.ceil(size / this.chunkBytes),
        receivedChunks: new Set(),
        writingChunks: new Set(),
        received: 0,
        lastActivity: this.now(),
        finalizing: false,
        finalizePromise: undefined,
        cancelled: false,
        settleCancelled: undefined,
      });
      inserted = true;
      return { uploadId, chunkBytes: this.chunkBytes };
    } catch (error) {
      if (!inserted) {
        release?.();
        await createdHandle?.close().catch(() => undefined);
      }
      throw error;
    } finally {
      this.pendingCreates -= 1;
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
    await this.sweep();
    const session = this.sessions.get(uploadId);
    if (!session || session.cancelled) throw uploadNotFound();
    if (data.byteLength === 0) throw invalidAttachment("The attachment chunk is empty.");
    if (data.byteLength > this.chunkBytes) {
      throw new AttachmentUploadSessionError(
        "attachment_too_large",
        413,
        "The attachment is too large.",
      );
    }
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset % this.chunkBytes !== 0 ||
      offset >= session.size
    ) {
      throw new AttachmentUploadSessionError(
        "attachment_upload_offset_mismatch",
        409,
        "The attachment chunk offset is not a chunk boundary inside the declared size.",
      );
    }
    const expected = Math.min(this.chunkBytes, session.size - offset);
    if (data.byteLength > expected) {
      throw new AttachmentUploadSessionError(
        "attachment_too_large",
        413,
        "The attachment chunk exceeds the declared size.",
      );
    }
    if (data.byteLength < expected) {
      throw invalidAttachment("The attachment chunk is shorter than its position requires.");
    }
    const index = offset / this.chunkBytes;
    session.lastActivity = this.now();
    if (session.receivedChunks.has(index)) return { received: session.received };
    if (session.writingChunks.has(index)) {
      throw new AttachmentUploadSessionError(
        "attachment_upload_offset_mismatch",
        409,
        "An attachment chunk is already in progress.",
      );
    }
    if (session.writingChunks.size >= this.maxParallelChunks) {
      throw new AttachmentUploadSessionError(
        "attachment_upload_busy",
        429,
        "Too many attachment chunks are being written for this upload.",
      );
    }
    const handle = session.handle;
    if (!handle) throw uploadNotFound();
    session.writingChunks.add(index);
    try {
      await writeChunkAt(handle, offset, data);
    } catch (error) {
      // The chunk stays missing so the client may retry it; no other data is touched.
      session.writingChunks.delete(index);
      this.settleIfCancelled(session);
      throw error;
    }
    session.writingChunks.delete(index);
    if (session.cancelled) {
      this.settleIfCancelled(session);
      throw uploadNotFound();
    }
    session.lastActivity = this.now();
    session.receivedChunks.add(index);
    session.received += data.byteLength;
    if (session.receivedChunks.size < session.chunkCount) return { received: session.received };
    // The last missing chunk just landed, so no other write can be in flight.
    session.finalizing = true;
    let settleFinalize!: () => void;
    session.finalizePromise = new Promise<void>((resolve) => {
      settleFinalize = resolve;
    });
    try {
      const path = await this.finalize(session);
      return { received: session.received, path };
    } catch (error) {
      await this.discard(session);
      throw error;
    } finally {
      settleFinalize();
    }
  }

  async cancel(uploadId: string): Promise<void> {
    const session = this.sessions.get(uploadId);
    if (!session || session.cancelled) throw uploadNotFound();
    if (session.finalizing) {
      throw new AttachmentUploadSessionError(
        "attachment_upload_offset_mismatch",
        409,
        "The attachment upload is being finalized.",
      );
    }
    await this.retire(session);
  }

  async dispose(): Promise<void> {
    const pending = [...this.sessions.values()];
    for (const session of pending) await this.retire(session, { awaitWrites: true });
    await Promise.all([...this.retiring]);
  }

  private async sweep(): Promise<void> {
    const now = this.now();
    const expired = [...this.sessions.values()].filter(
      (session) =>
        session.writingChunks.size === 0 &&
        !session.finalizing &&
        now - session.lastActivity > this.idleTtlMs,
    );
    for (const session of expired) await this.discard(session);
  }

  /**
   * Removes a session from the table. With writes in flight the session is
   * marked cancelled (their responses become 404) and its part file is removed
   * once they settle; `awaitWrites` waits for that.
   */
  private async retire(
    session: UploadSession,
    options: { readonly awaitWrites?: boolean } = {},
  ): Promise<void> {
    if (session.finalizing) {
      if (options.awaitWrites) await session.finalizePromise;
      return;
    }
    if (session.writingChunks.size === 0) {
      await this.discard(session);
      return;
    }
    session.cancelled = true;
    const settled = new Promise<void>((resolve) => {
      session.settleCancelled = resolve;
    });
    // Free the slot now so later requests for this id get 404.
    this.sessions.delete(session.uploadId);
    this.retiring.add(settled);
    void settled.then(() => this.retiring.delete(settled));
    if (options.awaitWrites) await settled;
  }

  private settleIfCancelled(session: UploadSession): void {
    if (!session.cancelled || session.writingChunks.size > 0) return;
    const resolve = session.settleCancelled;
    session.settleCancelled = undefined;
    void (async () => {
      session.release();
      await closeSessionHandle(session);
      await unlink(session.partPath).catch(() => undefined);
      resolve?.();
    })();
  }

  private async removeStaleOrphanParts(threadDir: string): Promise<void> {
    let names: string[] = [];
    try {
      names = await readdir(threadDir);
    } catch {
      return;
    }
    const now = this.now();
    await Promise.all(
      names.map(async (name) => {
        const uploadId = /^\.upload-(.+)\.part$/.exec(name)?.[1];
        if (uploadId === undefined || this.sessions.has(uploadId)) return;
        try {
          const info = await stat(join(threadDir, name));
          if (now - info.mtimeMs <= this.idleTtlMs) return;
          await unlink(join(threadDir, name));
        } catch {
          // A missing or busy part is retried on a later create.
        }
      }),
    );
  }

  private async discard(session: UploadSession): Promise<void> {
    if (!this.sessions.delete(session.uploadId)) return;
    session.release();
    await closeSessionHandle(session);
    await unlink(session.partPath).catch((error: NodeJS.ErrnoException) => {
      if (error?.code !== "ENOENT") throw error;
    });
  }

  private async finalize(session: UploadSession): Promise<string> {
    const planned = sanitizedAttachmentName(session.name);
    // A failed write may have left bytes past the declared end; chunks never rewrite them.
    await session.handle?.truncate(session.size);
    await closeSessionHandle(session);
    const path = await claimAttachmentPart(session.partPath, session.threadDir, planned);
    if (this.sessions.delete(session.uploadId)) session.release();
    await unlink(session.partPath).catch((error: NodeJS.ErrnoException) => {
      if (error?.code !== "ENOENT") throw error;
    });
    return path;
  }
}

async function writeChunkAt(handle: FileHandle, position: number, data: Uint8Array): Promise<void> {
  let written = 0;
  while (written < data.byteLength) {
    const { bytesWritten } = await handle.write(
      data,
      written,
      data.byteLength - written,
      position + written,
    );
    if (bytesWritten <= 0) throw new Error("Attachment chunk write made no progress.");
    written += bytesWritten;
  }
}

async function closeSessionHandle(session: UploadSession): Promise<void> {
  const handle = session.handle;
  session.handle = undefined;
  await handle?.close().catch(() => undefined);
}

function invalidAttachment(message: string): AttachmentUploadSessionError {
  return new AttachmentUploadSessionError("invalid_attachment", 400, message);
}

function uploadNotFound(): AttachmentUploadSessionError {
  return new AttachmentUploadSessionError(
    "attachment_upload_not_found",
    404,
    "The attachment upload was not found.",
  );
}

async function claimAttachmentPart(
  partPath: string,
  threadDir: string,
  planned: ReturnType<typeof sanitizedAttachmentName>,
): Promise<string> {
  for (let suffix = 1; ; suffix += 1) {
    const filePath = attachmentPathForSuffix(threadDir, planned, suffix);
    try {
      await link(partPath, filePath);
      return filePath;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST") continue;
      if (code && LINK_COPY_FALLBACK.has(code)) {
        try {
          await copyFile(partPath, filePath, constants.COPYFILE_EXCL);
          return filePath;
        } catch (copyError) {
          if ((copyError as NodeJS.ErrnoException).code === "EEXIST") continue;
          throw copyError;
        }
      }
      throw error;
    }
  }
}
