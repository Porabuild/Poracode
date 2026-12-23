import type { McpServer } from "@/shared/contracts/mcpServer";
import { redactSecretText } from "@/shared/gitErrorRedaction";

/** Shorter values are flags and counts that would shred the surrounding prose. */
const MIN_VALUE_LENGTH = 4;
/** A part of a composite value, such as the token inside a header list. */
const MIN_PART_LENGTH = 8;
const URL_USERINFO_RX = /(:\/\/)[^\s/?#@]+@/gu;
const PREFIXED_KEY_RX = /\bsk-[A-Za-z0-9_-]{8,}/gu;

/**
 * The launch values a provider diagnostic must never repeat: the profile
 * environment and the MCP servers' environment and headers.
 */
export function diagnosticSecrets(
  profileEnv: Readonly<Record<string, string>> | undefined,
  mcpServers: readonly Pick<McpServer, "transport">[] = [],
): string[] {
  const values = [
    ...Object.values(profileEnv ?? {}),
    ...mcpServers.flatMap(({ transport }) =>
      Object.values(transport.type === "stdio" ? transport.env : transport.headers),
    ),
  ];
  const secrets = values.flatMap((value) => [
    ...(value.length >= MIN_VALUE_LENGTH && value !== "true" && value !== "false" ? [value] : []),
    ...value.split(/\s+/u).filter((part) => part.length >= MIN_PART_LENGTH && part !== value),
  ]);
  return [...new Set(secrets)];
}

/**
 * Keeps a provider's explanation while removing the launch values and anything
 * else shaped like a credential.
 */
export function redactDiagnosticText(text: string, secrets: readonly string[]): string {
  let redacted = text;
  // Longest first, so a value holding a shorter one is removed whole.
  for (const secret of secrets.toSorted((left, right) => right.length - left.length)) {
    redacted = redacted.split(secret).join("<redacted>");
  }
  return redactSecretText(
    redacted.replace(URL_USERINFO_RX, "$1<redacted>@").replace(PREFIXED_KEY_RX, "<redacted>"),
  );
}
