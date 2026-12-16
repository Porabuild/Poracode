import type { NativeSshTrustTransport } from "./nativeSshTrustTransport";

/**
 * Host-key trust for host-owned environments (ADR §4).
 *
 * Trust is established before any authenticated provision/connect:
 * 1. a trusted OpenSSH known-hosts entry for the resolved target may establish
 *    it automatically (recorded as an observation), or
 * 2. an unauthenticated probe returns the offered fingerprints and the operator
 *    explicitly accepts one (manage-authorized), or
 * 3. the environment already records an observation/pin; the accepted key
 *    material is then enforced by a per-environment known-hosts file with
 *    `StrictHostKeyChecking=yes`.
 *
 * Native hostd resolves SSH config, probes offered public keys and reads
 * system trust. A probe never authorizes install or exec. Accepted keys are
 * written only to the per-environment known-hosts file.
 */

export interface SshKnownHostsPolicy {
  /**
   * The per-environment known-hosts file. Strict checking means the accepted
   * key material is the only trust anchor for this connection, so a changed
   * host key fails closed.
   */
  readonly userKnownHostsFile: string;
  readonly strict: true;
}

export interface SshResolvedTarget {
  readonly host: string;
  readonly port: number;
  /** Effective `HostKeyAlias` from the OpenSSH configuration, when set. */
  readonly hostKeyAlias?: string;
  /** The name OpenSSH looks up in known-hosts for this target. */
  readonly lookupName: string;
}

export interface SshHostKeyObservation {
  readonly keyType: string;
  readonly keyBlob: string;
  readonly fingerprint: string;
  /** The host field as read from the scanned/known-hosts line. */
  readonly hostField: string;
}

export interface SshHostKeyProbe {
  readonly target: SshResolvedTarget;
  /** Every offered key, most-preferred first. */
  readonly observations: readonly SshHostKeyObservation[];
  readonly preferred: SshHostKeyObservation;
}

export interface SshSystemTrust {
  readonly lookupName: string;
  readonly observations: readonly SshHostKeyObservation[];
}

export type SshHostKeyTrustErrorCode = "target-unresolved" | "probe-failed" | "mismatch";
const DEFAULT_COMMAND_TIMEOUT_MS = 15_000;

/** Fixed, bounded trust failures; the caller maps these to public error codes. */
export class SshHostKeyTrustError extends Error {
  constructor(
    readonly code: SshHostKeyTrustErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SshHostKeyTrustError";
  }
}

export interface SshHostKeyTrustOptions {
  readonly nativeTransport: NativeSshTrustTransport;
  readonly sshCommand?: string;
  readonly keyscanCommand?: string;
  readonly keygenCommand?: string;
  readonly sshConfigFile?: string;
  readonly commandTimeoutMs?: number;
}

export class SshHostKeyTrust {
  private readonly nativeTransport: NativeSshTrustTransport;
  private readonly sshCommand: string;
  private readonly keyscanCommand: string;
  private readonly keygenCommand: string;
  private readonly sshConfigFile: string | undefined;
  private readonly commandTimeoutMs: number;

  constructor(options: SshHostKeyTrustOptions) {
    this.nativeTransport = options.nativeTransport;
    this.sshCommand = options.sshCommand ?? (process.platform === "win32" ? "ssh.exe" : "ssh");
    this.keyscanCommand =
      options.keyscanCommand ?? (process.platform === "win32" ? "ssh-keyscan.exe" : "ssh-keyscan");
    this.keygenCommand =
      options.keygenCommand ?? (process.platform === "win32" ? "ssh-keygen.exe" : "ssh-keygen");
    this.sshConfigFile = options.sshConfigFile;
    this.commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  }

  /**
   * Resolve `[user@]host` (and an optional explicit port) through the user's
   * OpenSSH configuration without connecting: config aliases expand to their
   * effective hostname/port and `HostKeyAlias`.
   */
  async resolveTarget(
    connection: { readonly target: string; readonly port?: number },
    signal?: AbortSignal,
  ): Promise<SshResolvedTarget> {
    try {
      return await this.nativeTransport.invoke<SshResolvedTarget>(
        "host.ssh.resolveTarget",
        {
          target: connection.target,
          ...(connection.port === undefined ? {} : { port: connection.port }),
          ...(this.sshConfigFile === undefined ? {} : { sshConfigFile: this.sshConfigFile }),
          sshCommand: this.sshCommand,
          timeoutMs: this.commandTimeoutMs,
        },
        signal,
      );
    } catch (cause) {
      if (signal?.aborted && cause instanceof Error) throw cause;
      if (
        !(cause instanceof Error) ||
        cause.message !== "The SSH target could not be resolved to a host and port."
      )
        throw cause;
      throw new SshHostKeyTrustError(
        "target-unresolved",
        "The SSH target could not be resolved to a host and port.",
      );
    }
  }

  /**
   * Fetch the host keys offered by the target. This is an unauthenticated
   * public-key fetch; it performs no login, install, or exec.
   */
  async probe(target: SshResolvedTarget, signal?: AbortSignal): Promise<SshHostKeyProbe> {
    try {
      const result = await this.nativeTransport.invoke<{
        observations: SshHostKeyObservation[];
        preferred: SshHostKeyObservation;
      }>(
        "host.ssh.probe",
        {
          host: target.host,
          port: target.port,
          keyscanCommand: this.keyscanCommand,
          timeoutMs: this.commandTimeoutMs,
        },
        signal,
      );
      return { target, ...result };
    } catch (cause) {
      if (signal?.aborted && cause instanceof Error) throw cause;
      if (
        !(cause instanceof Error) ||
        cause.message !== "The SSH host did not offer a usable host key."
      )
        throw cause;
      throw new SshHostKeyTrustError(
        "probe-failed",
        "The SSH host did not offer a usable host key.",
      );
    }
  }

  /**
   * Look for an existing trusted system known-hosts entry for the resolved
   * target. An entry found here may establish trust without operator
   * confirmation (ADR §4); the returned key material is what gets enforced.
   */
  async readSystemTrust(target: SshResolvedTarget, signal?: AbortSignal): Promise<SshSystemTrust> {
    return this.nativeTransport.invoke<SshSystemTrust>(
      "host.ssh.readSystemTrust",
      {
        lookupName: target.lookupName,
        keygenCommand: this.keygenCommand,
        timeoutMs: this.commandTimeoutMs,
      },
      signal,
    );
  }

  /** One known-hosts line for an accepted key, under the target's lookup name. */
  knownHostsLine(observation: SshHostKeyObservation, target: SshResolvedTarget): string {
    return `${target.lookupName} ${observation.keyType} ${observation.keyBlob}`;
  }

  /**
   * Write (replace) the per-environment known-hosts file with exactly the
   * accepted lines. The file is owner-only and is the only trust material the
   * strict policy consults; it never touches the user's system known-hosts.
   */
  async writeKnownHostsFile(path: string, lines: readonly string[]): Promise<void> {
    await this.nativeTransport.invoke("host.ssh.writeKnownHosts", { path, lines });
  }
}
