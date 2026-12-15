const TRANSIENT_PROCESS_ERROR_CODES = new Set([
  "ETIMEDOUT",
  "EAGAIN",
  "EMFILE",
  "ENFILE",
  "ENOMEM",
  "EBUSY",
  "EUNAVAIL",
  "ECONN",
  "EIO",
]);

/**
 * Returns `true` when an error or any link in its `.cause` chain reflects a
 * transient subprocess, OS resource, timeout/abort, or WSL bridge failure.
 */
export function isTransientProcessFailure(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const details = current as {
      killed?: unknown;
      signal?: unknown;
      name?: unknown;
      code?: unknown;
      message?: unknown;
      stderr?: unknown;
      cause?: unknown;
    };
    if (
      details.killed === true ||
      details.signal ||
      details.name === "AbortError" ||
      details.code === "ABORT_ERR" ||
      (typeof details.code === "string" && TRANSIENT_PROCESS_ERROR_CODES.has(details.code))
    ) {
      return true;
    }
    const text = [details.message, details.stderr]
      .filter((part): part is string => typeof part === "string")
      .join("\n");
    if (/timed?\s*out|wsl bridge unavailable/i.test(text)) {
      return true;
    }
    current = details.cause;
  }
  return false;
}
