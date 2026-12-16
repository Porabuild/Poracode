import { tryResolveHostdBinary } from "@/shared/native/hostdBinary";
import { runNativeCommand } from "@/shared/native/runNativeCommand";

export type PublicRegistryRequest =
  | { readonly source: "acp-registry" }
  | {
      readonly source: "npm-latest" | "npm-versions" | "homebrew-formula" | "homebrew-cask";
      readonly target: string;
    }
  | { readonly source: "agent-version"; readonly url: string };

export interface PublicRegistryResponse {
  readonly status: number;
  readonly body: Buffer;
}

interface NativeReply {
  readonly ok?: unknown;
  readonly status?: unknown;
  readonly bodyBase64?: unknown;
  readonly error?: unknown;
}

const MAX_NATIVE_STDOUT_BYTES = 12 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const NATIVE_REQUEST_TIMEOUT_MS = 10_000;

/**
 * Fetch one compiled public registry/version endpoint through hostd's native
 * TLS client. The native protocol accepts endpoint selectors, never headers,
 * credentials, or arbitrary URLs (except an exact compiled allowlist for
 * built-in agent version feeds).
 */
export async function fetchPublicRegistry(
  request: PublicRegistryRequest,
): Promise<PublicRegistryResponse> {
  const binary = tryResolveHostdBinary();
  if (!binary) throw new Error("Native public registry transport is unavailable.");
  const { stdout } = await runNativeCommand(binary, ["--provider-registry-stdio"], {
    input: JSON.stringify(request),
    timeout: NATIVE_REQUEST_TIMEOUT_MS,
    maxBuffer: MAX_NATIVE_STDOUT_BYTES,
    env: nativeFetchEnvironment(),
  });
  let reply: NativeReply;
  try {
    const parsed: unknown = JSON.parse(stdout);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("not an object");
    }
    reply = parsed as NativeReply;
  } catch {
    throw new Error("Native public registry transport returned an invalid reply.");
  }
  if (reply.ok !== true) {
    throw new Error("Native public registry request failed.");
  }
  const bodyLimit =
    request.source === "acp-registry" ||
    request.source === "npm-latest" ||
    request.source === "npm-versions" ||
    request.source === "homebrew-formula"
      ? MAX_RESPONSE_BYTES
      : 256 * 1024;
  const maxEncodedBytes = Math.ceil(bodyLimit / 3) * 4;
  if (
    typeof reply.status !== "number" ||
    !Number.isInteger(reply.status) ||
    reply.status < 100 ||
    reply.status > 599 ||
    typeof reply.bodyBase64 !== "string" ||
    reply.bodyBase64.length > maxEncodedBytes
  ) {
    throw new Error("Native public registry transport returned an invalid response.");
  }
  const body = Buffer.from(reply.bodyBase64, "base64");
  if (body.byteLength > bodyLimit)
    throw new Error("Native public registry response exceeded its limit.");
  if (body.toString("base64") !== reply.bodyBase64)
    throw new Error("Native public registry transport returned an invalid response.");
  return { status: reply.status, body };
}

/** Keep provider tokens and ambient proxy credentials out of the helper. */
function nativeFetchEnvironment(): NodeJS.ProcessEnv {
  const keys =
    process.platform === "win32"
      ? [
          "PATH",
          "SYSTEMROOT",
          "WINDIR",
          "TEMP",
          "TMP",
          "USERPROFILE",
          "SSL_CERT_FILE",
          "NODE_EXTRA_CA_CERTS",
        ]
      : ["PATH", "HOME", "TMPDIR", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS"];
  const env: NodeJS.ProcessEnv = {};
  for (const key of keys) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}
