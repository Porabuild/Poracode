import { join } from "node:path";
import type { PoracodePaths } from "@/shared/poracodePaths";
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
