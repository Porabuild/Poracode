import { act, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { toast } from "@heroui/react";
import { AppProvider } from "@/renderer/components/ui/provider";
import { clearInlineImageDimensionsCache } from "./chatImageClass";
import { ImageCard } from "./ImageCard";
import type { ImageViewSource } from "./imageViewSource";
import { getThreadGalleryImages, openThreadGallery } from "../../../useThreadGalleryImages";
import * as imageActions from "@/renderer/utils/imageActions";
import * as bridge from "@/renderer/bridge";
import * as lightbox from "@/renderer/components/composer/ImageLightbox";

const context = vi.hoisted(() => ({ threadId: "thread" }));

vi.mock("../../../useThreadGalleryImages", () => ({
  getThreadGalleryImages: vi.fn<typeof getThreadGalleryImages>(() => []),
  openThreadGallery: vi.fn<typeof openThreadGallery>(),
}));
vi.mock("../../chatPaneActionsContext", () => ({
  useChatPaneActions: () => context,
}));

const PREVIEW = "data:image/jpeg;base64,QQ==";

afterEach(() => {
  clearInlineImageDimensionsCache();
});

function source(overrides: Partial<ImageViewSource> = {}): ImageViewSource {
  return {
    src: "https://desktop.test/api/threads/t/items/i/image",
    mime: "image/png",
    extension: "png",
    fileName: "shot.png",
    alt: "A screenshot",
    width: 800,
    height: 600,
    ...overrides,
  };
}

type FullResource = NonNullable<lightbox.LightboxImage["resource"]>;

function fullResourceFixture(): FullResource {
  return {
    key: "full-coordinate",
    subscribe: vi.fn<(listener: () => void) => () => void>(() => () => {}),
    getSnapshot: vi.fn<() => string>(() => ""),
    request: vi.fn<() => void>(),
  };
}

function renderCard(
  s: ImageViewSource,
  resolveFullSrc?: () => Promise<string>,
  fullResource?: FullResource,
) {
  const view = render(
    <AppProvider>
      <ImageCard
        source={s}
        {...(resolveFullSrc ? { resolveFullSrc } : {})}
        {...(fullResource ? { fullResource } : {})}
      />
    </AppProvider>,
  );
  const img = view.container.querySelector("img")!;
  const preview = view.container.querySelector("[aria-hidden='true'][style*='background-image']");
  return { view, img, preview };
}

describe("ImageCard", () => {
  it.each([false, true])(
    "opens the card immediately and upgrades without reopening (gallery: %s)",
    async (inGallery) => {
      const original = Promise.withResolvers<string>();
      const resolveFull = vi.fn<() => Promise<string>>(() => original.promise);
      const bytes = new Uint8Array([137, 80, 78, 71]);
      const fetchBytes = vi.spyOn(imageActions, "fetchImageBytes").mockResolvedValue(bytes);
      const preview = vi.spyOn(lightbox, "openImageLightbox");
      const upgrade = vi.spyOn(lightbox, "updateImageLightboxFromPreview");
      const gallery = [{ src: "blob:other" }, { src: "blob:full" }];
      if (inGallery) vi.mocked(getThreadGalleryImages).mockReturnValueOnce(gallery);
      try {
        const { view } = renderCard(source({ src: "blob:card" }), resolveFull);
        fireEvent.click(view.getByRole("button", { name: "Open image preview" }));
        expect(preview).toHaveBeenCalledExactlyOnceWith(
          [
            {
              src: "blob:card",
              previewSrc: "blob:card",
              alt: "A screenshot",
              mime: "image/png",
              fileName: "shot.png",
              width: 800,
              height: 600,
              readBytes: expect.any(Function),
            },
          ],
          0,
          { composerId: "thread" },
        );
        expect(upgrade).not.toHaveBeenCalled();
        const revision = lightbox.imageLightboxRevision();
        const readBytes = preview.mock.calls[0]![0][0]!.readBytes!();
        expect(fetchBytes).not.toHaveBeenCalled();
        await act(async () => original.resolve("blob:full"));
        await expect(readBytes).resolves.toEqual(bytes);
        expect(fetchBytes).toHaveBeenCalledExactlyOnceWith("blob:full");
        const image = {
          src: "blob:full",
          previewSrc: "blob:card",
          alt: "A screenshot",
          mime: "image/png",
          fileName: "shot.png",
          width: 800,
          height: 600,
        };
        expect(upgrade).toHaveBeenCalledExactlyOnceWith(
          "blob:card",
          inGallery ? [gallery[0], image] : [image],
          inGallery ? "thread" : undefined,
        );
        expect(preview).toHaveBeenCalledTimes(1);
        expect(lightbox.imageLightboxRevision()).toBe(revision);
      } finally {
        lightbox.closeImageLightbox();
        fetchBytes.mockRestore();
        preview.mockRestore();
        upgrade.mockRestore();
      }
    },
  );

  it("preserves the selected resource and pending neighbors when upgrading into the live gallery", async () => {
    const original = Promise.withResolvers<string>();
    const preview = vi.spyOn(lightbox, "openImageLightbox");
    const upgrade = vi.spyOn(lightbox, "updateImageLightboxFromPreview");
    const resource = {
      key: "selected-coordinate",
      subscribe: vi.fn<(listener: () => void) => () => void>(() => () => {}),
      getSnapshot: vi.fn<() => string>(() => "blob:full"),
      request: vi.fn<() => void>(),
    };
    const neighbor = {
      src: "",
      alt: "Pending neighbor",
      resource: {
        key: "pending-coordinate",
        subscribe: vi.fn<(listener: () => void) => () => void>(() => () => {}),
        getSnapshot: vi.fn<() => string>(() => ""),
        request: vi.fn<() => void>(),
      },
    };
    vi.mocked(getThreadGalleryImages).mockClear();
    vi.mocked(getThreadGalleryImages).mockReturnValueOnce([neighbor, { src: "", resource }]);
    try {
      const { view } = renderCard(source({ src: "blob:card" }), () => original.promise);
      fireEvent.click(view.getByRole("button", { name: "Open image preview" }));
      expect(preview).toHaveBeenCalledOnce();
      expect(upgrade).not.toHaveBeenCalled();
      await act(async () => original.resolve("blob:full"));
      expect(getThreadGalleryImages).toHaveBeenCalledExactlyOnceWith("thread", { lightbox: true });
      expect(upgrade).toHaveBeenCalledExactlyOnceWith(
        "blob:card",
        [
          neighbor,
          {
            src: "blob:full",
            previewSrc: "blob:card",
            alt: "A screenshot",
            mime: "image/png",
            fileName: "shot.png",
            width: 800,
            height: 600,
            resource,
          },
        ],
        "thread",
      );
      expect(upgrade.mock.calls[0]![1][0]).toBe(neighbor);
      expect(upgrade.mock.calls[0]![1][1]!.resource).toBe(resource);
      expect(neighbor.resource.request).not.toHaveBeenCalled();
    } finally {
      lightbox.closeImageLightbox();
      preview.mockRestore();
      upgrade.mockRestore();
    }
  });

  it("opens the lightbox with the full resource and keeps it on the upgraded image", async () => {
    const original = Promise.withResolvers<string>();
    const preview = vi.spyOn(lightbox, "openImageLightbox");
    const upgrade = vi.spyOn(lightbox, "updateImageLightboxFromPreview");
    const resource = fullResourceFixture();
    try {
      const { view } = renderCard(source({ src: "blob:card" }), () => original.promise, resource);
      fireEvent.click(view.getByRole("button", { name: "Open image preview" }));
      expect(preview).toHaveBeenCalledExactlyOnceWith(
        [
          {
            src: "blob:card",
            previewSrc: "blob:card",
            alt: "A screenshot",
            mime: "image/png",
            fileName: "shot.png",
            width: 800,
            height: 600,
            resource,
            readBytes: expect.any(Function),
          },
        ],
        0,
        { composerId: "thread" },
      );
      expect(preview.mock.calls[0]![0][0]!.resource).toBe(resource);
      await act(async () => original.resolve("blob:full"));
      expect(upgrade).toHaveBeenCalledExactlyOnceWith(
        "blob:card",
        [
          {
            src: "blob:full",
            previewSrc: "blob:card",
            alt: "A screenshot",
            mime: "image/png",
            fileName: "shot.png",
            width: 800,
            height: 600,
            resource,
          },
        ],
        undefined,
      );
      expect(upgrade.mock.calls[0]![1][0]!.resource).toBe(resource);
    } finally {
      lightbox.closeImageLightbox();
      preview.mockRestore();
      upgrade.mockRestore();
    }
  });

  it("keeps the resource when the live gallery already holds the same image", async () => {
    const original = Promise.withResolvers<string>();
    const upgrade = vi.spyOn(lightbox, "updateImageLightboxFromPreview");
    const resource = fullResourceFixture();
    vi.mocked(getThreadGalleryImages).mockReturnValueOnce([
      { src: "blob:other" },
      { src: "blob:full", resource: fullResourceFixture() },
    ]);
    try {
      const { view } = renderCard(source({ src: "blob:card" }), () => original.promise, resource);
      fireEvent.click(view.getByRole("button", { name: "Open image preview" }));
      await act(async () => original.resolve("blob:full"));
      expect(upgrade.mock.calls[0]![1][1]!.resource).toBe(resource);
      expect(upgrade.mock.calls[0]![2]).toBe("thread");
    } finally {
      lightbox.closeImageLightbox();
      upgrade.mockRestore();
    }
  });

  it("accepts a gallery candidate with the same resource key as the upgraded image", async () => {
    const original = Promise.withResolvers<string>();
    const upgrade = vi.spyOn(lightbox, "updateImageLightboxFromPreview");
    const resource = fullResourceFixture();
    const neighbor = { src: "blob:other" };
    const candidate = { src: "blob:stale", alt: "Gallery entry", resource: fullResourceFixture() };
    vi.mocked(getThreadGalleryImages).mockReturnValueOnce([neighbor, candidate]);
    try {
      const { view } = renderCard(source({ src: "blob:card" }), () => original.promise, resource);
      fireEvent.click(view.getByRole("button", { name: "Open image preview" }));
      await act(async () => original.resolve("blob:full"));
      expect(upgrade).toHaveBeenCalledExactlyOnceWith(
        "blob:card",
        [
          neighbor,
          {
            src: "blob:full",
            previewSrc: "blob:card",
            alt: "A screenshot",
            mime: "image/png",
            fileName: "shot.png",
            width: 800,
            height: 600,
            resource,
          },
        ],
        "thread",
      );
    } finally {
      lightbox.closeImageLightbox();
      upgrade.mockRestore();
    }
  });

  it("does not match unrelated resource-less gallery entries when no resource backs the card", async () => {
    const original = Promise.withResolvers<string>();
    const upgrade = vi.spyOn(lightbox, "updateImageLightboxFromPreview");
    vi.mocked(getThreadGalleryImages).mockReturnValueOnce([{ src: "blob:other" }]);
    try {
      const { view } = renderCard(source({ src: "blob:card" }), () => original.promise);
      fireEvent.click(view.getByRole("button", { name: "Open image preview" }));
      await act(async () => original.resolve("blob:full"));
      expect(upgrade).toHaveBeenCalledExactlyOnceWith(
        "blob:card",
        [expect.objectContaining({ src: "blob:full" })],
        undefined,
      );
    } finally {
      lightbox.closeImageLightbox();
      upgrade.mockRestore();
    }
  });

  it.each(["empty", "failure"])(
    "reports the failure and keeps a resource-backed preview open after full-resolution %s",
    async (outcome) => {
      const resolveFull = vi.fn<() => Promise<string>>(() =>
        outcome === "empty" ? Promise.resolve("") : Promise.reject(new Error("timed out")),
      );
      const preview = vi.spyOn(lightbox, "openImageLightbox");
      const upgrade = vi.spyOn(lightbox, "updateImageLightboxFromPreview");
      const danger = vi.spyOn(toast, "danger").mockImplementation(() => "image-error");
      const resource = fullResourceFixture();
      try {
        const { view } = renderCard(source({ src: "blob:card-jpeg" }), resolveFull, resource);
        await act(async () => {
          fireEvent.click(view.getByRole("button", { name: "Open image preview" }));
        });
        expect(preview).toHaveBeenCalledExactlyOnceWith(
          [expect.objectContaining({ src: "blob:card-jpeg", resource })],
          0,
          { composerId: "thread" },
        );
        // No live gallery holds the image, so the single-image dialog stays as opened.
        expect(upgrade).not.toHaveBeenCalled();
        expect(danger).toHaveBeenCalledOnce();
      } finally {
        preview.mockRestore();
        upgrade.mockRestore();
        lightbox.closeImageLightbox();
        danger.mockRestore();
      }
    },
  );

  it.each(["empty", "failure"])(
    "attaches the live gallery around the same image after full-resolution %s",
    async (outcome) => {
      const resolveFull = vi.fn<() => Promise<string>>(() =>
        outcome === "empty" ? Promise.resolve("") : Promise.reject(new Error("timed out")),
      );
      const preview = vi.spyOn(lightbox, "openImageLightbox");
      const upgrade = vi.spyOn(lightbox, "updateImageLightboxFromPreview");
      const danger = vi.spyOn(toast, "danger").mockImplementation(() => "image-error");
      const resource = fullResourceFixture();
      const neighbor = { src: "blob:other", alt: "Neighbor" };
      const candidate = { src: "", alt: "Gallery entry", resource: fullResourceFixture() };
      vi.mocked(getThreadGalleryImages).mockClear();
      vi.mocked(getThreadGalleryImages).mockReturnValueOnce([neighbor, candidate]);
      try {
        const { view } = renderCard(source({ src: "blob:card" }), resolveFull, resource);
        await act(async () => {
          fireEvent.click(view.getByRole("button", { name: "Open image preview" }));
        });
        expect(getThreadGalleryImages).toHaveBeenCalledExactlyOnceWith("thread", {
          lightbox: true,
        });
        expect(danger).toHaveBeenCalledOnce();
        expect(upgrade).toHaveBeenCalledExactlyOnceWith(
          "blob:card",
          [
            neighbor,
            {
              src: "blob:card",
              previewSrc: "blob:card",
              alt: "A screenshot",
              mime: "image/png",
              fileName: "shot.png",
              width: 800,
              height: 600,
              resource,
              readBytes: expect.any(Function),
            },
          ],
          "thread",
        );
        const gallery = upgrade.mock.calls[0]![1];
        expect(gallery).toHaveLength(2);
        expect(gallery[0]).toBe(neighbor);
        expect(gallery[1]!.resource).toBe(resource);
        // Copy and save stay available while the original is pending.
        expect(gallery[1]!.readBytes).toBe(preview.mock.calls[0]![0][0]!.readBytes);
      } finally {
        lightbox.closeImageLightbox();
        preview.mockRestore();
        upgrade.mockRestore();
        danger.mockRestore();
      }
    },
  );

  it("skips the gallery attach when no gallery entry shares the resource key", async () => {
    const resolveFull = vi.fn<() => Promise<string>>(() => Promise.reject(new Error("timed out")));
    const upgrade = vi.spyOn(lightbox, "updateImageLightboxFromPreview");
    const danger = vi.spyOn(toast, "danger").mockImplementation(() => "image-error");
    const unrelated = {
      key: "other-coordinate",
      subscribe: vi.fn<(listener: () => void) => () => void>(() => () => {}),
      getSnapshot: vi.fn<() => string>(() => ""),
      request: vi.fn<() => void>(),
    };
    vi.mocked(getThreadGalleryImages).mockReturnValueOnce([
      { src: "blob:other" },
      { src: "", resource: unrelated },
    ]);
    try {
      const { view } = renderCard(source({ src: "blob:card" }), resolveFull, fullResourceFixture());
      await act(async () => {
        fireEvent.click(view.getByRole("button", { name: "Open image preview" }));
      });
      expect(upgrade).not.toHaveBeenCalled();
      expect(danger).toHaveBeenCalledOnce();
    } finally {
      lightbox.closeImageLightbox();
      upgrade.mockRestore();
      danger.mockRestore();
    }
  });

  it("neither attaches the gallery nor toasts when the lightbox changed before the failure", async () => {
    const original = Promise.withResolvers<string>();
    const upgrade = vi.spyOn(lightbox, "updateImageLightboxFromPreview");
    const danger = vi.spyOn(toast, "danger").mockImplementation(() => "image-error");
    try {
      const { view } = renderCard(
        source({ src: "blob:card" }),
        () => original.promise,
        fullResourceFixture(),
      );
      fireEvent.click(view.getByRole("button", { name: "Open image preview" }));
      lightbox.openImageLightbox([{ src: "blob:unrelated" }], 0);
      await act(async () => original.reject(new Error("timed out")));
      expect(upgrade).not.toHaveBeenCalled();
      expect(danger).not.toHaveBeenCalled();
    } finally {
      lightbox.closeImageLightbox();
      upgrade.mockRestore();
      danger.mockRestore();
    }
  });

  it("still reports a failed preview upgrade when no resource backs it", async () => {
    const resolveFull = vi.fn<() => Promise<string>>(() => Promise.reject(new Error("offline")));
    const preview = vi.spyOn(lightbox, "openImageLightbox");
    const danger = vi.spyOn(toast, "danger").mockImplementation(() => "image-error");
    try {
      const { view } = renderCard(source({ src: "blob:card-jpeg" }), resolveFull);
      await act(async () => {
        fireEvent.click(view.getByRole("button", { name: "Open image preview" }));
      });
      expect(preview).toHaveBeenCalledOnce();
      expect(preview.mock.calls[0]![0][0]).not.toHaveProperty("resource");
      expect(danger).toHaveBeenCalledOnce();
    } finally {
      preview.mockRestore();
      lightbox.closeImageLightbox();
      danger.mockRestore();
    }
  });

  it("retains the displayed card dimensions when image metadata has no dimensions", async () => {
    const original = Promise.withResolvers<string>();
    const preview = vi.spyOn(lightbox, "openImageLightbox");
    const upgrade = vi.spyOn(lightbox, "updateImageLightboxFromPreview");
    const card = source({ src: "blob:card" });
    delete card.width;
    delete card.height;
    try {
      const { view, img } = renderCard(card, () => original.promise);
      Object.defineProperties(img, {
        naturalWidth: { value: 768 },
        naturalHeight: { value: 512 },
      });
      fireEvent.click(view.getByRole("button", { name: "Open image preview" }));
      expect(preview).toHaveBeenCalledExactlyOnceWith(
        [expect.objectContaining({ src: "blob:card", width: 768, height: 512 })],
        0,
        { composerId: "thread" },
      );
      expect(upgrade).not.toHaveBeenCalled();
      await act(async () => original.resolve("blob:full"));
      expect(upgrade).toHaveBeenCalledExactlyOnceWith(
        "blob:card",
        [
          expect.objectContaining({
            src: "blob:full",
            previewSrc: "blob:card",
            width: 768,
            height: 512,
          }),
        ],
        undefined,
      );
    } finally {
      lightbox.closeImageLightbox();
      preview.mockRestore();
      upgrade.mockRestore();
    }
  });

  it("uses the EXIF-oriented card dimensions instead of unrotated source metadata", async () => {
    const original = Promise.withResolvers<string>();
    const preview = vi.spyOn(lightbox, "openImageLightbox");
    const upgrade = vi.spyOn(lightbox, "updateImageLightboxFromPreview");
    try {
      const { view, img } = renderCard(
        source({ src: "blob:rotated-card", width: 1600, height: 1000 }),
        () => original.promise,
      );
      Object.defineProperties(img, {
        naturalWidth: { value: 600 },
        naturalHeight: { value: 960 },
      });
      fireEvent.click(view.getByRole("button", { name: "Open image preview" }));
      expect(preview).toHaveBeenCalledExactlyOnceWith(
        [expect.objectContaining({ src: "blob:rotated-card", width: 600, height: 960 })],
        0,
        { composerId: "thread" },
      );
      expect(upgrade).not.toHaveBeenCalled();
      await act(async () => original.resolve("blob:full"));
      expect(upgrade).toHaveBeenCalledExactlyOnceWith(
        "blob:rotated-card",
        [
          expect.objectContaining({
            src: "blob:full",
            previewSrc: "blob:rotated-card",
            width: 600,
            height: 960,
          }),
        ],
        undefined,
      );
    } finally {
      lightbox.closeImageLightbox();
      preview.mockRestore();
      upgrade.mockRestore();
    }
  });

  it.each(["empty", "failure"])(
    "does not use card bytes for image actions after full-resolution %s",
    async (outcome) => {
      const resolveFull = vi.fn<() => Promise<string>>(() =>
        outcome === "empty" ? Promise.resolve("") : Promise.reject(new Error("offline")),
      );
      const copyBytes = vi.spyOn(imageActions, "toClipboardPngBytes");
      const fetchBytes = vi.spyOn(imageActions, "fetchImageBytes");
      const preview = vi.spyOn(lightbox, "openImageLightbox");
      const upgrade = vi.spyOn(lightbox, "updateImageLightboxFromPreview");
      const danger = vi.spyOn(toast, "danger").mockImplementation(() => "image-error");
      const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        const { view } = renderCard(source({ src: "blob:card-jpeg" }), resolveFull);
        await act(async () => {
          fireEvent.click(view.getByRole("button", { name: "Copy image" }));
          fireEvent.click(view.getByRole("button", { name: "Download image" }));
          fireEvent.click(view.getByRole("button", { name: "Open image preview" }));
        });
        expect(copyBytes).not.toHaveBeenCalled();
        expect(fetchBytes).not.toHaveBeenCalled();
        expect(preview).toHaveBeenCalledExactlyOnceWith(
          [expect.objectContaining({ src: "blob:card-jpeg", readBytes: expect.any(Function) })],
          0,
          { composerId: "thread" },
        );
        expect(upgrade).not.toHaveBeenCalled();
        expect(danger).toHaveBeenCalledTimes(3);
      } finally {
        copyBytes.mockRestore();
        fetchBytes.mockRestore();
        preview.mockRestore();
        upgrade.mockRestore();
        lightbox.closeImageLightbox();
        danger.mockRestore();
        log.mockRestore();
      }
    },
  );

  it.each(["replacement", "thread change", "unmount", "newer modal", "latest click"])(
    "ignores a delayed preview upgrade after %s",
    async (change) => {
      const first = Promise.withResolvers<string>();
      const second = Promise.withResolvers<string>();
      const resolveFull = vi
        .fn<() => Promise<string>>()
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise);
      const upgrade = vi.spyOn(lightbox, "updateImageLightboxFromPreview");
      try {
        const { view } = renderCard(source({ src: "blob:card" }), resolveFull);
        fireEvent.click(view.getByRole("button", { name: "Open image preview" }));
        if (change === "replacement")
          view.rerender(
            <AppProvider>
              <ImageCard source={source({ src: "blob:other" })} />
            </AppProvider>,
          );
        if (change === "unmount") view.unmount();
        if (change === "thread change") {
          context.threadId = "other-thread";
          view.rerender(
            <AppProvider>
              <ImageCard source={source({ src: "blob:card" })} resolveFullSrc={resolveFull} />
            </AppProvider>,
          );
        }
        if (change === "newer modal") {
          lightbox.openImageLightbox([{ src: "blob:other" }], 0);
          lightbox.closeImageLightbox();
        }
        if (change === "latest click")
          fireEvent.click(view.getByRole("button", { name: "Open image preview" }));
        await act(async () => first.resolve("blob:full-original"));
        expect(upgrade).not.toHaveBeenCalled();
        if (change === "latest click") {
          await act(async () => second.resolve("blob:full-current"));
        }
        expect(upgrade.mock.calls).toEqual(
          change === "latest click"
            ? [
                [
                  "blob:card",
                  [
                    {
                      src: "blob:full-current",
                      previewSrc: "blob:card",
                      alt: "A screenshot",
                      mime: "image/png",
                      fileName: "shot.png",
                      width: 800,
                      height: 600,
                    },
                  ],
                  undefined,
                ],
              ]
            : [],
        );
      } finally {
        context.threadId = "thread";
        lightbox.closeImageLightbox();
        upgrade.mockRestore();
      }
    },
  );

  it("copies and downloads original bytes instead of the displayed card", async () => {
    const full = source({ src: "blob:full-resolution", fileName: "original.png" });
    const bytes = new Uint8Array([137, 80, 78, 71]);
    const copyBytes = vi.spyOn(imageActions, "toClipboardPngBytes").mockResolvedValue(bytes);
    const fetchBytes = vi.spyOn(imageActions, "fetchImageBytes").mockResolvedValue(bytes);
    const copy = vi
      .fn<ReturnType<typeof bridge.readBridge>["copyImageToClipboard"]>()
      .mockResolvedValue(true);
    const save = vi
      .fn<ReturnType<typeof bridge.readBridge>["saveImageFile"]>()
      .mockResolvedValue(null);
    const read = vi
      .spyOn(bridge, "readBridge")
      .mockReturnValue({ copyImageToClipboard: copy, saveImageFile: save } as unknown as ReturnType<
        typeof bridge.readBridge
      >);
    try {
      const { view } = renderCard({ ...full, src: "blob:display-card" }, async () => full.src);
      await act(async () => {
        fireEvent.click(view.getByRole("button", { name: "Copy image" }));
        fireEvent.click(view.getByRole("button", { name: "Download image" }));
      });
      expect(copyBytes).toHaveBeenCalledExactlyOnceWith(full);
      expect(fetchBytes).toHaveBeenCalledExactlyOnceWith(full.src);
      expect(copy).toHaveBeenCalledExactlyOnceWith({ data: bytes });
      expect(save).toHaveBeenCalledExactlyOnceWith({ data: bytes, suggestedName: full.fileName });
    } finally {
      copyBytes.mockRestore();
      fetchBytes.mockRestore();
      read.mockRestore();
    }
  });

  it("keeps pending image previews inactive until the image bytes resolve", () => {
    const preview = vi.spyOn(lightbox, "openImageLightbox").mockImplementation(() => undefined);
    vi.mocked(openThreadGallery).mockClear();
    try {
      const { view } = renderCard(source({ src: "", pending: true, preview: PREVIEW }));
      const button = view.getByRole("button", { name: "Open image preview" });
      expect(button).toBeDisabled();
      expect(view.container.querySelector("img")).toBeNull();
      expect(view.container.querySelector("[style*='background-image']")).not.toBeNull();
      fireEvent.click(button);
      expect(preview).not.toHaveBeenCalled();
      expect(openThreadGallery).not.toHaveBeenCalled();
      const resolved = source({ src: "blob:resolved" });
      view.rerender(
        <AppProvider>
          <ImageCard source={resolved} />
        </AppProvider>,
      );
      expect(button).not.toBeDisabled();
      fireEvent.click(button);
      expect(preview).toHaveBeenCalledWith(
        [
          {
            src: resolved.src,
            alt: resolved.alt,
            mime: resolved.mime,
            fileName: resolved.fileName,
          },
        ],
        0,
        { composerId: "thread" },
      );
    } finally {
      preview.mockRestore();
    }
  });

  it("uses gallery metadata even when a remote image is the only image", () => {
    const imageSource = source({ fileName: "image.png", mime: "image/*" });
    const gallery = [{ src: imageSource.src, fileName: "original.webp", mime: "image/webp" }];
    vi.mocked(getThreadGalleryImages).mockReturnValueOnce(gallery);
    const { view } = renderCard(imageSource);
    fireEvent.click(view.getByRole("button", { name: "Open image preview" }));
    expect(openThreadGallery).toHaveBeenCalledWith(gallery, imageSource.src, 0, "thread");
  });
  it("reserves the slot from intrinsic size so the timeline cannot shift on load", () => {
    // width/height ride along on the host's image reference precisely so the
    // browser can compute the box before any bytes arrive.
    const { img } = renderCard(source());
    expect(img.getAttribute("width")).toBe("800");
    expect(img.getAttribute("height")).toBe("600");
  });

  it("paints the blurred stand-in until the real image loads, then drops it", () => {
    const { view, img } = renderCard(source({ preview: PREVIEW }));
    let preview = view.container.querySelector("[aria-hidden='true'][style*='background-image']");
    expect(preview).not.toBeNull();
    expect(preview!.getAttribute("style")).toContain(PREVIEW);
    expect(preview!.className).toContain("blur-lg");
    // The preview sits underneath the image; React's load handler must not
    // delay painting bytes the browser has already decoded.
    expect(img).not.toHaveClass("opacity-0");
    expect(img).not.toHaveClass("transition-opacity");

    fireEvent.load(img);
    preview = view.container.querySelector("[aria-hidden='true'][style*='background-image']");
    expect(preview).toBeNull();
    expect(img).not.toHaveClass("opacity-0");
    expect(img).not.toHaveClass("transition-opacity");
  });

  it.each(["blob:cached-image", "https://desktop.test/image"])(
    "keeps %s visible before load events, including after a thread remount",
    (src) => {
      const imageSource = source({ src });
      const { view, img, preview } = renderCard(imageSource);
      expect(preview).toBeNull();
      const paintClasses = img.className;
      expect(img).not.toHaveClass("opacity-0");
      expect(img).not.toHaveClass("transition-opacity");
      fireEvent.load(img);
      expect(img.className).toBe(paintClasses);
      view.unmount();

      // Reopening must not hide the image while its new load event is pending.
      const reopened = renderCard(imageSource);
      expect(reopened.img.className).toBe(paintClasses);
    },
  );

  it("shows an inline data image immediately — no fade, no flash", () => {
    const { img, preview } = renderCard(source({ src: "data:image/png;base64,QQ==" }));
    expect(preview).toBeNull();
    expect(img).not.toHaveClass("opacity-0");
    expect(img).not.toHaveClass("transition-opacity");
  });

  it("drops the stand-in if the image fails to load", () => {
    const { view, img } = renderCard(source({ preview: PREVIEW }));
    fireEvent.error(img);
    expect(
      view.container.querySelector("[aria-hidden='true'][style*='background-image']"),
    ).toBeNull();
    expect(img).not.toHaveClass("opacity-0");
    expect(img).not.toHaveClass("transition-opacity");
  });

  it("replaces only the image on URL changes so pending replacements cannot retain old pixels", () => {
    const { view, img } = renderCard(source({ preview: PREVIEW }));
    const card = img.closest('[data-poracode-image-card="true"]');
    const button = img.parentElement;
    const slot = img.getAttribute("style");
    fireEvent.load(img);
    const paintClasses = img.className;
    let previousImage = img;
    for (const nextSource of [
      source({ src: "blob:replacement", preview: PREVIEW }),
      source({ src: "data:image/png;base64,QQ==" }),
      source({ preview: PREVIEW }),
    ]) {
      view.rerender(
        <AppProvider>
          <ImageCard source={nextSource} />
        </AppProvider>,
      );
      const image = view.container.querySelector("img")!;
      expect(image).not.toBe(previousImage);
      expect(previousImage).not.toBeInTheDocument();
      expect(image.closest('[data-poracode-image-card="true"]')).toBe(card);
      expect(image.parentElement).toBe(button);
      expect(image).toHaveAttribute("src", nextSource.src);
      expect(image.className).toBe(paintClasses);
      fireEvent.load(previousImage);
      expect(image.getAttribute("style")).toBe(nextSource.src.startsWith("data:") ? null : slot);
      expect(view.container.querySelector("[style*='background-image']") !== null).toBe(
        Boolean(nextSource.preview),
      );
      fireEvent.load(image);
      expect(view.container.querySelector("[style*='background-image']")).toBeNull();
      expect(image.className).toBe(paintClasses);
      previousImage = image;
    }
  });

  it("uses current image metadata for preview, copy and download after URL replacement", async () => {
    const { view } = renderCard(source());
    const replacement = source({ src: "blob:new-owner", fileName: "new.png", mime: "image/png" });
    view.rerender(
      <AppProvider>
        <ImageCard source={replacement} />
      </AppProvider>,
    );
    const bytes = new Uint8Array([137, 80, 78, 71]);
    const copyBytes = vi.spyOn(imageActions, "toClipboardPngBytes").mockResolvedValue(bytes);
    const fetchBytes = vi.spyOn(imageActions, "fetchImageBytes").mockResolvedValue(bytes);
    const copy = vi
      .fn<ReturnType<typeof bridge.readBridge>["copyImageToClipboard"]>()
      .mockResolvedValue(true);
    const save = vi
      .fn<ReturnType<typeof bridge.readBridge>["saveImageFile"]>()
      .mockResolvedValue(null);
    // This action-boundary fixture deliberately exposes only the two typed
    // methods under test; it performs no native clipboard or filesystem work.
    const imageBridge: Pick<
      ReturnType<typeof bridge.readBridge>,
      "copyImageToClipboard" | "saveImageFile"
    > = {
      copyImageToClipboard: copy,
      saveImageFile: save,
    };
    const read = vi
      .spyOn(bridge, "readBridge")
      .mockReturnValue(imageBridge as unknown as ReturnType<typeof bridge.readBridge>);
    const preview = vi.spyOn(lightbox, "openImageLightbox").mockImplementation(() => undefined);
    try {
      await act(async () => {
        fireEvent.click(view.getByRole("button", { name: "Open image preview" }));
        fireEvent.click(view.getByRole("button", { name: "Copy image" }));
        fireEvent.click(view.getByRole("button", { name: "Download image" }));
      });
      expect(preview).toHaveBeenCalledExactlyOnceWith(
        [
          {
            src: replacement.src,
            alt: replacement.alt,
            mime: replacement.mime,
            fileName: replacement.fileName,
          },
        ],
        0,
        { composerId: "thread" },
      );
      expect(copyBytes).toHaveBeenCalledExactlyOnceWith(replacement);
      expect(fetchBytes).toHaveBeenCalledExactlyOnceWith(replacement.src);
      expect(copy).toHaveBeenCalledExactlyOnceWith({ data: bytes });
      expect(save).toHaveBeenCalledExactlyOnceWith({ data: bytes, suggestedName: "new.png" });
    } finally {
      copyBytes.mockRestore();
      fetchBytes.mockRestore();
      read.mockRestore();
      preview.mockRestore();
    }
  });
});

