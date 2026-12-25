import { stripErrorDetails } from "@/shared/messages";

const MAX_LOGGED_ERROR_LENGTH = 300;

// The scheme is bounded, and no `\b` pins the start: an open-ended `[a-z0-9+.-]*`
// rescans a long word-character run from every start position, which is quadratic
// on a large message, while a bounded scheme behind `\b` would miss `://` after a
// long run and leave the credentials in the URL.
const URL_RX = /[a-z][a-z0-9+.-]{0,31}:\/\/\S+/giu;
const FORGE_TOKEN_RX =
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,})\b/gu;
/**
 * `key: value` and `key=value` pairs whose key names a credential, such as
 * `token=abc`, `"access_token": "abc"`, `X-Api-Key: abc`, `client_secret: abc`.
 * The key may carry word characters around the keyword and be quoted; the value
 * is quoted (to its closing quote, escapes included) or ends at whitespace, a
 * quote, `,` or `}`. An `Authorization` scheme word (`Bearer`, `Basic`) before
 * the value is consumed with it. The affixes are bounded so a long run of word
 * characters cannot make the scan quadratic. Groups: key, separator, value.
 */
const CREDENTIAL_ASSIGNMENT_RX =
  /(["']?[a-z0-9_-]{0,40}(?:authorization|bearer|token|password|passwd|secret|api[_-]?key|credential)[a-z0-9_-]{0,40}["']?)(\s*[:=]\s*)(?:(?:bearer|basic)\s+)?("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|["']?[^\s"',}]+)/giu;
/**
 * The whole value of an `Authorization` key. Schemes other than `Bearer`/`Basic` (`Token`, `Digest`,
 * `Negotiate`, ...) carry arbitrary text, so an unquoted value runs to the end of the line or a `}`;
 * `,` does not end it because a `Digest` value holds commas. A quoted value ends at its closing
 * quote, and `Bearer`/`Basic` consume one token so the prose after them survives. Groups: key,
 * separator, value.
 */
const AUTHORIZATION_VALUE_RX =
  /(["']?[a-z0-9_-]{0,40}authorization["']?)([ \t]*[:=][ \t]*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|(?:bearer|basic)[ \t]+[^\s"',}]+|[^\r\n}]+)/giu;
/** A bare `Bearer <token>`, as in an echoed `Authorization` header with no key text. */
const BEARER_TOKEN_RX = /\b(bearer)(\s+)[^\s"',}]+/giu;
const OPAQUE_RUN_RX = /[A-Za-z0-9+/_=-]{40,}/gu;

/** Keeps the key, separator and the value's quotes; replaces only the value itself. */
function redactAssignmentValue(
  _match: string,
  key: string,
  separator: string,
  value: string,
): string {
  const quote = value.startsWith('"') || value.startsWith("'") ? value[0]! : "";
  const closing = quote && value.length > 1 && value.endsWith(quote) ? quote : "";
  return `${key}${separator}${quote}<redacted>${closing}`;
}

/** Masks credential-shaped text: tokens, credential assignments and long opaque runs. */
export function redactSecretText(text: string): string {
  return text
    .replace(FORGE_TOKEN_RX, "<redacted>")
    .replace(AUTHORIZATION_VALUE_RX, redactAssignmentValue)
    .replace(CREDENTIAL_ASSIGNMENT_RX, redactAssignmentValue)
    .replace(BEARER_TOKEN_RX, "$1$2<redacted>")
    .replace(OPAQUE_RUN_RX, "<redacted>");
}

/**
 * One log-safe line for a failed git operation. Git output can echo remote
 * URLs with credentials in the userinfo or query string, forge tokens, and
 * `Authorization` headers, so URLs and secret-shaped text are removed, the
 * attached details block (full stderr) is dropped, and the length is capped.
 */
export function formatGitErrorForLog(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const text = redactSecretText(stripErrorDetails(raw).replace(URL_RX, "<url>"))
    .replace(/\s+/gu, " ")
    .trim();
  return text.length > MAX_LOGGED_ERROR_LENGTH
    ? `${text.slice(0, MAX_LOGGED_ERROR_LENGTH)}…`
    : text;
}
