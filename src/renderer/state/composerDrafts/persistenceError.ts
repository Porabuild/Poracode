import { msg } from "@lingui/core/macro";
import { i18n } from "@/renderer/i18n/i18n";

export function clientDraftPersistenceError(cause?: unknown): Error {
  return new Error(
    i18n._(msg`Couldn't save this draft on this device. Your content is still in the composer.`),
    { cause },
  );
}

export function clientDraftAttachmentTooLargeError(name: string): Error {
  const error = new Error(
    i18n._(msg`"${name}" is larger than 2 GB, the most you can attach.`),
  ) as Error & { code: "attachment_too_large" };
  error.code = "attachment_too_large";
  return error;
}

export function isClientDraftAttachmentTooLarge(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "attachment_too_large"
  );
}
