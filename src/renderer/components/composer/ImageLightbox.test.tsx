import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { toast } from "@heroui/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import {
  RemoteEnvironmentImageCache,
  type RemoteEnvironmentImageBytes,
  type RemoteEnvironmentImageCacheOptions,
} from "@/shared/remote/clientEnvironmentImages";
import { createCacheImageReadiness } from "@/renderer/state/cacheImageReadiness";
import { galleryImageResource } from "../thread/ChatPane/parts/items/threadGalleryImageReadiness";
import type { RemoteImageRefValue } from "@/shared/remote";
import {
  ImageLightboxHost,
  ImageLightboxView,
  openAttachmentLightbox,
  openImageLightbox,
  closeImageLightboxForSource,
  closeImageLightbox,
  updateImageLightboxFromPreview,
  updateImageLightboxFromThread,
} from "./ImageLightbox";

const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1]);
const copyImageToClipboard = vi
  .fn<(payload: { data: Uint8Array }) => Promise<boolean>>()
  .mockResolvedValue(true);
const saveImageFile = vi
  .fn<(payload: { data: Uint8Array; suggestedName: string }) => Promise<string | null>>()
  .mockResolvedValue(null);
const readLocalImageFile = vi
  .fn<(payload: { url: string }) => Promise<Uint8Array>>()
  .mockResolvedValue(png);

vi.mock("@/renderer/bridge", () => ({
  readBridge: () => ({ copyImageToClipboard, saveImageFile, readLocalImageFile }),
}));

vi.mock("../thread/useThreadGalleryImages", () => ({
  useThreadGalleryImages: vi.fn<() => void>(),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  copyImageToClipboard.mockResolvedValue(true);
});

function openPreview() {
  const onClose = vi.fn<() => void>();
  render(
    <ImageLightboxView
      images={[
        { src: "poracode-local:///C:/images/sample.png", alt: "sample.png" },
        { src: "data:image/png;base64,iVBORw==", alt: "Generated landscape" },
      ]}
      initialIndex={0}
      onClose={onClose}
    />,
  );
  return onClose;
}

class TestPointerEvent extends MouseEvent {
  readonly pointerId: number;
  readonly pointerType: string;

  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init);
    this.pointerId = init.pointerId ?? 0;
    this.pointerType = init.pointerType ?? "";
  }
}

const gestureStageRect = {
  left: 0,
  top: 0,
  right: 400,
  bottom: 300,
  width: 400,
  height: 300,
  x: 0,
  y: 0,
  toJSON: () => ({}),
} as DOMRect;

function renderGestureImage(
  images: Parameters<typeof ImageLightboxView>[0]["images"] = [
    { src: "data:image/png;base64,AAA", alt: "Gesture image" },
  ],
) {
  vi.stubGlobal("PointerEvent", TestPointerEvent);
  const onClose = vi.fn<() => void>();
  render(<ImageLightboxView images={images} initialIndex={0} onClose={onClose} />);
  const stage = document.querySelector(".poracode-image-lightbox__stage") as HTMLDivElement;
  const image = document.querySelector(".poracode-image-lightbox__image") as HTMLImageElement;
  Object.defineProperties(stage, {
    clientWidth: { value: 400, configurable: true },
    clientHeight: { value: 300, configurable: true },
    getBoundingClientRect: { value: () => gestureStageRect, configurable: true },
  });
  const captured = { stage: new Set<number>(), image: new Set<number>() };
  const defineCapture = (target: HTMLElement, ids: Set<number>) => {
    Object.defineProperties(target, {
      setPointerCapture: {
        value: (pointerId: number) => ids.add(pointerId),
        configurable: true,
      },
      hasPointerCapture: {
        value: (pointerId: number) => ids.has(pointerId),
        configurable: true,
      },
      releasePointerCapture: {
        value: (pointerId: number) => ids.delete(pointerId),
        configurable: true,
      },
    });
  };
  defineCapture(stage, captured.stage);
  defineCapture(image, captured.image);
  Object.defineProperties(image, {
    clientWidth: { value: 400, configurable: true },
    clientHeight: { value: 300, configurable: true },
  });
  return { stage, image, onClose, captured };
}

function dispatchWheel(stage: HTMLDivElement, init: WheelEventInit) {
  let event!: WheelEvent;
  act(() => {
    event = new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      ...init,
    });
    stage.dispatchEvent(event);
  });
  return event;
}

function dispatchGesture(stage: HTMLDivElement, type: string, scale: number) {
  let event!: Event;
  act(() => {
    event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperties(event, {
      scale: { value: scale },
      clientX: { value: 200 },
      clientY: { value: 150 },
    });
    stage.dispatchEvent(event);
  });
  return event;
}

