import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { writeFileAtomicAsync } from "@/shared/atomicFileAsync";
import type {
  SshHostKeyObservation,
  SshHostKeyProbe,
  SshResolvedTarget,
  SshSystemTrust,
} from "./sshHostKeyTrust";
import type { NativeSshTrustTransport } from "./nativeSshTrustTransport";

/** Test-only command seam used to exercise the native transport contract. */
export interface SshCommandExecutorFixture {
  run(
    command: string,
    args: readonly string[],
    options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
  ): Promise<{ readonly stdout: string; readonly stderr: string }>;
}

const KNOWN_KEY_TYPES = new Set([
  "ssh-ed25519",
  "ecdsa-sha2-nistp256",
  "ecdsa-sha2-nistp384",
  "ecdsa-sha2-nistp521",
  "rsa-sha2-512",
  "rsa-sha2-256",
  "ssh-rsa",
  "ssh-dss",
]);

export function sshKeyFingerprint(keyBlob: string): string | null {
  if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(keyBlob)) return null;
  try {
    const digest = createHash("sha256").update(Buffer.from(keyBlob, "base64")).digest("base64");
    return `SHA256:${digest.replace(/=+$/u, "")}`;
  } catch {
    return null;
  }
}

function preference(type: string): number {
  return (
    (
      {
        "ssh-ed25519": 0,
        "ecdsa-sha2-nistp256": 1,
        "rsa-sha2-512": 2,
        "rsa-sha2-256": 3,
        "ssh-rsa": 4,
      } as Record<string, number>
    )[type] ?? 5
  );
}

export function parseHostKeyObservations(text: string): readonly SshHostKeyObservation[] {
  const observations: SshHostKeyObservation[] = [];
  for (const raw of text.split(/\r?\n/u)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const [hostField, keyType, keyBlob] = line.split(/\s+/u);
    if (
      !hostField ||
      !keyType ||
      !keyBlob ||
      hostField.startsWith("@") ||
      !KNOWN_KEY_TYPES.has(keyType)
    )
      continue;
    if (!/^[A-Za-z0-9][A-Za-z0-9@._-]*$/u.test(keyType)) continue;
    const fingerprint = sshKeyFingerprint(keyBlob);
    if (
      !fingerprint ||
      observations.some((item) => item.keyType === keyType && item.fingerprint === fingerprint)
    )
      continue;
    observations.push({ hostField, keyType, keyBlob, fingerprint });
  }
  return observations.sort(
    (a, b) => preference(a.keyType) - preference(b.keyType) || a.keyType.localeCompare(b.keyType),
  );
}

export interface ParsedSshTargetConfigFixture {
  readonly host: string;
  readonly port: number;
  readonly hostKeyAlias?: string;
}

export function parseSshResolvedConfig(stdout: string): ParsedSshTargetConfigFixture | null {
  let host: string | undefined;
  let port: number | undefined;
  let hostKeyAlias: string | undefined;
  for (const raw of stdout.split(/\r?\n/u)) {
    const line = raw.trim();
    const separator = line.search(/\s/u);
    if (!line || line.startsWith("#") || separator <= 0) continue;
    const key = line.slice(0, separator).toLowerCase();
    const value = line
      .slice(separator + 1)
      .trim()
      .replace(/^"(.*)"$/u, "$1");
    if (key === "hostname" && value) host = value;
    else if (key === "hostkeyalias" && value) hostKeyAlias = value;
    else if (key === "port") {
      const parsed = Number.parseInt(value, 10);
      if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65_535) port = parsed;
    }
  }
  return host === undefined || port === undefined
    ? null
    : { host, port, ...(hostKeyAlias === undefined ? {} : { hostKeyAlias }) };
}

export function sshKnownHostsLookupName(config: ParsedSshTargetConfigFixture): string {
  return (
    config.hostKeyAlias ?? (config.port === 22 ? config.host : `[${config.host}]:${config.port}`)
  );
}

export function createCommandBackedSshTrustFixture(options: {
  readonly executor: SshCommandExecutorFixture;
  readonly sshCommand?: string;
  readonly keyscanCommand?: string;
  readonly keygenCommand?: string;
  readonly sshConfigFile?: string;
  readonly commandTimeoutMs?: number;
  readonly systemKnownHostsFiles?: readonly string[];
}): NativeSshTrustTransport {
  const ssh = options.sshCommand ?? (process.platform === "win32" ? "ssh.exe" : "ssh");
  const keyscan =
    options.keyscanCommand ?? (process.platform === "win32" ? "ssh-keyscan.exe" : "ssh-keyscan");
  const keygen =
    options.keygenCommand ?? (process.platform === "win32" ? "ssh-keygen.exe" : "ssh-keygen");
  const timeoutMs = options.commandTimeoutMs ?? 15_000;
  const knownHosts = options.systemKnownHostsFiles ?? [`${homedir()}/.ssh/known_hosts`];
  const run = (command: string, args: readonly string[], signal?: AbortSignal) =>
    options.executor.run(command, args, {
      timeoutMs,
      ...(signal === undefined ? {} : { signal }),
    });
  return {
    async invoke<T>(
      op: Parameters<NativeSshTrustTransport["invoke"]>[0],
      params: Record<string, unknown>,
      signal?: AbortSignal,
    ): Promise<T> {
      let result: unknown;
      if (op === "host.ssh.resolveTarget") {
        const args = [
          "-G",
          ...(options.sshConfigFile ? ["-F", options.sshConfigFile] : []),
          ...(typeof params.port === "number" ? ["-p", String(params.port)] : []),
          String(params.target),
        ];
        const output = await run(ssh, args, signal);
        const parsed = parseSshResolvedConfig(output.stdout);
        if (!parsed) throw new Error("The SSH target could not be resolved to a host and port.");
        result = { ...parsed, lookupName: sshKnownHostsLookupName(parsed) };
      } else if (op === "host.ssh.probe") {
        const seconds = Math.max(1, Math.ceil(timeoutMs / 1000));
        const output = await run(
          keyscan,
          ["-T", String(seconds), "-p", String(params.port), String(params.host)],
          signal,
        );
        const observations = parseHostKeyObservations(output.stdout);
        if (!observations.length) throw new Error("The SSH host did not offer a usable host key.");
        result = { observations, preferred: observations[0]! } satisfies Pick<
          SshHostKeyProbe,
          "observations" | "preferred"
        >;
      } else if (op === "host.ssh.readSystemTrust") {
        const observations: SshHostKeyObservation[] = [];
        for (const file of knownHosts) {
          try {
            const output = await run(keygen, ["-F", String(params.lookupName), "-f", file], signal);
            for (const item of parseHostKeyObservations(output.stdout)) {
              if (
                !observations.some(
                  (old) => old.keyType === item.keyType && old.fingerprint === item.fingerprint,
                )
              )
                observations.push(item);
            }
          } catch (error) {
            if (signal?.aborted) throw error;
          }
        }
        observations.sort(
          (a, b) =>
            preference(a.keyType) - preference(b.keyType) || a.keyType.localeCompare(b.keyType),
        );
        result = { lookupName: String(params.lookupName), observations } satisfies SshSystemTrust;
      } else {
        const filePath = String(params.path);
        const lines = params.lines as readonly string[];
        await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
        await writeFileAtomicAsync(
          filePath,
          [
            "# Poracode environment host keys (accepted).",
            "# Regenerated by an explicit manage re-trust; edits are not preserved.",
            ...lines,
            "",
          ].join("\n"),
          { encoding: "utf8", mode: 0o600 },
        );
        result = { written: true };
      }
      return result as T;
    },
    async dispose() {},
  };
}
