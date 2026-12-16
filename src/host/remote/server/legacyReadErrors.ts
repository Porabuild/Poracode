import {
  LEGACY_READ_RESERVATION_MAX_BYTES,
  LEGACY_BULK_RETRY_AFTER_MS,
  type LegacyReadTooLargeBody,
} from "@/shared/remote/legacyReadContract";

export class LegacyReadTooLargeError extends Error {
  constructor(readonly body: LegacyReadTooLargeBody) {
    super(`The legacy read reservation exceeds ${LEGACY_READ_RESERVATION_MAX_BYTES} bytes.`);
    this.name = "LegacyReadTooLargeError";
  }
}

export function legacyReadRetryAfterSeconds(): number {
  return Math.max(1, Math.ceil(LEGACY_BULK_RETRY_AFTER_MS / 1_000));
}
