const pendingDirectories = new Map<string, number>();

export function sanitizeAttachmentPathPart(value: string): string {
  return value.replace(/[<>:"/\\|?*]/g, "-");
}

/** Shared by writers and reclamation. Preserve the existing on-disk naming format. */
export function getThreadAttachmentDirName(threadId: string): string {
  const pathPart = sanitizeAttachmentPathPart(threadId).slice(0, 12);
  return pathPart === "." || pathPart === ".." ? "--" : pathPart;
}

/** Keep pre-creation copies owned until their thread row is committed. */
export function retainThreadAttachmentDirectory(threadId: string): () => void {
  const name = getThreadAttachmentDirName(threadId);
  pendingDirectories.set(name, (pendingDirectories.get(name) ?? 0) + 1);
  return () => {
    const remaining = pendingDirectories.get(name)! - 1;
    if (remaining === 0) pendingDirectories.delete(name);
    else pendingDirectories.set(name, remaining);
  };
}

export function pendingAttachmentDirectoryNames(): Iterable<string> {
  return pendingDirectories.keys();
}
