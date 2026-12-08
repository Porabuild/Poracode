import { msg } from "@lingui/core/macro";
import { i18n } from "@/renderer/i18n/i18n";
import { RemoteAttachmentTooLargeError } from "@/shared/attachmentUpload";

/** Map a host size refusal to the existing composer copy. Other errors pass through. */
export function localizeAttachmentUploadError(error: unknown): unknown {
  if (!(error instanceof RemoteAttachmentTooLargeError)) return error;
  const name = error.fileName;
  if (error.reason === "host-outdated") {
    return new Error(
      i18n._(
        msg`"${name}" is larger than 20 MB, the most this host accepts. Update Poracode on the host to send larger files.`,
      ),
    );
  }
  return new Error(i18n._(msg`"${name}" is larger than 2 GB, the most you can attach.`));
}
