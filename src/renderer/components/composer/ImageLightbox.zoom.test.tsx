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
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const INTERACTING = "poracode-image-lightbox__image--interacting";

class TestPointerEvent extends MouseEvent {
  readonly pointerId: number;
  readonly pointerType: string;

  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init);
    this.pointerId = init.pointerId ?? 0;
    this.pointerType = init.pointerType ?? "";
  }
}

const stageRect = {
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

interface ImageMetrics {
  naturalWidth: number;
  naturalHeight: number;
  clientWidth: number;
  clientHeight: number;
}

function setImageMetrics(image: HTMLImageElement, metrics: ImageMetrics) {
  Object.defineProperties(image, {
    naturalWidth: { value: metrics.naturalWidth, configurable: true },
    naturalHeight: { value: metrics.naturalHeight, configurable: true },
    clientWidth: { value: metrics.clientWidth, configurable: true },
    clientHeight: { value: metrics.clientHeight, configurable: true },
  });
}

function renderStage(
  images: readonly LightboxImage[] = [{ src: "data:image/png;base64,AAA", alt: "Zoom image" }],
  metrics?: ImageMetrics,
) {
  vi.stubGlobal("PointerEvent", TestPointerEvent);
  const view = render(<ImageLightboxView images={images} initialIndex={0} onClose={() => {}} />);
  const stage = document.querySelector(".poracode-image-lightbox__stage") as HTMLDivElement;
  const image = document.querySelector(".poracode-image-lightbox__image") as HTMLImageElement;
  Object.defineProperties(stage, {
    clientWidth: { value: 400, configurable: true },
    clientHeight: { value: 300, configurable: true },
    getBoundingClientRect: { value: () => stageRect, configurable: true },
  });
  const captured = new Set<number>();
  for (const target of [stage, image]) {
    Object.defineProperties(target, {
      setPointerCapture: { value: (id: number) => captured.add(id), configurable: true },
      hasPointerCapture: { value: (id: number) => captured.has(id), configurable: true },
      releasePointerCapture: { value: (id: number) => captured.delete(id), configurable: true },
    });
  }
  setImageMetrics(
    image,
    metrics ?? { naturalWidth: 400, naturalHeight: 300, clientWidth: 400, clientHeight: 300 },
  );
  return { stage, image, view };
}

/** A 6000x3000 original fitted into a 1000x500 box: the ceiling becomes 12x. */
const LARGE: ImageMetrics = {
  naturalWidth: 6000,
  naturalHeight: 3000,
  clientWidth: 1000,
  clientHeight: 500,
};

/** The stage image of the slide the lightbox currently shows. */
function currentImage(): HTMLImageElement {
  return document.querySelector<HTMLImageElement>("[data-slide='current'] img")!;
}

function zoomReadout(): string {
  return document.querySelector(".poracode-image-lightbox__zoom-value")?.textContent ?? "";
}

function clickZoomIn() {
  fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
}

function nativeGesture(stage: HTMLElement, type: string, scale: number) {
  act(() => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperties(event, { scale: { value: scale } });
    stage.dispatchEvent(event);
  });
}

function mousePointerDown(image: HTMLElement) {
  fireEvent.pointerDown(image, {
    pointerId: 1,
    pointerType: "mouse",
    button: 0,
    clientX: 100,
    clientY: 100,
  });
}

function ctrlWheel(stage: HTMLElement, deltaY: number) {
  act(() => {
    stage.dispatchEvent(
      new WheelEvent("wheel", {
        bubbles: true,
        cancelable: true,
        deltaY,
        ctrlKey: true,
        clientX: 200,
        clientY: 150,
      }),
    );
  });
}

