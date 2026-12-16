import { randomUUID } from "node:crypto";
import type { SshConnectionConfig } from "@/shared/ssh";
import {
  SSH_COMMAND_TIMEOUT_MS,
  SSH_INSTALL_LOCK_WAIT_MS,
  SSH_INSTALL_TIMEOUT_MS,
} from "@/shared/sshBootstrap";
import {
  INSTALL_REMOTE_RUNTIME_SCRIPT,
  PREPARE_REMOTE_UPLOAD_SCRIPT,
  PROBE_REMOTE_RUNTIME_SCRIPT,
} from "@/shared/sshRemoteScripts";
import type { SshKnownHostsPolicy } from "./sshHostKeyTrust";
import { HostdSshTrustTransport } from "./nativeSshTrustTransport";

export interface NativeSshRuntimeInstallOptions {
  readonly connection: SshConnectionConfig;
  readonly archivePath: string;
  readonly archiveSha256: string;
  readonly hash: string;
  readonly cacheDir: string;
  readonly sshCommand?: string;
  readonly scpCommand?: string;
  readonly sshConfigFile?: string;
  readonly knownHosts?: SshKnownHostsPolicy;
  readonly lockWaitMs?: number;
  readonly signal?: AbortSignal;
}

/** Native hostd owns the probe, unique upload, transfer and locked install. */
export async function ensureRemoteRuntimeInstalled(
  options: NativeSshRuntimeInstallOptions,
): Promise<{ readonly installed: boolean }> {
  const transport = new HostdSshTrustTransport();
  try {
    return await transport.invoke<{ installed: boolean }>(
      "host.ssh.runtime.install",
      {
        target: options.connection.target,
        ...(options.connection.port === undefined ? {} : { port: options.connection.port }),
        ...(options.connection.identityFile === undefined
          ? {}
          : { identityFile: options.connection.identityFile }),
        ...(options.connection.hostKeyFingerprint === undefined
          ? {}
          : { hostKeyFingerprint: options.connection.hostKeyFingerprint }),
        ...(options.sshCommand ? { sshCommand: options.sshCommand } : {}),
        ...(options.scpCommand ? { scpCommand: options.scpCommand } : {}),
        ...(options.sshConfigFile ? { sshConfigFile: options.sshConfigFile } : {}),
        ...(options.knownHosts ? { knownHosts: options.knownHosts } : {}),
        archivePath: options.archivePath,
        archiveSha256: options.archiveSha256,
        cacheDir: options.cacheDir,
        hash: options.hash,
        uploadId: randomUUID(),
        lockWaitMs: options.lockWaitMs ?? SSH_INSTALL_LOCK_WAIT_MS,
        commandTimeoutMs: SSH_COMMAND_TIMEOUT_MS,
        installTimeoutMs: SSH_INSTALL_TIMEOUT_MS,
        probeScript: PROBE_REMOTE_RUNTIME_SCRIPT,
        prepareScript: PREPARE_REMOTE_UPLOAD_SCRIPT,
        installScript: INSTALL_REMOTE_RUNTIME_SCRIPT,
      },
      options.signal,
    );
  } finally {
    await transport.dispose();
  }
}
