import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { ImageLightboxView, type LightboxImage } from "./ImageLightbox";

vi.mock("@/renderer/bridge", () => ({
  readBridge: () => ({
    copyImageToClipboard: vi.fn<() => Promise<boolean>>(),
    saveImageFile: vi.fn<() => Promise<string | null>>(),
    readLocalImageFile: vi.fn<() => Promise<Uint8Array>>(),
  }),
}));

vi.mock("../thread/useThreadGalleryImages", () => ({
  useThreadGalleryImages: vi.fn<() => void>(),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

type Resource = NonNullable<LightboxImage["resource"]>;

/** Controllable cache coordinate: full and preview URLs change independently. */
function createResource(initial: { key?: string; full?: string; preview?: string | null } = {}) {
  let full = initial.full ?? "";
  let preview = initial.preview ?? "";
  const fullListeners = new Set<() => void>();
  const previewListeners = new Set<() => void>();
  const calls: string[] = [];
  const request = vi.fn<NonNullable<Resource["request"]>>(() => {
    calls.push("request");
  });
  const requestPreview = vi.fn<NonNullable<Resource["requestPreview"]>>(() => {
    calls.push("requestPreview");
  });
  const resource: Resource = {
    key: initial.key ?? "coordinate",
    subscribe: (listener) => {
      fullListeners.add(listener);
      return () => {
        fullListeners.delete(listener);
      };
    },
    getSnapshot: () => full,
    request,
    ...(initial.preview !== null
      ? {
          getPreviewSnapshot: () => preview,
          subscribePreview: (listener: () => void) => {
            previewListeners.add(listener);
            return () => {
              previewListeners.delete(listener);
            };
          },
          requestPreview,
        }
      : {}),
  };
  return {
    resource,
    request,
    requestPreview,
    calls,
    setFull(next: string) {
      full = next;
      act(() => {
        for (const listener of fullListeners) listener();
      });
    },
    setPreview(next: string) {
      preview = next;
      act(() => {
        for (const listener of previewListeners) listener();
      });
    },
  };
}

function deferredDecode() {
  const decoded = Promise.withResolvers<void>();
  const decode = vi.fn<() => Promise<void>>(() => decoded.promise);
  const created: string[] = [];
  vi.stubGlobal(
    "Image",
    class {
      #src = "";
      get src() {
        return this.#src;
      }
      set src(value: string) {
        this.#src = value;
        created.push(value);
      }
      decode = decode;
    },
  );
  return { decoded, decode, created };
}

function renderLightbox(images: readonly LightboxImage[]) {
  return render(<ImageLightboxView images={images} initialIndex={0} onClose={() => {}} />);
}

function stageImage(): HTMLImageElement {
  // The stage image is `visibility: hidden` until its size is known.
  return screen.getByRole("img", { hidden: true });
}

function zoomReadout(): string {
  return document.querySelector(".poracode-image-lightbox__zoom-value")?.textContent ?? "";
}

describe("progressive stage", () => {
  it("paints the resource's card while the original is empty, then swaps in the decoded original keeping zoom", async () => {
    const { decoded, decode } = deferredDecode();
    const fake = createResource({ preview: "blob:card" });
    renderLightbox([
      { src: "", resource: fake.resource, alt: "big.png", width: 6000, height: 3000 },
    ]);

    expect(stageImage()).toHaveAttribute("src", "blob:card");
    expect(screen.queryByRole("status")).toBeNull();
    // The card is already on screen, so only the original is requested.
    expect(fake.requestPreview).not.toHaveBeenCalled();
    expect(fake.request).toHaveBeenCalled();
    expect(decode).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(zoomReadout()).toBe("150%");
    const before = stageImage().style.transform;

    fake.setFull("blob:full");
    // Decoding has not finished: the card stays until the original can paint.
    expect(stageImage()).toHaveAttribute("src", "blob:card");
    expect(decode).toHaveBeenCalledOnce();

    await act(async () => decoded.resolve());
    expect(stageImage()).toHaveAttribute("src", "blob:full");
    expect(zoomReadout()).toBe("150%");
    expect(stageImage().style.transform).toBe(before);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("decodes the original off-screen before showing it", async () => {
    const { decoded, created } = deferredDecode();
    const fake = createResource({ preview: "blob:card" });
    renderLightbox([{ src: "", resource: fake.resource, alt: "big.png" }]);
    fake.setFull("blob:full");
    expect(created).toEqual(["blob:full"]);
    expect(stageImage()).toHaveAttribute("src", "blob:card");
    await act(async () => decoded.resolve());
    expect(stageImage()).toHaveAttribute("src", "blob:full");
  });

  it("keeps the card when decoding the original fails", async () => {
    const { decoded } = deferredDecode();
    const fake = createResource({ preview: "blob:card" });
    renderLightbox([{ src: "", resource: fake.resource, alt: "big.png" }]);
    fake.setFull("blob:full");
    await act(async () => decoded.reject(new Error("invalid image")));
    expect(stageImage()).toHaveAttribute("src", "blob:card");
  });

  it("paints a card that arrives after the lightbox opened", () => {
    deferredDecode();
    const fake = createResource({ preview: "" });
    renderLightbox([{ src: "", resource: fake.resource, alt: "big.png" }]);
    expect(screen.getByRole("status")).toHaveTextContent("Loading…");
    expect(screen.queryByRole("img")).toBeNull();

    fake.setPreview("blob:card");
    expect(stageImage()).toHaveAttribute("src", "blob:card");
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("asks for the card before the original while nothing paints yet", () => {
    deferredDecode();
    const fake = createResource({ preview: "" });
    renderLightbox([{ src: "", resource: fake.resource, alt: "big.png" }]);
    expect(fake.requestPreview).toHaveBeenCalledWith("focus");
    expect(fake.request).toHaveBeenCalled();
    expect(fake.calls.slice(0, 2)).toEqual(["requestPreview", "request"]);
    expect(screen.getByRole("status")).toHaveTextContent("Loading…");
  });

  it("asks only for the original when the resource has no preview methods", () => {
    deferredDecode();
    const fake = createResource({ preview: null });
    renderLightbox([{ src: "", resource: fake.resource, alt: "big.png" }]);
    expect(fake.request).toHaveBeenCalled();
    expect(fake.requestPreview).not.toHaveBeenCalled();
    expect(screen.getByRole("status")).toHaveTextContent("Loading…");
  });

  it("subscribes to the selected resource's card at focus priority", () => {
    deferredDecode();
    const fake = createResource({ preview: "blob:card" });
    const subscribePreview = vi.fn<NonNullable<Resource["subscribePreview"]>>(
      fake.resource.subscribePreview!,
    );
    renderLightbox([{ src: "", resource: { ...fake.resource, subscribePreview }, alt: "big.png" }]);
    expect(subscribePreview).toHaveBeenCalledWith(expect.any(Function), "focus");
  });

  it("shows the opener's preview while the resource's original is empty, and requests the original", () => {
    deferredDecode();
    const fake = createResource({ preview: null });
    renderLightbox([
      {
        src: "blob:card",
        previewSrc: "blob:card",
        resource: fake.resource,
        alt: "shot.png",
        width: 800,
        height: 600,
      },
    ]);
    expect(stageImage()).toHaveAttribute("src", "blob:card");
    expect(screen.queryByRole("status")).toBeNull();
    expect(fake.request).toHaveBeenCalled();
    expect(fake.requestPreview).not.toHaveBeenCalled();
  });

  it("upgrades an opener's preview to the original once the resource resolves it", async () => {
    const { decoded } = deferredDecode();
    const fake = createResource({ preview: null });
    renderLightbox([
      { src: "blob:card", previewSrc: "blob:card", resource: fake.resource, alt: "shot.png" },
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    fake.setFull("blob:full");
    expect(stageImage()).toHaveAttribute("src", "blob:card");
    await act(async () => decoded.resolve());
    expect(stageImage()).toHaveAttribute("src", "blob:full");
    expect(zoomReadout()).toBe("150%");
  });

  it("follows the resource's live card over an opener preview it has replaced", () => {
    deferredDecode();
    const fake = createResource({ preview: "blob:card-b" });
    renderLightbox([
      {
        src: "blob:card-a",
        previewSrc: "blob:card-a",
        resource: fake.resource,
        alt: "shot.png",
      },
    ]);
    expect(stageImage()).toHaveAttribute("src", "blob:card-b");
    expect(fake.request).toHaveBeenCalled();
  });

  it("never paints an opener preview that its card-owning resource has not confirmed", () => {
    deferredDecode();
    const fake = createResource({ preview: "" });
    renderLightbox([
      {
        src: "blob:card-a",
        previewSrc: "blob:card-a",
        resource: fake.resource,
        alt: "shot.png",
        width: 800,
        height: 600,
      },
    ]);
    // The opener's URL may have been revoked by the card cache since it was taken.
    expect(screen.queryByRole("img", { hidden: true })).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("Loading…");
    expect(fake.requestPreview).toHaveBeenCalledWith("focus");
    expect(fake.request).toHaveBeenCalled();

    fake.setPreview("blob:card-b");
    expect(stageImage()).toHaveAttribute("src", "blob:card-b");
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("shows the original directly when the resource's card is the original itself", () => {
    deferredDecode();
    const fake = createResource({ full: "blob:same", preview: "blob:same" });
    renderLightbox([
      { src: "blob:thumb", previewSrc: "blob:thumb", resource: fake.resource, alt: "shot.png" },
    ]);
    expect(stageImage()).toHaveAttribute("src", "blob:same");
  });

  it("shows an opener preview equal to the original directly and keeps it when the card arrives", () => {
    deferredDecode();
    const fake = createResource({ full: "blob:full", preview: "" });
    renderLightbox([
      { src: "blob:full", previewSrc: "blob:full", resource: fake.resource, alt: "shot.png" },
    ]);
    expect(stageImage()).toHaveAttribute("src", "blob:full");
    expect(stageImage().style.visibility).toBe("");
    fireEvent.load(stageImage());
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(zoomReadout()).toBe("150%");

    fake.setPreview("blob:card");
    expect(stageImage()).toHaveAttribute("src", "blob:full");
    expect(zoomReadout()).toBe("150%");
  });

  it("keeps a loaded original when its card becomes available later", () => {
    deferredDecode();
    const fake = createResource({ full: "blob:full", preview: "" });
    renderLightbox([{ src: "", resource: fake.resource, alt: "big.png" }]);
    // Shown directly: nothing paints ahead of it.
    expect(stageImage()).toHaveAttribute("src", "blob:full");
    expect(stageImage().style.visibility).toBe("");
    fireEvent.load(stageImage());
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(zoomReadout()).toBe("200%");

    fake.setPreview("blob:card");
    expect(stageImage()).toHaveAttribute("src", "blob:full");
    expect(stageImage().style.visibility).toBe("");
    expect(zoomReadout()).toBe("200%");
  });

  it("paints a card that arrives for an original that never loads", async () => {
    const { decoded } = deferredDecode();
    const fake = createResource({ full: "blob:unreadable", preview: "" });
    renderLightbox([{ src: "", resource: fake.resource, alt: "broken.png" }]);
    expect(stageImage()).toHaveAttribute("src", "blob:unreadable");

    // No load event ever fires and decoding fails: the original was never shown.
    fake.setPreview("blob:card");
    await act(async () => decoded.reject(new Error("invalid image")));
    expect(stageImage()).toHaveAttribute("src", "blob:card");
  });

  describe("when a live update reorders the gallery", () => {
    /** The selected image is decoding behind its card; the neighbor already has its original. */
    function openReorderableGallery() {
      const { decoded } = deferredDecode();
      const selected = createResource({ key: "selected", preview: "blob:card-selected" });
      const neighbor = createResource({ key: "neighbor", full: "blob:full-neighbor", preview: "" });
      const first = {
        src: "",
        resource: selected.resource,
        alt: "selected.png",
        width: 600,
        height: 400,
      };
      const second = { src: "", resource: neighbor.resource, alt: "neighbor.png" };
      const view = renderLightbox([first, second]);
      expect(stageImage()).toHaveAttribute("src", "blob:card-selected");
      selected.setFull("blob:full-selected");
      expect(stageImage()).toHaveAttribute("src", "blob:card-selected");
      // The selected image moves to the other index: one render briefly selects the neighbor.
      const reorder = () =>
        view.rerender(
          <ImageLightboxView images={[second, first]} initialIndex={0} onClose={() => {}} />,
        );
      return { decoded, reorder };
    }

    it("shows the selected original when its decode resolves after the update", async () => {
      const { decoded, reorder } = openReorderableGallery();
      reorder();
      expect(screen.getByText("2 / 2")).toBeInTheDocument();
      expect(stageImage()).toHaveAttribute("src", "blob:card-selected");
      await act(async () => decoded.resolve());
      expect(stageImage()).toHaveAttribute("src", "blob:full-selected");
    });

    it("keeps the selected original when its decode resolved before the update", async () => {
      const { decoded, reorder } = openReorderableGallery();
      await act(async () => decoded.resolve());
      expect(stageImage()).toHaveAttribute("src", "blob:full-selected");
      reorder();
      expect(screen.getByText("2 / 2")).toBeInTheDocument();
      expect(stageImage()).toHaveAttribute("src", "blob:full-selected");
    });
  });

  it("does not use a card that is the original itself as a placeholder", async () => {
    const { decode } = deferredDecode();
    const fake = createResource({ full: "blob:same", preview: "blob:same" });
    renderLightbox([{ src: "blob:same", resource: fake.resource, alt: "small.png" }]);
    expect(stageImage()).toHaveAttribute("src", "blob:same");
    expect(decode).not.toHaveBeenCalled();
  });

  it("drops an opener preview when its original has been retired by the resource", () => {
    deferredDecode();
    const fake = createResource({ full: "blob:old-original", preview: null });
    renderLightbox([
      {
        src: "blob:old-original",
        previewSrc: "blob:thumbnail",
        resource: fake.resource,
        alt: "shot.png",
      },
    ]);
    expect(stageImage()).toHaveAttribute("src", "blob:thumbnail");

    fake.setFull("");
    expect(screen.queryByRole("img")).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("Loading…");
  });

  it("keeps zoom when the preview is replaced and the placeholder URL changes underneath", async () => {
    const { decoded } = deferredDecode();
    const fake = createResource({ preview: "blob:card-a" });
    renderLightbox([{ src: "", resource: fake.resource, alt: "big.png", width: 600, height: 400 }]);
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(zoomReadout()).toBe("200%");

    fake.setPreview("blob:card-b");
    expect(stageImage()).toHaveAttribute("src", "blob:card-b");
    expect(zoomReadout()).toBe("200%");

    fake.setFull("blob:full");
    await act(async () => decoded.resolve());
    expect(stageImage()).toHaveAttribute("src", "blob:full");
    expect(zoomReadout()).toBe("200%");
  });

  it("releases the card's aspect box so the decoded original can use its intrinsic size", async () => {
    const { decoded } = deferredDecode();
    const fake = createResource({ preview: "blob:card" });
    renderLightbox([
      { src: "", resource: fake.resource, alt: "big.png", width: 6000, height: 3000 },
    ]);
    const withCard = stageImage().getAttribute("style");
    expect(withCard).toContain("width");
    fake.setFull("blob:full");
    await act(async () => decoded.resolve());
    expect(stageImage().style.width).toBe("");
    expect(stageImage().style.aspectRatio).toBe("");
  });
});

function loadWithNaturalSize(image: HTMLImageElement, width: number, height: number) {
  Object.defineProperties(image, {
    naturalWidth: { configurable: true, value: width },
    naturalHeight: { configurable: true, value: height },
  });
  fireEvent.load(image);
}

describe("progressive stage sizing without known dimensions", () => {
  it("hides the card until its own size is known, then limits sizing to the placeholder", async () => {
    const { decoded } = deferredDecode();
    const fake = createResource({ full: "blob:full", preview: "blob:card" });
    renderLightbox([{ src: "", resource: fake.resource, alt: "big.png" }]);

    // The card paints while the original decodes, but no aspect box exists yet.
    expect(stageImage()).toHaveAttribute("src", "blob:card");
    expect(stageImage().style.visibility).toBe("hidden");
    expect(stageImage().getAttribute("style")).not.toContain("aspect-ratio");

    loadWithNaturalSize(stageImage(), 960, 480);
    expect(stageImage().style.visibility).toBe("");
    expect(stageImage().getAttribute("style")).toContain("aspect-ratio: 960 / 480");
    expect(stageImage().style.width).toContain("960px");

    await act(async () => decoded.resolve());
    expect(stageImage()).toHaveAttribute("src", "blob:full");
    expect(stageImage().style.visibility).toBe("");
    expect(stageImage().style.width).toBe("");
  });

  it("ignores a size reported by the original instead of the placeholder", async () => {
    const { decoded } = deferredDecode();
    const fake = createResource({ full: "blob:full", preview: "blob:card" });
    renderLightbox([{ src: "", resource: fake.resource, alt: "big.png" }]);
    await act(async () => decoded.resolve());
    expect(stageImage()).toHaveAttribute("src", "blob:full");

    loadWithNaturalSize(stageImage(), 6000, 3000);
    expect(stageImage().getAttribute("style")).not.toContain("aspect-ratio");
    expect(stageImage().style.visibility).toBe("");
  });

  it("does not reuse a measured size for a different placeholder", () => {
    deferredDecode();
    const fake = createResource({ preview: "blob:card-a" });
    renderLightbox([{ src: "", resource: fake.resource, alt: "big.png" }]);
    loadWithNaturalSize(stageImage(), 960, 480);
    expect(stageImage().style.visibility).toBe("");

    fake.setPreview("blob:card-b");
    expect(stageImage()).toHaveAttribute("src", "blob:card-b");
    expect(stageImage().style.visibility).toBe("hidden");
    expect(stageImage().getAttribute("style")).not.toContain("aspect-ratio");
  });

  it("never hides an opener preview that carries its dimensions", () => {
    deferredDecode();
    const fake = createResource({ full: "blob:original", preview: null });
    renderLightbox([
      {
        src: "blob:original",
        previewSrc: "blob:thumb",
        resource: fake.resource,
        alt: "card.png",
        width: 1200,
        height: 600,
      },
    ]);
    expect(stageImage()).toHaveAttribute("src", "blob:thumb");
    expect(stageImage().style.visibility).toBe("");
    expect(stageImage().getAttribute("style")).toContain("aspect-ratio: 1200 / 600");
  });
});

describe("progressive stage actions", () => {
  it("keeps copy and save available while only the card is painted", () => {
    deferredDecode();
    const fake = createResource({ preview: "blob:card" });
    const readBytes = vi.fn<NonNullable<LightboxImage["readBytes"]>>();
    renderLightbox([{ src: "", resource: fake.resource, readBytes, alt: "big.png" }]);
    expect(screen.getByRole("button", { name: "Copy image" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save image" })).toBeInTheDocument();
  });

  it("offers no actions while only the card is painted and the original cannot be read", () => {
    deferredDecode();
    const fake = createResource({ preview: "blob:card" });
    renderLightbox([{ src: "", resource: fake.resource, alt: "big.png" }]);
    expect(stageImage()).toHaveAttribute("src", "blob:card");
    expect(screen.queryByRole("button", { name: "Copy image" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Save image" })).toBeNull();
  });

  it("offers no actions without any painted image", () => {
    deferredDecode();
    const fake = createResource({ preview: "" });
    const readBytes = vi.fn<NonNullable<LightboxImage["readBytes"]>>();
    renderLightbox([{ src: "", resource: fake.resource, readBytes, alt: "big.png" }]);
    expect(screen.queryByRole("button", { name: "Copy image" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Save image" })).toBeNull();
  });
});