describe("reserved slot", () => {
  it("reserves the same box while a host-held reference has no fetched URL", () => {
    const { view } = renderCard(source({ src: "", pending: true }));
    expect(view.container.querySelector("img")).toBeNull();
    const slot = view.container.querySelector<HTMLElement>("button > span[aria-hidden='true']")!;
    expect(slot.style.aspectRatio).toBe("800 / 600");
    expect(slot.style.height).toBe("auto");
    view.rerender(
      <AppProvider>
        <ImageCard source={source({ src: "blob:ready-image" })} />
      </AppProvider>,
    );
    expect(view.container.querySelector("img")?.style.aspectRatio).toBe(slot.style.aspectRatio);
  });

  it("gives a fetched image a definite pre-load box so nothing reflows", () => {
    // Regression: width/height attributes alone leave an unloaded <img> at 0x0
    // under `w-auto`, because there is no intrinsic size for aspect-ratio to
    // resolve against — the transcript then jumps when the bytes land.
    const { img } = renderCard(source({ width: 369, height: 800 }));
    expect(img.style.aspectRatio).toBe("369 / 800");
    expect(img.style.height).toBe("auto");
    // The definite width itself (a nested `min()`/`calc()`) cannot be asserted
    // here — jsdom's CSSOM rejects the value outright, so it appears in neither
    // `style.width` nor the serialized attribute. `reserveInlineImageSlot` covers
    // the computed string directly, and the real box stability was measured in
    // Chrome against the running app.
  });

  it("leaves an inline data image on its natural sizing", () => {
    const { img } = renderCard(
      source({ src: "data:image/png;base64,QQ==", width: 10, height: 20 }),
    );
    expect(img.style.aspectRatio).toBe("");
    expect(img.getAttribute("style") ?? "").not.toContain("width:");
  });

  it("reserves nothing when the host could not read the image size", () => {
    // exactOptionalPropertyTypes: build the source without the keys at all.
    const { width: _w, height: _h, ...noSize } = source();
    const { img } = renderCard(noSize);
    expect(img.getAttribute("style") ?? "").not.toContain("width:");
  });

  it("reconciles pre-upgrade unrotated metadata with EXIF-oriented decoded pixels and retains across remount", () => {
    const remoteRef = {
      threadId: "thread-exif",
      itemId: "item-exif",
      path: ["images", 0] as const,
      mime: "image/png",
      bytes: 200_000,
      width: 1640,
      height: 2360,
    };
    const first = renderCard(
      source({
        src: "blob:exif-landscape-card",
        width: 1640,
        height: 2360,
        remoteRef,
      }),
    );
    expect(first.img.style.aspectRatio).toBe("1640 / 2360");
    Object.defineProperties(first.img, {
      naturalWidth: { value: 960 },
      naturalHeight: { value: 667 },
    });
    fireEvent.load(first.img);
    expect(first.img.style.aspectRatio).toBe("2360 / 1640");
    expect(first.img).toHaveAttribute("width", "2360");
    expect(first.img).toHaveAttribute("height", "1640");
    first.view.unmount();

    const remounted = renderCard(
      source({
        src: "blob:exif-landscape-card-2",
        width: 1640,
        height: 2360,
        remoteRef,
      }),
    );
    expect(remounted.img.style.aspectRatio).toBe("2360 / 1640");
  });
});

