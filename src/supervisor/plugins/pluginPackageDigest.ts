import { spawnSync } from "node:child_process";
import { tryResolveHostdBinary } from "@/shared/native/hostdBinary";

const DIGEST_PATTERN = /^[a-f0-9]{64}$/u;
const SYNC_TIMEOUT_MS = 120_000;
const SYNC_OUTPUT_LIMIT_BYTES = 64 * 1024;
const SAFE_DIGEST_ERRORS = new Map([
  [
    "Linked package roots are not supported by the installer.",
    "Linked package roots are not supported by the installer.",
  ],
  [
    "linked package roots are not supported by the installer",
    "Linked package roots are not supported by the installer.",
  ],
  [
    "Linked package files are not supported by the installer.",
    "Linked package files are not supported by the installer.",
  ],
  [
    "linked package files are not supported by the installer",
    "Linked package files are not supported by the installer.",
  ],
  ["Unsupported package file type.", "Unsupported package file type."],
  ["unsupported package file type", "Unsupported package file type."],
  ["Plugin package exceeds installation limits.", "Plugin package exceeds installation limits."],
  ["plugin package exceeds installation limits", "Plugin package exceeds installation limits."],
  ["Plugin package could not be read.", "Plugin package could not be read."],
  ["Plugin package could not be inspected.", "Plugin package could not be inspected."],
  ["Plugin package file could not be read.", "Plugin package file could not be read."],
  ["Plugin package file changed during digest.", "Plugin package file changed during digest."],
  ["Plugin package root is not a directory.", "Plugin package root is not a directory."],
  ["Invalid plugin package root.", "Invalid plugin package root."],
  ["Unsupported package filename.", "Unsupported package filename."],
]);

export interface NativePluginPackageDigest {
  readonly digest: string;
}

type NativePluginDigestReader = (root: string) => Promise<unknown>;
let nativePluginDigestReader: NativePluginDigestReader | undefined;

/** Installed by the supervisor's private native-host channel. */
export function bindNativePluginDigest(reader: NativePluginDigestReader): () => void {
  nativePluginDigestReader = reader;
  return () => {
    if (nativePluginDigestReader === reader) nativePluginDigestReader = undefined;
  };
}

function parseDigestReply(value: unknown): NativePluginPackageDigest {
  const digest =
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === 1 &&
    Object.hasOwn(value, "digest")
      ? (value as Record<string, unknown>).digest
      : undefined;
  if (typeof digest !== "string" || !DIGEST_PATTERN.test(digest)) {
    throw new Error("Native plugin package digest returned an invalid response.");
  }
  return { digest };
}

/** Asynchronous digest through the owning private native-supervisor channel. */
export async function pluginPackageDigestAsync(root: string): Promise<string> {
  const reader = nativePluginDigestReader;
  if (!reader) throw new Error("Native plugin package digest service is unavailable.");
  const reply = parseDigestReply(await reader(root));
  return reply.digest;
}

/**
 * Synchronous digest for installer recovery checks that must finish before
 * construction returns. The native hostd command owns traversal and hashing;
 * this adapter has no filesystem hashing fallback.
 */
export function pluginPackageDigestSync(root: string): string {
  const hostd = tryResolveHostdBinary();
  if (!hostd) throw new Error("Native plugin package digest service is unavailable.");
  const result = spawnSync(hostd, ["--plugin-digest-stdio"], {
    input: `${JSON.stringify({ root })}\n`,
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    timeout: SYNC_TIMEOUT_MS,
    maxBuffer: SYNC_OUTPUT_LIMIT_BYTES,
  });
  if (result.error || result.status !== 0) {
    const stderr = result.stderr.trim();
    const diagnostic = stderr.startsWith("poracode-hostd: ")
      ? stderr.slice("poracode-hostd: ".length)
      : stderr;
    const message = SAFE_DIGEST_ERRORS.get(diagnostic);
    if (message) throw new Error(message);
    throw new Error("Native plugin package digest failed.");
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(result.stdout);
  } catch {
    throw new Error("Native plugin package digest returned an invalid response.");
  }
  return parseDigestReply(decoded).digest;
}
