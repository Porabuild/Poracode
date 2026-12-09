import { constants } from "node:fs";
import {
  copyFile,
  link,
  mkdir,
  open,
  readdir,
  stat,
  truncate,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import {
  ATTACHMENT_UPLOAD_CHUNK_BYTES,
  MAX_ACTIVE_ATTACHMENT_UPLOADS,
  MAX_CHUNKED_ATTACHMENT_BYTES,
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
  received: number;
  lastActivity: number;
  writing: boolean;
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
  private readonly sessions = new Map<string, UploadSession>();
  /** Creates past the cap check that have not been inserted into the session map yet. */
  private pendingCreates = 0;

  constructor(options: {
    attachmentsDir: string;
    now?: () => number;
    /** Drop sessions idle longer than this. Default 15 minutes. */
    idleTtlMs?: number;
    /** Test injection. Production uses {@link MAX_CHUNKED_ATTACHMENT_BYTES}. */
    maxBytes?: number;
    /** Test injection. Production uses {@link ATTACHMENT_UPLOAD_CHUNK_BYTES}. */
    chunkBytes?: number;
  }) {
    this.attachmentsDir = options.attachmentsDir;
    this.now = options.now ?? Date.now;
    this.idleTtlMs = options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
    this.maxBytes = options.maxBytes ?? MAX_CHUNKED_ATTACHMENT_BYTES;
    this.chunkBytes = options.chunkBytes ?? ATTACHMENT_UPLOAD_CHUNK_BYTES;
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
    if (this.sessions.size + this.pendingCreates >= MAX_ACTIVE_ATTACHMENT_UPLOADS) {
      throw new AttachmentUploadSessionError(
        "attachment_upload_limit",
        429,
        "Too many attachment uploads are in progress.",
      );
    }
    this.pendingCreates += 1;
    let release: (() => void) | undefined;
    let inserted = false;
    try {
      const uploadId = crypto.randomUUID();
      const releaseDirectory = retainThreadAttachmentDirectory(threadId);
      release = releaseDirectory;
      const threadDir = getThreadAttachmentDir({ attachmentsDir: this.attachmentsDir }, threadId);
      const partPath = join(threadDir, `.upload-${uploadId}.part`);
      await mkdir(threadDir, { recursive: true });
      await this.removeStaleOrphanParts(threadDir);
      await writeFile(partPath, Buffer.alloc(0));
      this.sessions.set(uploadId, {
        uploadId,
        threadId,
        name,
        size,
        threadDir,
        partPath,
        release: releaseDirectory,
        received: 0,
        lastActivity: this.now(),
        writing: false,
      });
      inserted = true;
      return { uploadId, chunkBytes: this.chunkBytes };
    } catch (error) {
      if (!inserted) release?.();
      throw error;
    } finally {
      this.pendingCreates -= 1;
    }
  }

  async append(
    uploadId: string,
    offset: number,
    data: Uint8Array,
  ): Promise<AttachmentUploadAppendResult> {
    await this.sweep();
    const session = this.sessions.get(uploadId);
    if (!session) throw uploadNotFound();
    if (data.byteLength === 0) throw invalidAttachment("The attachment chunk is empty.");
    if (data.byteLength > this.chunkBytes) {
      throw new AttachmentUploadSessionError(
        "attachment_too_large",
        413,
        "The attachment is too large.",
      );
    }
    if (session.writing) {
      throw new AttachmentUploadSessionError(
        "attachment_upload_offset_mismatch",
        409,
        "An attachment chunk is already in progress.",
      );
    }
    if (!Number.isSafeInteger(offset) || offset < 0 || offset !== session.received) {
      throw new AttachmentUploadSessionError(
        "attachment_upload_offset_mismatch",
        409,
        "The attachment chunk offset does not match the bytes already received.",
      );
    }
    if (offset + data.byteLength > session.size) {
      throw new AttachmentUploadSessionError(
        "attachment_too_large",
        413,
        "The attachment chunk exceeds the declared size.",
      );
    }
    session.writing = true;
    session.lastActivity = this.now();
    try {
      try {
        await writeChunkAt(session.partPath, session.received, data);
      } catch (error) {
        await truncate(session.partPath, session.received).catch(() => undefined);
        throw error;
      }
      session.received += data.byteLength;
      if (session.received === session.size) {
        try {
          const path = await this.finalize(session);
          return { received: session.received, path };
        } catch (error) {
          await this.discard(session);
          throw error;
        }
      }
      return { received: session.received };
    } finally {
      session.writing = false;
    }
  }

  async cancel(uploadId: string): Promise<void> {
    const session = this.sessions.get(uploadId);
    if (!session) throw uploadNotFound();
    if (session.writing) {
      throw new AttachmentUploadSessionError(
        "attachment_upload_offset_mismatch",
        409,
        "An attachment chunk is already in progress.",
      );
    }
    await this.discard(session);
  }

  async dispose(): Promise<void> {
    const pending = [...this.sessions.values()];
    for (const session of pending) {
      session.writing = false;
      await this.discard(session);
    }
  }

  private async sweep(): Promise<void> {
    const now = this.now();
    const expired = [...this.sessions.values()].filter(
      (session) => !session.writing && now - session.lastActivity > this.idleTtlMs,
    );
    for (const session of expired) await this.discard(session);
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
    await unlink(session.partPath).catch((error: NodeJS.ErrnoException) => {
      if (error?.code !== "ENOENT") throw error;
    });
  }

  private async finalize(session: UploadSession): Promise<string> {
    const planned = sanitizedAttachmentName(session.name);
    const path = await claimAttachmentPart(session.partPath, session.threadDir, planned);
    if (this.sessions.delete(session.uploadId)) session.release();
    await unlink(session.partPath).catch((error: NodeJS.ErrnoException) => {
      if (error?.code !== "ENOENT") throw error;
    });
    return path;
  }
}

async function writeChunkAt(partPath: string, position: number, data: Uint8Array): Promise<void> {
  const handle = await open(partPath, "r+");
  try {
    const payload = Buffer.from(data);
    let written = 0;
    while (written < payload.byteLength) {
      const { bytesWritten } = await handle.write(
        payload,
        written,
        payload.byteLength - written,
        position + written,
      );
      if (bytesWritten <= 0) throw new Error("Attachment chunk write made no progress.");
      written += bytesWritten;
    }
  } finally {
    await handle.close();
  }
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