describe("adaptive zoom ceiling", () => {
  it("walks the toolbar ladder to a ceiling measured from the loaded original", () => {
    const { image } = renderStage(undefined, LARGE);
    fireEvent.load(image);

    const readouts = [zoomReadout()];
    for (let guard = 0; guard < 20; guard++) {
      if (screen.getByRole("button", { name: "Zoom in" }).hasAttribute("disabled")) break;
      clickZoomIn();
      readouts.push(zoomReadout());
    }

    expect(readouts).toEqual(["17%", "25%", "33%", "50%", "67%", "100%", "133%", "200%"]);
    expect(screen.getByRole("button", { name: "Zoom in" })).toBeDisabled();
    expect(image).toHaveStyle({ transform: "translate3d(0px, 0px, 0) scale(12)" });
  });

  it("stops at the original pixel size even when the fitted width is fractional", () => {
    const { image } = renderStage(undefined, {
      naturalWidth: 700,
      naturalHeight: 800,
      clientWidth: 263,
      clientHeight: 300,
    });
    fireEvent.load(image);
    expect(zoomReadout()).toBe("38%");
    clickZoomIn();
    clickZoomIn();
    clickZoomIn();
    expect(zoomReadout()).toBe("100%");
    const scale = Number(image.style.transform.match(/scale\(([^)]+)\)/)?.[1]);
    expect(scale * 300).toBeCloseTo(800, 2);
  });

  it("steps back down the same ladder from the ceiling", () => {
    const { image } = renderStage(undefined, LARGE);
    fireEvent.load(image);
    for (let index = 0; index < 7; index++) clickZoomIn();
    expect(zoomReadout()).toBe("200%");

    const readouts: string[] = [];
    for (let index = 0; index < 7; index++) {
      fireEvent.click(screen.getByRole("button", { name: "Zoom out" }));
      readouts.push(zoomReadout());
    }
    expect(readouts).toEqual(["133%", "100%", "67%", "50%", "33%", "25%", "17%"]);
    expect(screen.getByRole("button", { name: "Zoom out" })).toBeDisabled();
  });

  it("lets ctrl+wheel zoom past native size and clamps at the measured ceiling", () => {
    const { stage, image } = renderStage(undefined, LARGE);
    fireEvent.load(image);

    ctrlWheel(stage, -1000);
    expect(Number.parseInt(zoomReadout(), 10)).toBeGreaterThan(100);

    ctrlWheel(stage, -100_000);
    expect(zoomReadout()).toBe("200%");
    expect(screen.getByRole("button", { name: "Zoom in" })).toBeDisabled();

    ctrlWheel(stage, 100_000);
    expect(zoomReadout()).toBe("17%");
  });

  it("clamps native WebKit gesture zoom at the measured ceiling", () => {
    const { stage, image } = renderStage(undefined, LARGE);
    fireEvent.load(image);
    const gesture = (type: string, scale: number) =>
      act(() => {
        const event = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperties(event, {
          scale: { value: scale },
          clientX: { value: 200 },
          clientY: { value: 150 },
        });
        stage.dispatchEvent(event);
      });
    gesture("gesturestart", 1);
    gesture("gesturechange", 100);
    gesture("gestureend", 100);
    expect(zoomReadout()).toBe("200%");
  });

  it("keeps 400% for an image with no more detail than its fitted size", () => {
    const { stage, image } = renderStage();
    fireEvent.load(image);

    const readouts = [zoomReadout()];
    while (!screen.getByRole("button", { name: "Zoom in" }).hasAttribute("disabled")) {
      clickZoomIn();
      readouts.push(zoomReadout());
    }
    expect(readouts).toEqual(["100%", "150%", "200%", "300%", "400%"]);

    ctrlWheel(stage, -100_000);
    expect(zoomReadout()).toBe("400%");
  });

  it("keeps 400% until the original has loaded", () => {
    const { stage } = renderStage(undefined, LARGE);
    ctrlWheel(stage, -100_000);
    expect(zoomReadout()).toBe("400%");
    expect(screen.getByRole("button", { name: "Zoom in" })).toBeDisabled();
  });

  it("measures an image that finished decoding before the stage mounted", () => {
    const complete = vi.spyOn(HTMLImageElement.prototype, "complete", "get").mockReturnValue(true);
    vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockReturnValue(6000);
    vi.spyOn(HTMLImageElement.prototype, "naturalHeight", "get").mockReturnValue(3000);
    vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(1000);
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(500);
    render(
      <ImageLightboxView
        images={[{ src: "blob:cached", alt: "cached.png" }]}
        initialIndex={0}
        onClose={() => {}}
      />,
    );
    expect(complete).toHaveBeenCalled();
    for (let index = 0; index < 7; index++) clickZoomIn();
    expect(zoomReadout()).toBe("200%");
  });

  it("pulls the zoom back under a lower ceiling when the layout changes", () => {
    const { image } = renderStage(undefined, LARGE);
    fireEvent.load(image);
    for (let index = 0; index < 7; index++) clickZoomIn();
    expect(zoomReadout()).toBe("200%");

    // A larger fitted box shrinks the detail ratio: 6000 / 3000 -> 2x -> 4x ceiling.
    setImageMetrics(image, { ...LARGE, clientWidth: 3000, clientHeight: 1500 });
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(zoomReadout()).toBe("200%");
    expect(screen.getByRole("button", { name: "Zoom in" })).toBeDisabled();
  });

  it("re-measures the ceiling for each image and keeps it across a zoom reset", () => {
    const images = [
      { src: "data:image/png;base64,AAA", alt: "large" },
      { src: "data:image/png;base64,BBB", alt: "small" },
    ];
    const { image } = renderStage(images, LARGE);
    fireEvent.load(image);
    for (let index = 0; index < 7; index++) clickZoomIn();
    expect(zoomReadout()).toBe("200%");

    // Navigation resets the zoom but keeps the measured ceiling until the next load.
    fireEvent.click(screen.getByRole("button", { name: "Next image" }));
    expect(zoomReadout()).toBe("100%");
    for (let index = 0; index < 7; index++) clickZoomIn();
    expect(zoomReadout()).toBe("1200%");

    // The next original carries less detail: its load lowers the ceiling and the zoom with it.
    // The neighbor's own image became the current one, so that is the element that loads.
    const next = currentImage();
    expect(next).not.toBe(image);
    setImageMetrics(next, {
      naturalWidth: 400,
      naturalHeight: 300,
      clientWidth: 400,
      clientHeight: 300,
    });
    fireEvent.load(next);
    expect(zoomReadout()).toBe("400%");
    expect(screen.getByRole("button", { name: "Zoom in" })).toBeDisabled();
  });

  it("toggles double-click between fit and 2x regardless of the ceiling", () => {
    const { image } = renderStage(undefined, LARGE);
    fireEvent.load(image);
    fireEvent.doubleClick(image, { clientX: 200, clientY: 150 });
    expect(zoomReadout()).toBe("33%");
    fireEvent.doubleClick(image, { clientX: 200, clientY: 150 });
    expect(zoomReadout()).toBe("17%");
  });
});

