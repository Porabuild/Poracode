import "@/renderer/testUtils/clientDraftDatabase";
import { afterEach, describe, expect, it, vi } from "vitest";
import { waitFor } from "@testing-library/react";
import { closeImageLightbox, imageLightboxRevision, openAttachmentLightbox } from "./ImageLightbox";
import {
  CLIENT_DRAFT_PREVIEW_GRACE_MS,
  stageClientDraftAsset,
  warmClientDraftAssetPreviews,
  type ClientDraftAsset,
} from "@/renderer/state/composerDrafts/clientDraftDatabase";
const reads = vi.hoisted(() => vi.fn<() => Promise<ClientDraftAsset>>());
vi.mock("@/renderer/state/composerDrafts/readDraftAsset", () => ({ readDraftAsset: reads }));
const images = ["one", "two"].map((id) => ({
  id,
  path: `poracode-draft-asset:${id}/image.png`,
  name: `${id}.png`,
  isImage: true,
}));
const asset = {
  formatVersion: 1 as const,
  path: images[1]!.path,
  name: "two.png",
  mimeType: "image/png",
  blob: new Blob(["image"], { type: "image/png" }),
};
const originalCreate = URL.createObjectURL;
const originalRevoke = URL.revokeObjectURL;
afterEach(() => {
  closeImageLightbox();
  vi.restoreAllMocks();
  reads.mockReset();
  URL.createObjectURL = originalCreate;
  URL.revokeObjectURL = originalRevoke;
});

describe("client attachment lightbox ownership", () => {
  it("does not create an unowned URL when another read already failed", async () => {
    let finish!: (value: ClientDraftAsset) => void;
    reads.mockRejectedValueOnce(new Error("missing asset")).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const create = vi.fn<(blob: Blob) => string>(() => "blob:late");
    const revoke = vi.fn<(url: string) => void>();
    Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke });
    const report = vi.spyOn(console, "error").mockImplementation(() => {});
    openAttachmentLightbox(images, 0);
    await waitFor(() => expect(report).toHaveBeenCalledOnce());
    finish(asset);
    await Promise.resolve();
    await Promise.resolve();
    expect(create).not.toHaveBeenCalled();
    expect(revoke).not.toHaveBeenCalled();
  });
  it("owns successful URLs until close and revokes them once", async () => {
    reads.mockResolvedValue(asset);
    let index = 0;
    const create = vi.fn<(blob: Blob) => string>(() => `blob:owned-${index++}`);
    const revoke = vi.fn<(url: string) => void>();
    Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke });
    const revision = imageLightboxRevision();
    openAttachmentLightbox(images, 0);
    await waitFor(() => expect(imageLightboxRevision()).toBeGreaterThan(revision));
    expect(revoke).not.toHaveBeenCalled();
    closeImageLightbox();
    closeImageLightbox();
    expect(revoke.mock.calls).toEqual([["blob:owned-0"], ["blob:owned-1"]]);
  });

  it("reuses and pins an already-warmed client draft preview URL until close", async () => {
    const create = vi.fn<(blob: Blob) => string>(() => "blob:warmed-cached-0");
    const revoke = vi.fn<(url: string) => void>();
    Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke });
    const staged = stageClientDraftAsset(new Blob(["cached"], { type: "image/png" }), "warm.png");
    await staged.saved;
    await warmClientDraftAssetPreviews([staged.path]);
    expect(create).toHaveBeenCalledTimes(1);

    vi.useFakeTimers();
    try {
      const revision = imageLightboxRevision();
      openAttachmentLightbox(
        [{ id: "warm", path: staged.path, name: "warm.png", mimeType: "image/png", isImage: true }],
        0,
      );
      expect(imageLightboxRevision()).toBeGreaterThan(revision);
      expect(reads).not.toHaveBeenCalled();
      expect(create).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(CLIENT_DRAFT_PREVIEW_GRACE_MS * 2);
      expect(revoke).not.toHaveBeenCalled();

      closeImageLightbox();
      vi.advanceTimersByTime(CLIENT_DRAFT_PREVIEW_GRACE_MS);
      expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:warmed-cached-0");
    } finally {
      closeImageLightbox();
      vi.useRealTimers();
    }
  });
});
