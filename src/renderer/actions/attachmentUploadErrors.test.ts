import { describe, expect, it } from "vitest";
import { RemoteAttachmentTooLargeError } from "@/shared/attachmentUpload";
import { localizeAttachmentUploadError } from "./attachmentUploadErrors";

describe("localizeAttachmentUploadError", () => {
  it("maps both attachment size reasons and leaves other errors alone", () => {
    const outdated = localizeAttachmentUploadError(
      new RemoteAttachmentTooLargeError("clip.bin", 20 * 1024 * 1024, "host-outdated"),
    );
    const limit = localizeAttachmentUploadError(
      new RemoteAttachmentTooLargeError("movie.mp4", 2 * 1024 ** 3, "limit"),
    );
    const other = new Error("disk full");

    expect(outdated).toBeInstanceOf(Error);
    expect(outdated).not.toBeInstanceOf(RemoteAttachmentTooLargeError);
    expect((outdated as Error).message).toContain("clip.bin");
    expect((outdated as Error).message).toContain("20 MB");
    expect(limit).toBeInstanceOf(Error);
    expect((limit as Error).message).toContain("movie.mp4");
    expect((limit as Error).message).toContain("2 GB");
    expect(localizeAttachmentUploadError(other)).toBe(other);
  });
});