describe("interacting layer promotion", () => {
  it("is off at rest", () => {
    const { image } = renderStage();
    expect(image).not.toHaveClass(INTERACTING);
  });

  it("turns on for ctrl+wheel zoom and off 150 ms after the last event", () => {
    vi.useFakeTimers();
    const { stage, image } = renderStage();

    ctrlWheel(stage, -100);
    expect(image).toHaveClass(INTERACTING);

    act(() => {
      vi.advanceTimersByTime(149);
    });
    expect(image).toHaveClass(INTERACTING);

    // Another wheel event re-arms the single timer.
    ctrlWheel(stage, -100);
    act(() => {
      vi.advanceTimersByTime(149);
    });
    expect(image).toHaveClass(INTERACTING);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(image).not.toHaveClass(INTERACTING);
  });

  it("ignores plain wheel events", () => {
    const { stage, image } = renderStage();
    act(() => {
      stage.dispatchEvent(
        new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -100 }),
      );
    });
    expect(image).not.toHaveClass(INTERACTING);
  });

  it("clears the settle timer on unmount", () => {
    vi.useFakeTimers();
    const { stage, view } = renderStage();
    // jsdom schedules its own timers when the dialog moves focus to the close button.
    const baseline = vi.getTimerCount();
    ctrlWheel(stage, -100);
    expect(vi.getTimerCount()).toBe(baseline + 1);
    view.unmount();
    expect(vi.getTimerCount()).toBe(baseline);
  });

  it("is on during a pointer pan and off after pointerup", () => {
    const { image } = renderStage();
    clickZoomIn();
    expect(image).not.toHaveClass(INTERACTING);

    fireEvent.pointerDown(image, {
      pointerId: 1,
      pointerType: "mouse",
      button: 0,
      clientX: 100,
      clientY: 100,
    });
    expect(image).toHaveClass(INTERACTING);

    fireEvent.pointerMove(image, {
      pointerId: 1,
      pointerType: "mouse",
      clientX: 120,
      clientY: 110,
    });
    expect(image).toHaveClass(INTERACTING);

    fireEvent.pointerUp(image, { pointerId: 1, pointerType: "mouse", button: 0 });
    expect(image).not.toHaveClass(INTERACTING);
  });

  it("does not turn on for a primary press on an unzoomed image", () => {
    const { image } = renderStage();
    fireEvent.pointerDown(image, {
      pointerId: 1,
      pointerType: "mouse",
      button: 0,
      clientX: 100,
      clientY: 100,
    });
    expect(image).not.toHaveClass(INTERACTING);
  });

  it("stays on until the last pinch pointer lifts, and clears on cancel", () => {
    const { image } = renderStage();
    for (const [pointerId, clientX] of [
      [1, 150],
      [2, 250],
    ] as const) {
      fireEvent.pointerDown(image, {
        pointerId,
        pointerType: "touch",
        button: 0,
        clientX,
        clientY: 150,
      });
    }
    expect(image).toHaveClass(INTERACTING);

    fireEvent.pointerUp(image, { pointerId: 1, pointerType: "touch" });
    expect(image).toHaveClass(INTERACTING);
    fireEvent.pointerCancel(image, { pointerId: 2, pointerType: "touch" });
    expect(image).not.toHaveClass(INTERACTING);
  });

  it("is on during a touch swipe at fit zoom", () => {
    const { image } = renderStage([
      { src: "data:image/png;base64,AAA", alt: "one" },
      { src: "data:image/png;base64,BBB", alt: "two" },
    ]);
    fireEvent.pointerDown(image, {
      pointerId: 1,
      pointerType: "touch",
      button: 0,
      clientX: 200,
      clientY: 150,
    });
    expect(image).toHaveClass(INTERACTING);
    fireEvent.pointerMove(image, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 150,
      clientY: 150,
    });
    expect(image).toHaveClass(INTERACTING);
    fireEvent.pointerUp(image, { pointerId: 1, pointerType: "touch", clientX: 150, clientY: 150 });
    expect(document.querySelector(`.${INTERACTING}`)).toBeNull();
  });

  it("follows native WebKit gesture start and end", () => {
    const { stage, image } = renderStage();
    nativeGesture(stage, "gesturestart", 1);
    expect(image).toHaveClass(INTERACTING);
    nativeGesture(stage, "gesturechange", 1.2);
    expect(image).toHaveClass(INTERACTING);
    nativeGesture(stage, "gestureend", 1.2);
    expect(image).not.toHaveClass(INTERACTING);
  });

  it("keeps the layer through a ctrl+wheel settle while a pointer pan is in flight", () => {
    vi.useFakeTimers();
    const { stage, image } = renderStage();
    clickZoomIn();
    mousePointerDown(image);
    expect(image).toHaveClass(INTERACTING);

    ctrlWheel(stage, -100);
    act(() => {
      vi.advanceTimersByTime(150);
    });
    // The wheel settled, but the pan still owns the layer.
    expect(image).toHaveClass(INTERACTING);

    fireEvent.pointerUp(image, { pointerId: 1, pointerType: "mouse", button: 0 });
    expect(image).not.toHaveClass(INTERACTING);
  });

  it("keeps the layer through a pointer release while a native gesture is in flight", () => {
    const { stage, image } = renderStage();
    clickZoomIn();
    nativeGesture(stage, "gesturestart", 1);
    mousePointerDown(image);
    fireEvent.pointerUp(image, { pointerId: 1, pointerType: "mouse", button: 0 });
    expect(image).toHaveClass(INTERACTING);

    nativeGesture(stage, "gestureend", 1);
    expect(image).not.toHaveClass(INTERACTING);
  });

  it("keeps the layer through a native gesture end while a wheel zoom settles", () => {
    vi.useFakeTimers();
    const { stage, image } = renderStage();
    ctrlWheel(stage, -100);
    nativeGesture(stage, "gesturestart", 1);
    nativeGesture(stage, "gestureend", 1);
    expect(image).toHaveClass(INTERACTING);

    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(image).not.toHaveClass(INTERACTING);
  });

  it("keeps zoom and an in-flight wheel zoom when a live update drops previewSrc for the same resource", () => {
    vi.useFakeTimers();
    // The original keeps decoding behind the thumbnail for the whole test.
    vi.stubGlobal(
      "Image",
      class {
        src = "";
        decode = () => new Promise<void>(() => {});
      },
    );
    const resource = {
      key: "stable-coordinate",
      subscribe: () => () => {},
      getSnapshot: () => "data:image/png;base64,AAA",
      request: vi.fn<() => void>(),
    };
    const { stage, image, view } = renderStage([
      { src: "", previewSrc: "data:image/png;base64,THUMB", resource, alt: "Zoom image" },
    ]);
    clickZoomIn();
    ctrlWheel(stage, -100);
    const zoomed = zoomReadout();
    expect(zoomed).not.toBe("100%");
    expect(image).toHaveClass(INTERACTING);

    view.rerender(
      <ImageLightboxView
        images={[{ src: "", resource, alt: "Zoom image" }]}
        initialIndex={0}
        onClose={() => {}}
      />,
    );
    expect(zoomReadout()).toBe(zoomed);
    expect(document.querySelector(`.${INTERACTING}`)).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(document.querySelector(`.${INTERACTING}`)).toBeNull();
  });

  it("clears a native gesture's layer when the image changes", () => {
    const { stage } = renderStage([
      { src: "data:image/png;base64,AAA", alt: "one" },
      { src: "data:image/png;base64,BBB", alt: "two" },
    ]);
    nativeGesture(stage, "gesturestart", 1);
    expect(document.querySelector(`.${INTERACTING}`)).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Next image" }));
    expect(document.querySelector(`.${INTERACTING}`)).toBeNull();
  });

  it("resets with the zoom when the image changes", () => {
    vi.useFakeTimers();
    const { stage } = renderStage([
      { src: "data:image/png;base64,AAA", alt: "one" },
      { src: "data:image/png;base64,BBB", alt: "two" },
    ]);
    ctrlWheel(stage, -100);
    expect(document.querySelector(`.${INTERACTING}`)).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Next image" }));
    expect(document.querySelector(`.${INTERACTING}`)).toBeNull();
    // The cancelled settle timer must not fire into the next image.
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(document.querySelector(`.${INTERACTING}`)).toBeNull();
  });
});
