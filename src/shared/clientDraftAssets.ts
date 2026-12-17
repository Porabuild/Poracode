import { MAX_CHUNKED_ATTACHMENT_BYTES } from "./attachmentUpload";

export const CLIENT_ASSET_PREFIX = "poracode-draft-asset:";

/** True when `path` identifies a client-staged draft asset URI. */
export function isClientDraftAsset(path: string): boolean {
  return path.startsWith(CLIENT_ASSET_PREFIX);
}

/** Client imports match the existing HTTP attachment/image byte limit. */
export const MAX_CLIENT_DRAFT_ASSET_BYTES = 20 * 1024 * 1024;
/** Composer attachments may be staged up to the chunked-upload maximum. */
export const MAX_CLIENT_DRAFT_ATTACHMENT_BYTES = MAX_CHUNKED_ATTACHMENT_BYTES;
