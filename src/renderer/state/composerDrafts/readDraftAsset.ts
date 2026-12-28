import { readBridge } from "@/renderer/bridge";
import { readElectronHostBridge } from "@/renderer/clientRuntime";
import { clientDraftImportUrl } from "@/shared/clientDraftAssets";
import { toLocalFileUrl } from "@/shared/promptContent";
import { readClientDraftAsset, stageClientDraftAsset } from "./clientDraftDatabase";
import {
  clientDraftAttachmentTooLargeError,
  isClientDraftAttachmentTooLarge,
} from "./persistenceError";

export interface DraftAssetReference {
  path: string;
  name: string;
  mimeType?: string | undefined;
  source?: { path?: string | undefined; remoteServerId?: string | undefined } | undefined;
}

let cachedTokenLoader: (() => Promise<string>) | undefined;
let cachedTokenPromise: Promise<string> | undefined;

function readDraftImportToken(loader: () => Promise<string>): Promise<string> {
  if (cachedTokenLoader !== loader || !cachedTokenPromise) {
    cachedTokenLoader = loader;
    const pending = loader().catch((error: unknown) => {
      if (cachedTokenPromise === pending) cachedTokenPromise = undefined;
      throw error;
    });
    cachedTokenPromise = pending;
  }
  return cachedTokenPromise;
}

export function canReadNativeClientDraftFile(): boolean {
  return (
    typeof readElectronHostBridge()?.getClientDraftImportToken === "function" ||
    typeof readBridge()?.readClientDraftFile === "function"
  );
}

/**
 * Reads a file from this desktop's disk into a client-owned Blob up to
 * `MAX_CLIENT_DRAFT_ATTACHMENT_BYTES`. In Electron, streams through the
 * privileged `poracode-local://` protocol handler using a per-launch preload
 * capability token so large files never cross single-message IPC or buffer in
 * full on the JS heap.
 */
export async function readNativeClientDraftFile(
  originalPath: string,
  name: string,
  mimeType = "application/octet-stream",
): Promise<Blob> {
  const tokenLoader = readElectronHostBridge()?.getClientDraftImportToken;
  if (typeof tokenLoader === "function") {
    const token = await readDraftImportToken(tokenLoader);
    const response = await fetch(clientDraftImportUrl(toLocalFileUrl(originalPath), token));
    if (response.status === 413) {
      throw clientDraftAttachmentTooLargeError(name);
    }
    if (!response.ok) {
      throw new Error(`Failed to read local draft file (HTTP ${response.status}).`);
    }
    const blob = await response.blob();
    return blob.type === mimeType ? blob : blob.slice(0, blob.size, mimeType);
  }
  const data = await readBridge().readClientDraftFile({ url: toLocalFileUrl(originalPath) });
  return new Blob([Uint8Array.from(data)], { type: mimeType });
}

/** Resume a native import interrupted before its bytes committed locally. */
export async function readDraftAsset(reference: DraftAssetReference) {
  try {
    return await readClientDraftAsset(reference.path);
  } catch (error) {
    if (isClientDraftAttachmentTooLarge(error)) throw error;
    const original = reference.source?.path;
    if (!original || reference.source?.remoteServerId || !canReadNativeClientDraftFile()) {
      throw error;
    }
    const blob = await readNativeClientDraftFile(
      original,
      reference.name,
      reference.mimeType ?? "application/octet-stream",
    );
    const stored = stageClientDraftAsset(blob, reference.name, reference.path);
    await stored.saved;
    return readClientDraftAsset(stored.path);
  }
}
