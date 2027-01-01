import type { PoracodeChannel } from "@/shared/channel";
import type { PoracodeDiagnosticTags } from "@/shared/diagnostics/sentryPrivacy";
import { buildErrorCauseTags, type ErrorCauseTags } from "@/shared/diagnostics/errorCause";

export type UpdateOperation = "check" | "download" | "install";

export type UpdateFailureKind =
  | "transient-network"
  | "optional-manifest-missing"
  | "required-manifest-missing"
  | "artifact-integrity"
  | "disk"
  | "unexpected";

export interface ClassifiedUpdateFailure {
  readonly kind: UpdateFailureKind;
  readonly retryable: boolean;
}

const TRANSIENT_NETWORK_CODES = new Set([
  "EPIPE",
  "ECONNRESET",
  "ENOTFOUND",
  "ECONNREFUSED",
  "ETIMEDOUT",
]);
const TRANSIENT_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const DISK_ERROR_CODES = new Set(["ENOSPC", "EACCES", "EPERM", "EROFS"]);
const UPDATE_MANIFEST_PATTERN = /(?:latest|nightly)(?:-[a-z0-9]+)?\.ya?ml/i;
const INTEGRITY_PATTERN =
  /(?:artifact[^.]*\b(?:corrupt|invalid|missing)|checksum|code signature|hash mismatch|integrity|sha512|signature)/i;

function errorChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  let current = error;
  for (let depth = 0; depth < 4 && current !== undefined && current !== null; depth += 1) {
    chain.push(current);
    if (typeof current !== "object" || !("cause" in current)) break;
    current = current.cause;
  }
  return chain;
}

function errorCode(error: unknown): string | null {
  for (const item of errorChain(error)) {
    if (typeof item !== "object" || item === null || !("code" in item)) continue;
    if (typeof item.code === "string") return item.code.toUpperCase();
  }
  return null;
}

function hasTimeoutName(error: unknown): boolean {
  for (const item of errorChain(error)) {
    if (item instanceof Error && (item.name === "AbortError" || item.name === "TimeoutError")) {
      return true;
    }
  }
  return false;
}

function errorMessage(error: unknown): string {
  return errorChain(error)
    .map((item) => (item instanceof Error ? item.message : ""))
    .filter(Boolean)
    .join(" ");
}

function errorStatus(error: unknown): number | null {
  for (const item of errorChain(error)) {
    if (typeof item !== "object" || item === null || !("statusCode" in item)) continue;
    if (typeof item.statusCode === "number") return item.statusCode;
  }
  return null;
}

function isManifest404(error: unknown, operation: UpdateOperation): boolean {
  if (operation !== "check") return false;
  const message = errorMessage(error);
  const is404 = errorStatus(error) === 404 || /\b404\b/.test(message);
  return is404 && UPDATE_MANIFEST_PATTERN.test(message);
}

export function classifyUpdateFailure(
  error: unknown,
  operation: UpdateOperation,
  channel: PoracodeChannel,
): ClassifiedUpdateFailure {
  const code = errorCode(error);
  const message = errorMessage(error);

  if (code && TRANSIENT_NETWORK_CODES.has(code)) {
    return { kind: "transient-network", retryable: true };
  }
  if (hasTimeoutName(error)) {
    return { kind: "transient-network", retryable: true };
  }
  const status = errorStatus(error);
  if (status !== null && TRANSIENT_HTTP_STATUSES.has(status)) {
    return { kind: "transient-network", retryable: true };
  }
  if (isManifest404(error, operation)) {
    return {
      kind: channel === "nightly" ? "optional-manifest-missing" : "required-manifest-missing",
      retryable: false,
    };
  }
  if (code && DISK_ERROR_CODES.has(code)) {
    return { kind: "disk", retryable: false };
  }
  if (INTEGRITY_PATTERN.test(message)) {
    return { kind: "artifact-integrity", retryable: false };
  }
  return { kind: "unexpected", retryable: false };
}

export class UpdateDiagnosticError extends Error {
  readonly diagnosticCause: ErrorCauseTags;

  constructor(
    readonly operation: UpdateOperation,
    readonly outcome: UpdateFailureKind,
    error?: unknown,
  ) {
    super(`Updater ${operation} failed: ${outcome}.`);
    this.name = "UpdateDiagnosticError";
    this.diagnosticCause = buildErrorCauseTags(error);
  }
}

function normalizePlatform(platform: NodeJS.Platform): string {
  switch (platform) {
    case "darwin":
    case "linux":
    case "win32":
      return platform;
    default:
      return "other";
  }
}

export function buildUpdateDiagnosticTags(
  channel: PoracodeChannel,
  operation: UpdateOperation,
  outcome: UpdateFailureKind,
  platform: NodeJS.Platform = process.platform,
): PoracodeDiagnosticTags {
  return {
    "poracode.feature_area": "updates",
    "poracode.channel": channel,
    "poracode.platform": normalizePlatform(platform),
    "event.origin": `updater.${operation}.${outcome}`,
  };
}
