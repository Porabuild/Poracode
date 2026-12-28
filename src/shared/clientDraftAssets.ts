import { MAX_CHUNKED_ATTACHMENT_BYTES } from "./attachmentUpload";

export const CLIENT_ASSET_PREFIX = "poracode-draft-asset:";
const LOCAL_FILE_URL_RE = /^(?:poracode|lightcode)-local:\/\//;
const DRAFT_IMPORT_PARAM = "draftImport";

/** True when `path` identifies a client-staged draft asset URI. */
export function isClientDraftAsset(path: string): boolean {
  return path.startsWith(CLIENT_ASSET_PREFIX);
}

/** True when `url` uses one of the desktop local-file custom protocol schemes. */
export function isLocalFileUrl(url: string): boolean {
  return LOCAL_FILE_URL_RE.test(url);
}

/**
 * Streaming bounded-import form of a desktop `poracode-local://` file URL.
 * Carries the per-launch preload capability token so only the Electron renderer
 * can read local files up to {@link MAX_CLIENT_DRAFT_ATTACHMENT_BYTES}.
 * Transient only — never persist these URLs.
 */
export function clientDraftImportUrl(localFileUrl: string, token: string): string {
  if (!isLocalFileUrl(localFileUrl) || !token) {
    throw new Error("Unsupported local file URL");
  }
  const parsed = new URL(localFileUrl);
  parsed.searchParams.set(DRAFT_IMPORT_PARAM, token);
  return parsed.href;
}

/** Extracts the draft-import capability token from a `poracode-local://` URL, if present. */
export function readClientDraftImportToken(url: string): string | null {
  if (!isLocalFileUrl(url)) return null;
  try {
    return new URL(url).searchParams.get(DRAFT_IMPORT_PARAM);
  } catch {
    return null;
  }
}

/** True when a `poracode-local://` request targets the bounded client-draft file import route. */
export function isClientDraftImportUrl(url: string): boolean {
  return readClientDraftImportToken(url) !== null;
}

/** Client imports match the existing HTTP attachment/image byte limit. */
export const MAX_CLIENT_DRAFT_ASSET_BYTES = 20 * 1024 * 1024;
/** Composer attachments may be staged up to the chunked-upload maximum. */
export const MAX_CLIENT_DRAFT_ATTACHMENT_BYTES = MAX_CHUNKED_ATTACHMENT_BYTES;
