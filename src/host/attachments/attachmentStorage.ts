import { join } from "node:path";
import type { PoracodePaths } from "@/shared/poracodePaths";
import { saveAttachmentWithNativeUploads } from "./attachmentUploadSessions";
import { getThreadAttachmentDirName } from "./attachmentStorageState";

export {
  getThreadAttachmentDirName,
  pendingAttachmentDirectoryNames,
  retainThreadAttachmentDirectory,
  sanitizeAttachmentPathPart,
} from "./attachmentStorageState";

export function getThreadAttachmentDir(
  paths: Pick<PoracodePaths, "attachmentsDir">,
  threadId: string,
): string {
  return join(paths.attachmentsDir, getThreadAttachmentDirName(threadId));
}

/** Persist an uploaded or copied file through the managed host's bounded writer. */
export async function saveUploadedAttachmentFile(
  paths: Pick<PoracodePaths, "attachmentsDir">,
  payload: { threadId: string; data: Uint8Array; fileName: string },
): Promise<string> {
  return saveAttachmentWithNativeUploads(paths, {
    threadId: payload.threadId,
    fileName: payload.fileName,
    data: payload.data,
  });
}
