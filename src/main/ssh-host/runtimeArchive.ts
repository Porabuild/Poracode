import { RUNTIME_BUILD_SOURCE_HASH } from "@/shared/runtimeBuildIdentity";
import { HostdSshTrustTransport } from "./nativeSshTrustTransport";
import { sshRuntimeVersion, type SshRuntimeBundle } from "./runtimeBundleShared";

export const SSH_RUNTIME_ARCHIVE_MANIFEST_VERSION = 1 as const;
export const SSH_RUNTIME_ARCHIVE_MANIFEST_FILE = "manifest.json";
export const SSH_RUNTIME_ARCHIVE_MAX_BYTES = 64 * 1024 * 1024;

export interface PreassembledSshRuntimeArchiveResult {
  readonly bundle: SshRuntimeBundle | null;
  readonly staleReason?: string;
}

/** Native hostd strictly validates the manifest and hashes the archive bytes. */
export async function readPreassembledSshRuntimeArchive(
  archiveDir: string | undefined,
  signal?: AbortSignal,
): Promise<PreassembledSshRuntimeArchiveResult> {
  if (!archiveDir) return { bundle: null };
  const transport = new HostdSshTrustTransport();
  try {
    return await transport.invoke<PreassembledSshRuntimeArchiveResult>(
      "host.ssh.archive.read",
      {
        archiveDir,
        sourceHash: RUNTIME_BUILD_SOURCE_HASH,
        version: sshRuntimeVersion(),
      },
      signal,
    );
  } finally {
    await transport.dispose();
  }
}