describe("preview intent", () => {
  it("fires once after a 150 ms pointer rest and not after a leave", () => {
    vi.useFakeTimers();
    try {
      const onIntent = vi.fn<() => void>();
      const view = render(
        <AppProvider>
          <ImageCard source={source({ src: "blob:card" })} onPreviewIntent={onIntent} />
        </AppProvider>,
      );
      const card = view.container.querySelector("[data-poracode-image-card]")!;
      fireEvent.pointerEnter(card, { pointerType: "mouse" });
      act(() => {
        void vi.advanceTimersByTime(149);
      });
      expect(onIntent).not.toHaveBeenCalled();
      act(() => {
        void vi.advanceTimersByTime(1);
      });
      expect(onIntent).toHaveBeenCalledTimes(1);

      onIntent.mockClear();
      fireEvent.pointerEnter(card, { pointerType: "mouse" });
      act(() => {
        void vi.advanceTimersByTime(100);
      });
      fireEvent.pointerLeave(card);
      act(() => {
        void vi.advanceTimersByTime(100);
      });
      expect(onIntent).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("fires immediately on pointer down and on preview-button focus", () => {
    const onIntent = vi.fn<() => void>();
    const view = render(
      <AppProvider>
        <ImageCard source={source({ src: "blob:card" })} onPreviewIntent={onIntent} />
      </AppProvider>,
    );
    const card = view.container.querySelector("[data-poracode-image-card]")!;
    fireEvent.pointerDown(card, { pointerType: "mouse" });
    expect(onIntent).toHaveBeenCalledTimes(1);
    fireEvent.focus(view.getByRole("button", { name: "Open image preview" }));
    expect(onIntent).toHaveBeenCalledTimes(2);
  });

  it("does not fire after the card unmounts during the dwell", () => {
    vi.useFakeTimers();
    try {
      const onIntent = vi.fn<() => void>();
      const view = render(
        <AppProvider>
          <ImageCard source={source({ src: "blob:card" })} onPreviewIntent={onIntent} />
        </AppProvider>,
      );
      const card = view.container.querySelector("[data-poracode-image-card]")!;
      fireEvent.pointerEnter(card, { pointerType: "mouse" });
      act(() => {
        void vi.advanceTimersByTime(100);
      });
      view.unmount();
      act(() => {
        void vi.advanceTimersByTime(200);
      });
      expect(onIntent).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not attach the intent when the prop is absent or the source is empty", () => {
    vi.useFakeTimers();
    try {
      const onIntent = vi.fn<() => void>();
      const withoutProp = render(
        <AppProvider>
          <ImageCard source={source({ src: "blob:card" })} />
        </AppProvider>,
      );
      expect(() =>
        fireEvent.pointerEnter(withoutProp.container.querySelector("[data-poracode-image-card]")!),
      ).not.toThrow();
      const empty = render(
        <AppProvider>
          <ImageCard source={source({ src: "" })} onPreviewIntent={onIntent} />
        </AppProvider>,
      );
      fireEvent.pointerEnter(empty.container.querySelector("[data-poracode-image-card]")!);
      act(() => {
        void vi.advanceTimersByTime(200);
      });
      expect(onIntent).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
it("ignores touch pointers that may start a scroll", () => {
  vi.useFakeTimers();
  class TestPointerEvent extends MouseEvent {
    readonly pointerType: string;
    readonly pointerId = 1;
    constructor(type: string, init: PointerEventInit = {}) {
      super(type, init);
      this.pointerType = init.pointerType ?? "";
    }
  }
  vi.stubGlobal("PointerEvent", TestPointerEvent);
  try {
    const onIntent = vi.fn<() => void>();
    const view = render(
      <AppProvider>
        <ImageCard source={source({ src: "blob:card" })} onPreviewIntent={onIntent} />
      </AppProvider>,
    );
    const card = view.container.querySelector("[data-poracode-image-card]")!;
    fireEvent.pointerEnter(card, { pointerType: "touch" });
    act(() => {
      void vi.advanceTimersByTime(200);
    });
    expect(onIntent).not.toHaveBeenCalled();
    fireEvent.pointerDown(card, { pointerType: "touch" });
    expect(onIntent).not.toHaveBeenCalled();
    fireEvent.pointerEnter(card, { pointerType: "mouse" });
    act(() => {
      void vi.advanceTimersByTime(200);
    });
    expect(onIntent).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