describe("lightbox gestural zoom", () => {
  it("toggles double-click fit to 2x at the click anchor and back to fit", () => {
    const { image } = renderGestureImage();

    fireEvent.doubleClick(image, { clientX: 100, clientY: 75 });
    expect(screen.getByText("200%")).toBeInTheDocument();
    expect(image).toHaveStyle({ transform: "translate3d(100px, 75px, 0) scale(2)" });

    fireEvent.doubleClick(image, { clientX: 100, clientY: 75 });
    expect(screen.getByText("100%")).toBeInTheDocument();
    expect(image).toHaveStyle({ transform: "translate3d(0px, 0px, 0) scale(1)" });
  });

  it("zooms only ctrl+wheel, anchors at the pointer, and leaves plain wheel alone", () => {
    const { stage, image } = renderGestureImage();

    const plain = dispatchWheel(stage, { deltaY: -100, clientX: 200, clientY: 150 });
    expect(plain.defaultPrevented).toBe(false);
    expect(screen.getByText("100%")).toBeInTheDocument();

    const zoom = dispatchWheel(stage, {
      deltaY: -100,
      clientX: 100,
      clientY: 75,
      ctrlKey: true,
    });
    expect(zoom.defaultPrevented).toBe(true);
    expect(screen.getByText("122%")).toBeInTheDocument();
    const pan = /translate3d\(([-\d.]+)px, ([-\d.]+)px/.exec(image.style.transform);
    expect(pan).not.toBeNull();
    expect(Number(pan![1])).toBeCloseTo(22.14, 1);
    expect(Number(pan![2])).toBeCloseTo(16.61, 1);

    const out = dispatchWheel(stage, {
      deltaY: 100,
      clientX: 100,
      clientY: 75,
      ctrlKey: true,
    });
    expect(out.defaultPrevented).toBe(true);
    expect(screen.getByText("100%")).toBeInTheDocument();
  });

  it.each([
    { name: "pixel", deltaY: -16, deltaMode: 0, expected: "103%" },
    { name: "line", deltaY: -1, deltaMode: 1, expected: "103%" },
    { name: "page", deltaY: -1, deltaMode: 2, expected: "182%" },
  ])("normalizes $name wheel deltas", ({ deltaY, deltaMode, expected }) => {
    const { stage } = renderGestureImage();
    dispatchWheel(stage, { deltaY, deltaMode, ctrlKey: true, clientX: 200, clientY: 150 });
    expect(screen.getByText(expected)).toBeInTheDocument();
  });

  it("accumulates batched wheel increments and clamps the scale", () => {
    const { stage } = renderGestureImage();
    act(() => {
      for (let index = 0; index < 2; index += 1) {
        stage.dispatchEvent(
          new WheelEvent("wheel", {
            bubbles: true,
            cancelable: true,
            deltaY: -100,
            ctrlKey: true,
            clientX: 200,
            clientY: 150,
          }),
        );
      }
    });
    expect(screen.getByText("149%")).toBeInTheDocument();

    dispatchWheel(stage, { deltaY: -10_000, ctrlKey: true, clientX: 200, clientY: 150 });
    expect(screen.getByText("400%")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Zoom in" })).toBeDisabled();

    dispatchWheel(stage, { deltaY: 10_000, ctrlKey: true, clientX: 200, clientY: 150 });
    expect(screen.getByText("100%")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Zoom out" })).toBeDisabled();
  });

  it("pinches out and in with two distinct touch pointers", () => {
    const { image } = renderGestureImage();
    fireEvent.pointerDown(image, {
      pointerId: 1,
      pointerType: "touch",
      button: 0,
      clientX: 150,
      clientY: 150,
    });
    fireEvent.pointerDown(image, {
      pointerId: 2,
      pointerType: "touch",
      button: 0,
      clientX: 250,
      clientY: 150,
    });
    act(() => {
      fireEvent.pointerMove(image, {
        pointerId: 1,
        pointerType: "touch",
        clientX: 100,
        clientY: 150,
      });
      fireEvent.pointerMove(image, {
        pointerId: 2,
        pointerType: "touch",
        clientX: 300,
        clientY: 150,
      });
    });
    expect(screen.getByText("200%")).toBeInTheDocument();
    expect(image).toHaveStyle({ transform: "translate3d(0px, 0px, 0) scale(2)" });

    act(() => {
      fireEvent.pointerMove(image, {
        pointerId: 1,
        pointerType: "touch",
        clientX: 150,
        clientY: 150,
      });
      fireEvent.pointerMove(image, {
        pointerId: 2,
        pointerType: "touch",
        clientX: 250,
        clientY: 150,
      });
    });
    expect(screen.getByText("100%")).toBeInTheDocument();
    expect(image).toHaveStyle({ transform: "translate3d(0px, 0px, 0) scale(1)" });
  });

  it("translates a pinch midpoint and continues with the remaining pointer", () => {
    const { image } = renderGestureImage();
    fireEvent.pointerDown(image, {
      pointerId: 1,
      pointerType: "touch",
      button: 0,
      clientX: 150,
      clientY: 150,
    });
    fireEvent.pointerDown(image, {
      pointerId: 2,
      pointerType: "touch",
      button: 0,
      clientX: 250,
      clientY: 150,
    });
    act(() => {
      fireEvent.pointerMove(image, {
        pointerId: 1,
        pointerType: "touch",
        clientX: 100,
        clientY: 150,
      });
      fireEvent.pointerMove(image, {
        pointerId: 2,
        pointerType: "touch",
        clientX: 300,
        clientY: 150,
      });
      fireEvent.pointerMove(image, {
        pointerId: 1,
        pointerType: "touch",
        clientX: 120,
        clientY: 150,
      });
      fireEvent.pointerMove(image, {
        pointerId: 2,
        pointerType: "touch",
        clientX: 320,
        clientY: 150,
      });
    });
    expect(screen.getByText("200%")).toBeInTheDocument();
    expect(image).toHaveStyle({ transform: "translate3d(20px, 0px, 0) scale(2)" });

    fireEvent.pointerUp(image, { pointerId: 2, pointerType: "touch" });
    fireEvent.pointerMove(image, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 150,
      clientY: 160,
    });
    expect(image).toHaveStyle({ transform: "translate3d(50px, 10px, 0) scale(2)" });
  });

  it("cancels pointers and ignores their later moves", () => {
    const { image } = renderGestureImage();
    fireEvent.pointerDown(image, {
      pointerId: 1,
      pointerType: "touch",
      button: 0,
      clientX: 150,
      clientY: 150,
    });
    fireEvent.pointerDown(image, {
      pointerId: 2,
      pointerType: "touch",
      button: 0,
      clientX: 250,
      clientY: 150,
    });
    act(() => {
      fireEvent.pointerMove(image, {
        pointerId: 1,
        pointerType: "touch",
        clientX: 100,
        clientY: 150,
      });
      fireEvent.pointerMove(image, {
        pointerId: 2,
        pointerType: "touch",
        clientX: 300,
        clientY: 150,
      });
    });
    const before = image.style.transform;
    fireEvent.pointerCancel(image, { pointerId: 1, pointerType: "touch" });
    fireEvent.lostPointerCapture(image, { pointerId: 2, pointerType: "touch" });
    fireEvent.pointerMove(image, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 50,
      clientY: 50,
    });
    expect(image.style.transform).toBe(before);
  });

  it("suppresses dismissal after a gesture but lets a fresh backdrop click close", () => {
    const { stage, image, onClose } = renderGestureImage();
    fireEvent.pointerDown(image, {
      pointerId: 1,
      pointerType: "touch",
      button: 0,
      clientX: 150,
      clientY: 150,
    });
    fireEvent.pointerDown(image, {
      pointerId: 2,
      pointerType: "touch",
      button: 0,
      clientX: 250,
      clientY: 150,
    });
    act(() => {
      fireEvent.pointerMove(image, {
        pointerId: 1,
        pointerType: "touch",
        clientX: 100,
        clientY: 150,
      });
      fireEvent.pointerMove(image, {
        pointerId: 2,
        pointerType: "touch",
        clientX: 300,
        clientY: 150,
      });
    });

    fireEvent.click(stage);
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.pointerUp(image, { pointerId: 1, pointerType: "touch" });
    fireEvent.pointerUp(image, { pointerId: 2, pointerType: "touch" });
    fireEvent.pointerDown(stage, {
      pointerId: 9,
      pointerType: "mouse",
      button: 0,
      clientX: 10,
      clientY: 10,
    });
    fireEvent.pointerUp(stage, {
      pointerId: 9,
      pointerType: "mouse",
      button: 0,
      clientX: 10,
      clientY: 10,
    });
    fireEvent.click(stage);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("uses native WebKit gesture scale and ignores ctrl+wheel while it is active", () => {
    const { stage } = renderGestureImage();
    expect(dispatchGesture(stage, "gesturestart", 1).defaultPrevented).toBe(true);
    dispatchGesture(stage, "gesturechange", 1.5);
    expect(screen.getByText("150%")).toBeInTheDocument();
    dispatchGesture(stage, "gesturechange", 2);
    expect(screen.getByText("200%")).toBeInTheDocument();

    const wheel = dispatchWheel(stage, {
      deltaY: -100,
      ctrlKey: true,
      clientX: 200,
      clientY: 150,
    });
    expect(wheel.defaultPrevented).toBe(true);
    expect(screen.getByText("200%")).toBeInTheDocument();
    dispatchGesture(stage, "gestureend", 2);
  });

  it("does not apply native gesture scale while two touch pointers own the pinch", () => {
    const { stage, image } = renderGestureImage();
    fireEvent.pointerDown(image, {
      pointerId: 1,
      pointerType: "touch",
      button: 0,
      clientX: 150,
      clientY: 150,
    });
    fireEvent.pointerDown(image, {
      pointerId: 2,
      pointerType: "touch",
      button: 0,
      clientX: 250,
      clientY: 150,
    });
    dispatchGesture(stage, "gesturestart", 1);
    dispatchGesture(stage, "gesturechange", 2);
    expect(screen.getByText("100%")).toBeInTheDocument();
  });

  it("resets on image navigation and ignores a stale pointer move", () => {
    const { stage, image } = renderGestureImage([
      { src: "data:image/png;base64,AAA", alt: "First" },
      { src: "data:image/png;base64,BBB", alt: "Second" },
    ]);
    dispatchWheel(stage, { deltaY: -100, ctrlKey: true, clientX: 200, clientY: 150 });
    fireEvent.pointerDown(image, {
      pointerId: 7,
      pointerType: "touch",
      button: 0,
      clientX: 100,
      clientY: 100,
    });
    fireEvent.pointerMove(image, {
      pointerId: 7,
      pointerType: "touch",
      clientX: 150,
      clientY: 100,
    });
    dispatchGesture(stage, "gesturestart", 1);
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(screen.getByText("2 / 2")).toBeInTheDocument();
    expect(screen.getByText("100%")).toBeInTheDocument();

    dispatchGesture(stage, "gesturechange", 2);
    dispatchGesture(stage, "gesturechange", 3);
    expect(screen.getByText("100%")).toBeInTheDocument();
    const before = image.style.transform;
    fireEvent.pointerMove(image, {
      pointerId: 7,
      pointerType: "touch",
      clientX: 300,
      clientY: 300,
    });
    expect(image.style.transform).toBe(before);

    dispatchGesture(stage, "gesturestart", 1);
    dispatchGesture(stage, "gesturechange", 2);
    expect(screen.getByText("200%")).toBeInTheDocument();
  });

  it("resets captured pointers and native gestures for identical-src gallery entries", () => {
    const { stage, image, captured } = renderGestureImage([
      { src: "data:image/png;base64,AAA", alt: "First" },
      { src: "data:image/png;base64,AAA", alt: "Second" },
    ]);
    fireEvent.pointerDown(image, {
      pointerId: 1,
      pointerType: "touch",
      button: 0,
      clientX: 150,
      clientY: 150,
    });
    fireEvent.pointerDown(image, {
      pointerId: 2,
      pointerType: "touch",
      button: 0,
      clientX: 250,
      clientY: 150,
    });
    act(() => {
      fireEvent.pointerMove(image, {
        pointerId: 1,
        pointerType: "touch",
        clientX: 100,
        clientY: 150,
      });
      fireEvent.pointerMove(image, {
        pointerId: 2,
        pointerType: "touch",
        clientX: 300,
        clientY: 150,
      });
    });
    expect(screen.getByText("200%")).toBeInTheDocument();
    dispatchGesture(stage, "gesturestart", 1);

    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(screen.getByAltText("Second")).toBeInTheDocument();
    expect(screen.getByText("100%")).toBeInTheDocument();
    expect(captured.image.size).toBe(0);
    const before = image.style.transform;
    fireEvent.pointerMove(image, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 300,
      clientY: 300,
    });
    expect(image.style.transform).toBe(before);

    dispatchGesture(stage, "gesturechange", 2);
    dispatchGesture(stage, "gesturechange", 3);
    expect(screen.getByText("100%")).toBeInTheDocument();
    dispatchGesture(stage, "gesturestart", 1);
    dispatchGesture(stage, "gesturechange", 2);
    expect(screen.getByText("200%")).toBeInTheDocument();
  });

  it("captures a stage-origin touch on the stage and still dismisses a normal backdrop tap", () => {
    const { stage, onClose, captured } = renderGestureImage();
    fireEvent.pointerDown(stage, {
      pointerId: 1,
      pointerType: "touch",
      button: 0,
      clientX: 50,
      clientY: 50,
    });
    expect(captured.stage.has(1)).toBe(true);
    expect(captured.image.size).toBe(0);
    fireEvent.pointerUp(stage, { pointerId: 1, pointerType: "touch" });
    expect(captured.stage.has(1)).toBe(false);
    fireEvent.click(stage);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("does not suppress a small stage tap", () => {
    const { stage, onClose } = renderGestureImage();
    fireEvent.pointerDown(stage, {
      pointerId: 1,
      pointerType: "touch",
      button: 0,
      clientX: 50,
      clientY: 50,
    });
    fireEvent.pointerMove(stage, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 52,
      clientY: 51,
    });
    fireEvent.pointerUp(stage, { pointerId: 1, pointerType: "touch" });
    fireEvent.click(stage);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("pinches when the first touch starts on the stage", () => {
    const { stage, captured } = renderGestureImage();
    fireEvent.pointerDown(stage, {
      pointerId: 1,
      pointerType: "touch",
      button: 0,
      clientX: 150,
      clientY: 150,
    });
    fireEvent.pointerDown(stage, {
      pointerId: 2,
      pointerType: "touch",
      button: 0,
      clientX: 250,
      clientY: 150,
    });
    expect(captured.stage.size).toBe(2);
    expect(captured.image.size).toBe(0);
    act(() => {
      fireEvent.pointerMove(stage, {
        pointerId: 1,
        pointerType: "touch",
        clientX: 100,
        clientY: 150,
      });
      fireEvent.pointerMove(stage, {
        pointerId: 2,
        pointerType: "touch",
        clientX: 300,
        clientY: 150,
      });
    });
    expect(screen.getByText("200%")).toBeInTheDocument();
  });

  it("suppresses dismissal when a second pointer joins without motion", () => {
    const { stage, onClose } = renderGestureImage();
    fireEvent.pointerDown(stage, {
      pointerId: 1,
      pointerType: "touch",
      button: 0,
      clientX: 150,
      clientY: 150,
    });
    fireEvent.pointerDown(stage, {
      pointerId: 2,
      pointerType: "touch",
      button: 0,
      clientX: 250,
      clientY: 150,
    });
    fireEvent.pointerUp(stage, { pointerId: 1, pointerType: "touch" });
    fireEvent.pointerUp(stage, { pointerId: 2, pointerType: "touch" });
    fireEvent.click(stage);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("suppresses dismissal after a real stage drag", () => {
    const { stage, onClose } = renderGestureImage();
    fireEvent.pointerDown(stage, {
      pointerId: 1,
      pointerType: "touch",
      button: 0,
      clientX: 50,
      clientY: 50,
    });
    fireEvent.pointerMove(stage, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 80,
      clientY: 50,
    });
    fireEvent.pointerUp(stage, { pointerId: 1, pointerType: "touch" });
    fireEvent.click(stage);
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("image preview toolbar", () => {
  it("loads and subscribes to only the selected remote attachment's original", async () => {
    const pending: Array<(value: RemoteEnvironmentImageBytes) => void> = [];
    const fetchBytes = vi.fn<RemoteEnvironmentImageCacheOptions["fetchBytes"]>(
      () =>
        new Promise<RemoteEnvironmentImageBytes>((resolve) => {
          pending.push(resolve);
        }),
    );
    const revokeObjectUrl = vi.fn<(url: string) => void>();
    const cache = new RemoteEnvironmentImageCache({
      fetchBytes,
      createObjectUrl: () => "blob:original",
      revokeObjectUrl,
    });
    const readiness = createCacheImageReadiness(cache);
    const attachments = ["first", "second"].map((name) => ({
      id: name,
      path: `/attachments/${name}.png`,
      name: `${name}.png`,
      isImage: true,
    }));
    const originals = () =>
      fetchBytes.mock.calls.map((call) => call[0]).filter((path) => !path.includes("variant="));
    const view = render(<ImageLightboxHost />);
    try {
      act(() =>
        openAttachmentLightbox(attachments, 1, (path) => cache.localImageUrl(path), readiness),
      );
      expect(screen.getByRole("status")).toHaveTextContent("Loading…");
      await waitFor(() => expect(originals()).toHaveLength(1));
      expect(originals()[0]).toContain(encodeURIComponent(attachments[1]!.path));
      // The selected attachment may fetch its card preview first, and the neighbor slide
      // prefetches its card; only the open attachment's original is ever requested.
      const neighborPath = encodeURIComponent(attachments[0]!.path);
      expect(originals().every((path) => !path.includes(neighborPath))).toBe(true);
      await act(async () => {
        for (const resolve of pending.splice(0)) resolve({ bytes: png, contentType: "image/png" });
      });
      expect(screen.getByRole("img", { name: "second.png" })).toHaveAttribute(
        "src",
        "blob:original",
      );
      expect(screen.queryByRole("status")).toBeNull();
      expect(originals()).toHaveLength(1);
      fireEvent.click(screen.getByRole("button", { name: "Previous image" }));
      // The neighbor's prefetched card paints at once; only now is its original requested.
      await waitFor(() => expect(originals()).toHaveLength(2));
      expect(originals()[1]).toContain(encodeURIComponent(attachments[0]!.path));
    } finally {
      view.unmount();
      cache.dispose();
    }
    expect(revokeObjectUrl).toHaveBeenCalledWith("blob:original");
  });

  it("keeps pasted bytes visible without requesting the remote original", () => {
    const cache = new RemoteEnvironmentImageCache({
      fetchBytes: vi.fn<() => Promise<never>>(),
      createObjectUrl: vi.fn<() => string>(),
      revokeObjectUrl: vi.fn<(url: string) => void>(),
    });
    const readiness = createCacheImageReadiness(cache);
    const request = vi.spyOn(readiness, "requestPath");
    const view = render(<ImageLightboxHost />);
    try {
      act(() =>
        openAttachmentLightbox(
          [
            {
              id: "pasted",
              path: "/attachments/pasted.png",
              name: "pasted.png",
              isImage: true,
              previewUrl: "blob:pasted",
            },
          ],
          0,
          readiness.resolvePath,
          readiness,
        ),
      );
      expect(screen.getByRole("img", { name: "pasted.png" })).toHaveAttribute("src", "blob:pasted");
      expect(request).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      cache.dispose();
    }
  });

  it("keeps a pasted attachment's original filename and format behind its blob URL", async () => {
    const webp = new Uint8Array([82, 73, 70, 70]);
    vi.stubGlobal(
      "fetch",
      vi
        .fn<() => Promise<{ ok: boolean; arrayBuffer: () => Promise<ArrayBuffer> }>>()
        .mockResolvedValue({ ok: true, arrayBuffer: async () => webp.buffer }),
    );
    render(<ImageLightboxHost />);
    act(() =>
      openAttachmentLightbox(
        [
          {
            id: "pasted",
            path: "C:/attachments/Pasted image.webp",
            name: "Pasted image.webp",
            previewUrl: "blob:opaque-id",
            mimeType: "image/webp",
            isImage: true,
          },
        ],
        0,
      ),
    );

    fireEvent.click(screen.getByRole("button", { name: "Save image" }));
    await waitFor(() =>
      expect(saveImageFile).toHaveBeenCalledWith({
        data: webp,
        suggestedName: "Pasted image.webp",
      }),
    );
  });
  it("copies a local attachment without closing or changing the zoomed preview", async () => {
    const onClose = openPreview();
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    fireEvent.click(screen.getByRole("button", { name: "Copy image" }));
    await waitFor(() => expect(copyImageToClipboard).toHaveBeenCalledWith({ data: png }));
    expect(readLocalImageFile).toHaveBeenCalledWith({
      url: "poracode-local:///C:/images/sample.png",
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(document.querySelector(".poracode-image-lightbox__image")).toHaveStyle({
      transform: "translate3d(0px, 0px, 0) scale(1.5)",
    });
  });

  it("saves the currently displayed generated image with the original bytes", async () => {
    const fetchMock = vi
      .fn<(src: string) => Promise<{ ok: boolean; arrayBuffer: () => Promise<ArrayBuffer> }>>()
      .mockResolvedValue({ ok: true, arrayBuffer: async () => png.buffer });
    vi.stubGlobal("fetch", fetchMock);
    const onClose = openPreview();
    fireEvent.click(screen.getByRole("button", { name: "Next image" }));

    fireEvent.click(screen.getByRole("button", { name: "Save image" }));
    await waitFor(() =>
      expect(saveImageFile).toHaveBeenCalledWith({
        data: png,
        suggestedName: "generated-landscape.png",
      }),
    );
    expect(fetchMock).toHaveBeenCalledWith("data:image/png;base64,iVBORw==");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("keeps gallery keyboard navigation and Escape available from the toolbar", () => {
    const onClose = openPreview();
    const copy = screen.getByRole("button", { name: "Copy image" });
    expect(copy.closest(".poracode-image-lightbox__footer")).not.toBeNull();
    expect(
      screen
        .getByRole("button", { name: "Save image" })
        .closest(".poracode-image-lightbox__footer"),
    ).not.toBeNull();
    fireEvent.keyDown(copy, { key: "ArrowRight" });
    expect(
      screen.getByRole("img", { name: "Generated landscape" }).closest("[data-slide]"),
    ).toHaveAttribute("data-slide", "current");
    expect(screen.queryByRole("img", { name: "sample.png" })).toBeNull();
    fireEvent.keyDown(copy, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
  });
  it("reports clipboard rejection and read errors", async () => {
    const danger = vi.spyOn(toast, "danger").mockImplementation(() => undefined as never);
    copyImageToClipboard.mockResolvedValue(false);
    openPreview();
    fireEvent.click(screen.getByRole("button", { name: "Copy image" }));
    await waitFor(() => expect(danger).toHaveBeenCalledWith("Unable to copy image."));
    readLocalImageFile.mockRejectedValueOnce(new Error("missing file"));

    fireEvent.click(screen.getByRole("button", { name: "Save image" }));
    await waitFor(() => expect(danger).toHaveBeenCalledWith("Unable to save image."));
  });
});

it("keeps stable editor lightbox zoom and pinned actions until the exact owning source retires", async () => {
  const readBytes = vi.fn<() => Promise<Uint8Array<ArrayBuffer>>>().mockResolvedValue(png);
  render(<ImageLightboxHost />);
  act(() =>
    openImageLightbox(
      [{ src: "https://media.test/stable", alt: "image.png", fileName: "image.png", readBytes }],
      0,
    ),
  );
  fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
  const before = screen.getByRole("img").style.transform;
  act(() => closeImageLightboxForSource("https://media.test/unrelated"));
  expect(screen.getByRole("img")).toHaveAttribute("src", "https://media.test/stable");
  expect(screen.getByRole("img").style.transform).toBe(before);
  fireEvent.click(screen.getByRole("button", { name: "Save image" }));
  await waitFor(() => expect(readBytes).toHaveBeenCalledOnce());
  act(() => closeImageLightboxForSource("https://media.test/stable"));
  expect(screen.queryByRole("img")).toBeNull();
  act(() => closeImageLightbox());
});

describe("progressive image preview", () => {
  function deferredDecode() {
    const decoded = Promise.withResolvers<void>();
    const decode = vi.fn<() => Promise<void>>(() => decoded.promise);
    vi.stubGlobal(
      "Image",
      class {
        src = "";
        decode = decode;
      },
    );
    return decoded;
  }

  it("retains the thumbnail through gallery updates until the original decodes, preserving zoom", async () => {
    const decoded = deferredDecode();
    render(<ImageLightboxHost />);
    act(() =>
      openImageLightbox(
        [
          {
            src: "blob:thumbnail",
            previewSrc: "blob:thumbnail",
            alt: "shot.png",
            width: 800,
            height: 600,
          },
        ],
        0,
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    const before = screen.getByRole("img").getAttribute("style");
    act(() =>
      updateImageLightboxFromPreview("blob:thumbnail", [
        { src: "blob:other", alt: "other.png" },
        {
          src: "blob:original",
          previewSrc: "blob:thumbnail",
          alt: "shot.png",
          width: 800,
          height: 600,
        },
      ]),
    );
    expect(screen.getByRole("img")).toHaveAttribute("src", "blob:thumbnail");
    expect(screen.getByRole("img").getAttribute("style")).toBe(before);
    expect(screen.getByText("2 / 2")).toBeInTheDocument();
    await act(async () => decoded.resolve());
    expect(screen.getByRole("img")).toHaveAttribute("src", "blob:original");
    expect(screen.getByRole("img").getAttribute("style")).toBe(before);
    fireEvent.click(screen.getByRole("button", { name: "Previous image" }));
    expect(screen.getByRole("img")).toHaveAttribute("src", "blob:other");
    expect(screen.getByText("100%")).toBeInTheDocument();
  });

  it("lays a live thread gallery out oldest to latest when a single-image preview upgrades", () => {
    render(<ImageLightboxHost />);
    act(() => openImageLightbox([{ src: "blob:current", alt: "current" }], 0));
    // Thread galleries arrive newest first.
    act(() =>
      updateImageLightboxFromPreview(
        "blob:current",
        [
          { src: "blob:newest", alt: "newest" },
          { src: "blob:current", alt: "current" },
          { src: "blob:oldest", alt: "oldest" },
        ],
        "thread",
      ),
    );
    expect(screen.getByRole("dialog")).toHaveAccessibleName("current");
    expect(screen.getByText("2 / 3")).toBeInTheDocument();
    expect(
      screen.getAllByRole("button", { name: /Open image \d of 3/ }).map((tile) => tile.title),
    ).toEqual(["oldest", "current", "newest"]);
    fireEvent.click(screen.getByRole("button", { name: "Previous image" }));
    expect(screen.getByRole("dialog")).toHaveAccessibleName("oldest");
    act(closeImageLightbox);
  });

  it("keeps the thumbnail when original decoding fails", async () => {
    const decoded = deferredDecode();
    render(
      <ImageLightboxView
        images={[{ src: "blob:original", previewSrc: "blob:thumbnail", alt: "shot.png" }]}
        initialIndex={0}
        onClose={() => {}}
      />,
    );
    await act(async () => decoded.reject(new Error("invalid image")));
    expect(screen.getByRole("img", { hidden: true })).toHaveAttribute("src", "blob:thumbnail");
  });

  it("preserves the current thumbnail when the live thread refreshes before decoding", () => {
    deferredDecode();
    render(<ImageLightboxHost />);
    act(() =>
      openImageLightbox(
        [{ src: "blob:original", previewSrc: "blob:thumbnail", alt: "shot.png" }],
        0,
        { liveThreadId: "thread" },
      ),
    );
    act(() => updateImageLightboxFromThread("thread", [{ src: "blob:original", alt: "shot.png" }]));
    expect(screen.getByRole("img", { hidden: true })).toHaveAttribute("src", "blob:thumbnail");
  });

  it.each([true, false])(
    "retires revoked resource URLs while preserving zoom (original decoded: %s)",
    async (decodedBeforeRetirement) => {
      const oldDecode = Promise.withResolvers<void>();
      const decode = vi.fn<() => Promise<void>>(() => oldDecode.promise);
      vi.stubGlobal(
        "Image",
        class {
          src = "";
          decode = decode;
        },
      );
      let snapshot = "blob:old-original";
      const resource = {
        key: "stable-coordinate",
        subscribe: vi.fn<(listener: () => void) => () => void>(() => () => {}),
        getSnapshot: () => snapshot,
        request: vi.fn<() => void>(),
      };
      render(<ImageLightboxHost />);
      act(() =>
        openImageLightbox(
          [
            {
              src: snapshot,
              previewSrc: "blob:thumbnail",
              resource,
              alt: "shot.png",
              width: 800,
              height: 600,
            },
          ],
          0,
          { liveThreadId: "thread" },
        ),
      );
      fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
      const before = screen.getByRole("img").style.transform;
      if (decodedBeforeRetirement) {
        await act(async () => oldDecode.resolve());
      }
      expect(screen.getByRole("img")).toHaveAttribute(
        "src",
        decodedBeforeRetirement ? "blob:old-original" : "blob:thumbnail",
      );
      act(() => {
        snapshot = "";
        updateImageLightboxFromThread("thread", [{ src: snapshot, resource, alt: "shot.png" }]);
      });
      expect(screen.queryByRole("img")).toBeNull();
      expect(screen.getByRole("status")).toHaveTextContent("Loading…");
      expect(screen.queryByRole("button", { name: "Copy image" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Save image" })).toBeNull();
      expect(screen.getByText("150%")).toBeInTheDocument();
      expect(resource.request).toHaveBeenCalled();
      if (!decodedBeforeRetirement) {
        await act(async () => oldDecode.resolve());
      }
      expect(screen.queryByRole("img")).toBeNull();
      expect(screen.getByRole("status")).toHaveTextContent("Loading…");
      act(() => {
        snapshot = "blob:new-original";
        updateImageLightboxFromThread("thread", [{ src: snapshot, resource, alt: "shot.png" }]);
      });
      expect(screen.getByRole("img")).toHaveAttribute("src", "blob:new-original");
      expect(screen.getByRole("img").style.transform).toBe(before);
      expect(screen.getByText("150%")).toBeInTheDocument();
      expect(decode).toHaveBeenCalledOnce();
    },
  );

  it("retires the old thumbnail on resource notifications before any gallery refresh", async () => {
    const decoded = deferredDecode();
    let snapshot = "blob:old-original";
    const listeners = new Set<() => void>();
    const resource = {
      key: "stable-coordinate",
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      getSnapshot: () => snapshot,
      request: vi.fn<() => void>(),
    };
    render(
      <ImageLightboxView
        images={[
          {
            src: "blob:old-original",
            previewSrc: "blob:thumbnail",
            resource,
            alt: "shot.png",
          },
        ]}
        initialIndex={0}
        onClose={() => {}}
      />,
    );
    expect(listeners.size).toBe(1);
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    const before = screen.getByRole("img", { hidden: true }).style.transform;
    await act(async () => decoded.resolve());
    expect(screen.getByRole("img", { hidden: true })).toHaveAttribute("src", "blob:old-original");
    act(() => {
      snapshot = "";
      for (const listener of listeners) listener();
    });
    expect(screen.queryByRole("img")).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("Loading…");
    expect(resource.request).toHaveBeenCalled();
    act(() => {
      snapshot = "blob:new-original";
      for (const listener of listeners) listener();
    });
    expect(screen.getByRole("img", { hidden: true })).toHaveAttribute("src", "blob:new-original");
    expect(screen.getByRole("img", { hidden: true }).style.transform).toBe(before);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("re-requests a still-empty resource when it notifies, such as a lapsed retry window", () => {
    const listeners = new Set<() => void>();
    const resource = {
      key: "failed-coordinate",
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      getSnapshot: () => "",
      request: vi.fn<() => void>(),
    };
    render(
      <ImageLightboxView
        images={[{ src: "", resource, alt: "shot.png" }]}
        initialIndex={0}
        onClose={() => {}}
      />,
    );
    const requestsBefore = resource.request.mock.calls.length;
    expect(requestsBefore).toBeGreaterThan(0);
    act(() => {
      for (const listener of listeners) listener();
    });
    expect(resource.request.mock.calls.length).toBeGreaterThan(requestsBefore);
    expect(screen.getByRole("status")).toHaveTextContent("Loading…");
  });

  it("keeps previews isolated for distinct resource keys sharing a blob URL", () => {
    deferredDecode();
    const resourceA = {
      key: "coordinate-a",
      subscribe: vi.fn<(listener: () => void) => () => void>(() => () => {}),
      getSnapshot: () => "blob:shared-original",
      request: vi.fn<() => void>(),
    };
    const resourceB = { ...resourceA, key: "coordinate-b" };
    render(<ImageLightboxHost />);
    act(() =>
      openImageLightbox(
        [
          {
            src: "blob:shared-original",
            resource: resourceA,
            previewSrc: "blob:thumbnail-a",
            alt: "A",
          },
          {
            src: "blob:shared-original",
            resource: resourceB,
            previewSrc: "blob:thumbnail-b",
            alt: "B",
          },
        ],
        1,
        { liveThreadId: "thread" },
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    // Thread galleries arrive newest first; the lightbox shows them reversed, so B moves first.
    act(() =>
      updateImageLightboxFromThread("thread", [
        { src: "blob:shared-original", resource: resourceA, alt: "A" },
        { src: "blob:shared-original", resource: resourceB, alt: "B" },
      ]),
    );
    expect(screen.getByRole("img", { hidden: true })).toHaveAttribute("src", "blob:thumbnail-b");
    expect(screen.getByRole("img", { hidden: true })).toHaveAttribute("alt", "B");
    expect(screen.getByText("1 / 2")).toBeInTheDocument();
    expect(screen.getByText("150%")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Next image" }));
    expect(screen.getByRole("img", { hidden: true })).toHaveAttribute("src", "blob:thumbnail-a");
    expect(screen.getByRole("img", { hidden: true })).toHaveAttribute("alt", "A");
    expect(screen.getByText("100%")).toBeInTheDocument();
  });

  it("ignores a previous image's decode after navigation", async () => {
    const decoded = deferredDecode();
    render(
      <ImageLightboxView
        images={[
          { src: "blob:original", previewSrc: "blob:thumbnail", alt: "shot.png" },
          { src: "blob:other", alt: "other.png" },
        ]}
        initialIndex={0}
        onClose={() => {}}
      />,
    );
    fireEvent.keyDown(window, { key: "ArrowRight" });
    await act(async () => decoded.resolve());
    expect(screen.getByRole("img")).toHaveAttribute("src", "blob:other");
  });

  it("keeps an original save pending while the thumbnail upgrades", async () => {
    deferredDecode();
    const bytes = Promise.withResolvers<Uint8Array<ArrayBuffer>>();
    const readBytes = vi.fn<() => Promise<Uint8Array<ArrayBuffer>>>(() => bytes.promise);
    const view = render(
      <ImageLightboxView
        images={[{ src: "blob:thumbnail", previewSrc: "blob:thumbnail", readBytes }]}
        initialIndex={0}
        onClose={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Save image" }));
    expect(screen.getByRole("button", { name: "Save image" })).toBeDisabled();
    view.rerender(
      <ImageLightboxView
        images={[{ src: "blob:original", previewSrc: "blob:thumbnail" }]}
        initialIndex={0}
        onClose={() => {}}
      />,
    );
    expect(screen.getByRole("button", { name: "Save image" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Copy image" })).toBeDisabled();
    await act(async () => bytes.resolve(png));
    expect(screen.getByRole("button", { name: "Save image" })).not.toBeDisabled();
    expect(readBytes).toHaveBeenCalledOnce();
  });

  it("continues an active pan when the upgraded image relocates within the gallery", () => {
    deferredDecode();
    vi.stubGlobal("PointerEvent", MouseEvent);
    render(<ImageLightboxHost />);
    act(() => openImageLightbox([{ src: "blob:thumbnail", alt: "shot.png" }], 0));
    const image = screen.getByRole("img");
    Object.defineProperties(image, {
      setPointerCapture: { value: vi.fn<(id: number) => void>() },
      hasPointerCapture: { value: vi.fn<(id: number) => boolean>(() => true) },
      releasePointerCapture: { value: vi.fn<(id: number) => void>() },
    });
    Object.defineProperty(image, "clientWidth", { value: 400 });
    Object.defineProperty(image, "clientHeight", { value: 300 });
    Object.defineProperty(image.parentElement, "clientWidth", { value: 400 });
    Object.defineProperty(image.parentElement, "clientHeight", { value: 300 });
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    fireEvent.pointerDown(image, { button: 0, clientX: 0, clientY: 0 });
    act(() =>
      updateImageLightboxFromPreview("blob:thumbnail", [
        { src: "blob:other", alt: "other.png" },
        { src: "blob:original", previewSrc: "blob:thumbnail", alt: "shot.png" },
      ]),
    );
    fireEvent.pointerMove(image, { clientX: 50, clientY: 25 });
    expect(image).toHaveStyle({ transform: "translate3d(50px, 25px, 0) scale(1.5)" });
  });
});

describe("video lightbox items", () => {
  it("renders a video player without image zoom controls and supports prev/next navigation with images", () => {
    const onClose = vi.fn<() => void>();
    render(
      <ImageLightboxView
        images={[
          { src: "data:image/png;base64,AAA", alt: "shot.png" },
          {
            kind: "video",
            src: "https://example.com/demo.mp4",
            alt: "demo.mp4",
            fileName: "demo.mp4",
          },
        ]}
        initialIndex={0}
        onClose={onClose}
      />,
    );

    expect(screen.getByRole("button", { name: "Zoom in" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Next image" }));

    const dialog = screen.getByRole("dialog", { name: "demo.mp4" });
    const player = dialog.querySelector("video");
    expect(player).not.toBeNull();
    expect(player).toHaveAttribute("src", "https://example.com/demo.mp4");
    expect(screen.queryByRole("button", { name: "Zoom in" })).not.toBeInTheDocument();
    expect(screen.getByText("2 / 2")).toBeInTheDocument();

    fireEvent.keyDown(player!, { key: "ArrowLeft" });
    fireEvent.keyDown(player!, { key: "ArrowRight" });
    expect(dialog.querySelector("video")).toBe(player);
    expect(screen.getByText("2 / 2")).toBeInTheDocument();

    fireEvent.keyDown(dialog, { key: "ArrowLeft" });
    expect(screen.getByRole("img", { name: "shot.png" })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "ArrowRight" });

    fireEvent(dialog.querySelector("video")!, new Event("error"));
    expect(screen.getByRole("status")).toHaveTextContent("This media preview is unavailable.");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(dialog.querySelector("video")).not.toBeNull();
  });
});

describe("lightbox thumbnail strip", () => {
  it("omits the bottom thumbnail strip when viewing a single image", () => {
    render(
      <ImageLightboxView
        images={[{ src: "data:image/png;base64,AAA", alt: "solo.png" }]}
        initialIndex={0}
        onClose={() => {}}
      />,
    );
    expect(document.querySelector("[data-poracode-lightbox-strip='true']")).toBeNull();
    expect(document.querySelector(".poracode-image-lightbox__stage--with-strip")).toBeNull();
  });

  it("renders mini previews for multi-image galleries and jumps directly on click without dismissing", () => {
    const onClose = vi.fn<() => void>();
    render(
      <ImageLightboxView
        images={[
          { src: "data:image/png;base64,AAA", alt: "first.png" },
          { src: "data:image/png;base64,BBB", alt: "second.png" },
          { src: "data:image/png;base64,CCC", alt: "third.png" },
        ]}
        initialIndex={0}
        onClose={onClose}
      />,
    );

    expect(document.querySelector(".poracode-image-lightbox__stage--with-strip")).not.toBeNull();
    const strip = document.querySelector("[data-poracode-lightbox-strip='true']");
    expect(strip).not.toBeNull();

    const thumb1 = screen.getByRole("button", { name: "Open image 1 of 3" });
    const thumb2 = screen.getByRole("button", { name: "Open image 2 of 3" });
    const thumb3 = screen.getByRole("button", { name: "Open image 3 of 3" });
    expect(thumb1).toHaveAttribute("aria-current", "true");
    expect(thumb2).not.toHaveAttribute("aria-current");
    expect(thumb3).not.toHaveAttribute("aria-current");
    expect(thumb3.querySelector("img")).toHaveAttribute("src", "data:image/png;base64,CCC");
    expect(thumb3.querySelector("img")).not.toHaveAttribute("loading", "lazy");

    fireEvent.click(thumb3);
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("img", { name: "third.png" })).toHaveAttribute(
      "src",
      "data:image/png;base64,CCC",
    );
    expect(screen.getByText("3 / 3")).toBeInTheDocument();
    expect(thumb3).toHaveAttribute("aria-current", "true");
    expect(thumb1).not.toHaveAttribute("aria-current");
  });

  it("renders video entries in the thumbnail strip and switches to the video player when selected", () => {
    const onClose = vi.fn<() => void>();
    render(
      <ImageLightboxView
        images={[
          { src: "data:image/png;base64,AAA", alt: "shot.png" },
          {
            kind: "video",
            src: "https://example.com/demo.mp4",
            alt: "demo.mp4",
            fileName: "demo.mp4",
          },
        ]}
        initialIndex={0}
        onClose={onClose}
      />,
    );

    const videoThumb = screen.getByRole("button", { name: "Video preview" });
    expect(videoThumb).toBeInTheDocument();
    fireEvent.click(videoThumb);

    expect(onClose).not.toHaveBeenCalled();
    expect(videoThumb).toHaveAttribute("aria-current", "true");
    expect(screen.getByText("2 / 2")).toBeInTheDocument();
    const dialog = screen.getByRole("dialog", { name: "demo.mp4" });
    expect(dialog.querySelector("video")).toHaveAttribute("src", "https://example.com/demo.mp4");
  });

  it("keeps the host stand-in in the strip and the full image on the stage", () => {
    render(
      <ImageLightboxView
        images={[
          {
            src: "blob:full",
            stripPreviewSrc: "data:image/png;base64,TINY",
            alt: "shot.png",
          },
          { src: "blob:other", alt: "other.png" },
        ]}
        initialIndex={0}
        onClose={() => {}}
      />,
    );

    expect(screen.getByRole("img", { name: "shot.png" })).toHaveAttribute("src", "blob:full");
    expect(
      screen.getByRole("button", { name: "Open image 1 of 2" }).querySelector("img"),
    ).toHaveAttribute("src", "data:image/png;base64,TINY");
  });

  it("paints host-resized local files in the strip", () => {
    render(
      <ImageLightboxView
        images={[
          { src: "poracode-local://local/tmp/one.png", alt: "one.png" },
          { src: "poracode-local://local/tmp/two.png", alt: "two.png" },
        ]}
        initialIndex={0}
        onClose={() => {}}
      />,
    );

    const first = screen.getByRole("button", { name: "Open image 1 of 2" }).querySelector("img");
    const second = screen.getByRole("button", { name: "Open image 2 of 2" }).querySelector("img");
    expect(first).toHaveAttribute(
      "src",
      expect.stringMatching(/^poracode-local:\/\/local\/tmp\/one\.png\?thumb=\d+$/),
    );
    expect(second).toHaveAttribute(
      "src",
      expect.stringMatching(/^poracode-local:\/\/local\/tmp\/two\.png\?thumb=\d+$/),
    );
    expect(first).not.toHaveAttribute("loading", "lazy");
  });

  it("shows host stand-ins in the strip without fetching the other originals", () => {
    const requested: string[] = [];
    const cache = new RemoteEnvironmentImageCache({
      fetchBytes: (requestPath) => {
        requested.push(requestPath);
        return new Promise(() => undefined);
      },
      createObjectUrl: () => "blob:card",
      revokeObjectUrl: () => undefined,
    });
    const readiness = createCacheImageReadiness(cache);
    const ref = (itemId: string): RemoteImageRefValue => ({
      threadId: "thread-1",
      itemId,
      path: ["images", 0],
      mime: "image/png",
      bytes: 300_000,
    });
    render(
      <ImageLightboxView
        images={[
          {
            src: "",
            stripPreviewSrc: "data:image/png;base64,ONE",
            resource: galleryImageResource(readiness, ref("item-1")),
            alt: "one.png",
          },
          {
            src: "",
            stripPreviewSrc: "data:image/png;base64,TWO",
            resource: galleryImageResource(readiness, ref("item-2")),
            alt: "two.png",
          },
        ]}
        initialIndex={0}
        onClose={() => {}}
      />,
    );

    expect(
      screen.getByRole("button", { name: "Open image 2 of 2" }).querySelector("img"),
    ).toHaveAttribute("src", "data:image/png;base64,TWO");
    expect(screen.getByRole("status")).toHaveTextContent("Loading…");
    expect(screen.queryByRole("img", { name: "one.png" })).toBeNull();
    // The neighbor's card may be prefetched; its original never is.
    expect(requested.some((path) => path.includes("item-2") && !path.includes("variant="))).toBe(
      false,
    );
    cache.dispose();
  });

  /** A remote gallery of host files, none of them loaded by the transcript. */
  function remotePathGallery(
    count: number,
    fetchBytes: RemoteEnvironmentImageCacheOptions["fetchBytes"],
  ) {
    // jsdom has no `decode`; the open image never finishes decoding its original.
    vi.stubGlobal(
      "Image",
      class {
        src = "";
        decode = () => new Promise<void>(() => undefined);
      },
    );
    let created = 0;
    const cache = new RemoteEnvironmentImageCache({
      fetchBytes,
      createObjectUrl: () => `blob:card-${created++}`,
      revokeObjectUrl: () => undefined,
      retryWindowMs: 20,
    });
    const readiness = createCacheImageReadiness(cache);
    const images = Array.from({ length: count }, (_, index) => ({
      src: "",
      resource: galleryImageResource(readiness, `/remote/shot-${index}.png`),
      alt: `shot-${index}.png`,
    }));
    return { cache, images };
  }

  const stripImage = (position: number, count: number) =>
    screen.getByRole("button", { name: `Open image ${position} of ${count}` }).querySelector("img");

  it("loads the cards of remote images that nothing else has requested", async () => {
    const requested: string[] = [];
    const { cache, images } = remotePathGallery(20, async (requestPath) => {
      requested.push(requestPath);
      return { bytes: new Uint8Array([requested.length]), contentType: "image/png" };
    });
    render(<ImageLightboxView images={images} initialIndex={19} onClose={() => {}} />);

    // Tiles well outside the open image's neighbors fill in too.
    await waitFor(() => {
      for (let position = 14; position <= 20; position++)
        expect(stripImage(position, 20)).not.toBeNull();
    });
    // Tiles far out of view stay idle, and only the open image loads its original.
    expect(stripImage(1, 20)).toBeNull();
    expect(requested.some((path) => path.includes("shot-0.png"))).toBe(false);
    const originals = requested.filter((path) => !path.includes("variant=card"));
    expect(originals).toHaveLength(1);
    expect(originals[0]).toContain("shot-19.png");
    cache.dispose();
  });

  it("retries a strip card after its fetch fails", async () => {
    let failures = 0;
    const { cache, images } = remotePathGallery(6, async (requestPath) => {
      if (requestPath.includes("shot-0.png") && failures++ === 0) throw new Error("offline");
      return { bytes: new Uint8Array([1]), contentType: "image/png" };
    });
    render(<ImageLightboxView images={images} initialIndex={5} onClose={() => {}} />);

    await waitFor(() => expect(stripImage(1, 6)).not.toBeNull());
    expect(failures).toBe(2);
    cache.dispose();
  });

  it("swipes horizontally between images on touch without dismissing and ignores swipe while zoomed", () => {
    const onClose = vi.fn<() => void>();
    const { rerender } = render(
      <ImageLightboxView
        images={[
          { src: "data:image/png;base64,ONE", alt: "one.png" },
          { src: "data:image/png;base64,TWO", alt: "two.png" },
        ]}
        initialIndex={0}
        onClose={onClose}
      />,
    );
    const stage = document.body.querySelector<HTMLElement>(".poracode-image-lightbox__stage")!;
    const track = document.body.querySelector<HTMLElement>(".poracode-image-lightbox__track")!;
    stage.setPointerCapture = () => undefined;
    stage.releasePointerCapture = () => undefined;
    stage.hasPointerCapture = () => true;
    Object.defineProperty(stage, "clientWidth", { value: 400, configurable: true });

    expect(screen.getByText("1 / 2")).toBeInTheDocument();

    // A quarter of the stage width commits; the index moves once the track has settled.
    fireEvent.pointerDown(stage, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 240,
      clientY: 200,
    });
    fireEvent.pointerMove(stage, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 140,
      clientY: 205,
    });
    fireEvent.pointerUp(stage, { pointerId: 1, pointerType: "touch", clientX: 140, clientY: 205 });
    fireEvent.click(stage);
    expect(screen.getByText("1 / 2")).toBeInTheDocument();
    fireEvent.transitionEnd(track, { propertyName: "transform" });
    expect(screen.getByText("2 / 2")).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();

    // A mid-swipe image replacement ends the in-progress drag and returns the track to rest.
    fireEvent.pointerDown(stage, {
      pointerId: 2,
      pointerType: "touch",
      clientX: 240,
      clientY: 200,
    });
    fireEvent.pointerMove(stage, {
      pointerId: 2,
      pointerType: "touch",
      clientX: 180,
      clientY: 200,
    });
    // Nothing follows the second image, so the track rubber-bands behind the finger.
    const dragged = Number(/translate3d\((-?[\d.]+)px/.exec(track.style.transform)?.[1]);
    expect(dragged).toBeLessThan(0);
    expect(dragged).toBeGreaterThan(-60);
    rerender(
      <ImageLightboxView
        images={[
          { src: "data:image/png;base64,ONE", alt: "one.png" },
          { src: "data:image/png;base64,THREE", alt: "three.png" },
        ]}
        initialIndex={0}
        onClose={onClose}
      />,
    );
    expect(track.style.transform).toBe("");
    expect(screen.getByRole("img", { name: "three.png" }).style.transform).toBe(
      "translate3d(0px, 0px, 0px) scale(1)",
    );

    // The image is as wide as the stage, so at 1.5x it has 100px to pan each way and
    // rests mid-image: a zoomed drag pans there instead of paging.
    Object.defineProperty(screen.getByRole("img", { name: "three.png" }), "clientWidth", {
      value: 400,
      configurable: true,
    });
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    fireEvent.pointerDown(stage, {
      pointerId: 3,
      pointerType: "touch",
      clientX: 140,
      clientY: 200,
    });
    fireEvent.pointerMove(stage, {
      pointerId: 3,
      pointerType: "touch",
      clientX: 260,
      clientY: 200,
    });
    fireEvent.pointerUp(stage, { pointerId: 3, pointerType: "touch", clientX: 260, clientY: 200 });
    expect(track.style.transform).toBe("");
    expect(screen.getByText("2 / 2")).toBeInTheDocument();

    // A fresh tap on the stage still dismisses the lightbox.
    fireEvent.pointerDown(stage, {
      pointerId: 4,
      pointerType: "touch",
      clientX: 20,
      clientY: 20,
    });
    fireEvent.pointerUp(stage, { pointerId: 4, pointerType: "touch", clientX: 20, clientY: 20 });
    fireEvent.click(stage);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
