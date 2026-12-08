/**
 * Chunked attachment upload capability version. Additive on remote protocol
 * 16: older hosts omit the capability and clients stay on the single-request route.
 * The in-progress cap below is also additive on version 1: the capability
 * object is unchanged, and `attachment_upload_limit` is a free-form error code
 * on the existing HTTP error body, so older clients still parse the refusal.
 */
export const CHUNKED_ATTACHMENT_UPLOAD_VERSION = 1;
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
