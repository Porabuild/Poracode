/**
 * Chunked attachment upload capability versions. Additive on remote protocol
 * 16: older hosts omit the capability and clients stay on the single-request route.
 * Version 1 uploads one chunk at a time. Version 2 is the same routes with
 * several chunks in flight (`maxParallelChunks`, absent means 1); a host that
 * advertises `[1, 2]` serves both, and a client that does not know version 2
 * keeps uploading sequentially. The in-progress cap below is also additive:
 * `attachment_upload_limit` and `attachment_upload_busy` are free-form error
 * codes on the existing HTTP error body, so older clients still parse the refusal.
 */
export const CHUNKED_ATTACHMENT_UPLOAD_VERSION = 1;
/** Chunked upload version whose chunks may be sent in parallel, in any order. */
export const PARALLEL_CHUNKED_ATTACHMENT_UPLOAD_VERSION = 2;
/** Most chunk writes one upload runs concurrently; also the client's ceiling. */
export const MAX_PARALLEL_ATTACHMENT_CHUNKS = 4;
/** Largest file a chunked upload may declare (2 GiB). */
export const MAX_CHUNKED_ATTACHMENT_BYTES = 2 * 1024 ** 3;
/** Maximum bytes accepted in one chunk request. */
export const ATTACHMENT_UPLOAD_CHUNK_BYTES = 4 * 1024 * 1024;
/** In-progress chunked uploads one host session table will stage at once. */
export const MAX_ACTIVE_ATTACHMENT_UPLOADS = 16;
/** Files at or below this size keep the existing single-request attachment route. */
export const SINGLE_REQUEST_ATTACHMENT_BYTES = 20 * 1024 * 1024;

/**
 * The paired host cannot accept this file. `host-outdated` means the host does
 * not advertise chunked uploads (pre-upgrade peers stay at 20 MiB). `limit`
 * means the file is above the advertised or absolute maximum.
 */
export class RemoteAttachmentTooLargeError extends Error {
  readonly fileName: string;
  readonly limitBytes: number;
  readonly reason: "host-outdated" | "limit";

  constructor(fileName: string, limitBytes: number, reason: "host-outdated" | "limit") {
    super(
      reason === "host-outdated"
        ? `${fileName} is larger than this host can accept (${limitBytes} bytes).`
        : `${fileName} is larger than the attachment limit (${limitBytes} bytes).`,
    );
    this.name = "RemoteAttachmentTooLargeError";
    this.fileName = fileName;
    this.limitBytes = limitBytes;
    this.reason = reason;
  }
}
