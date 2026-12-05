import { Profiler, type ProfilerOnRenderCallback } from "react";
import { act, fireEvent } from "@testing-library/react";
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

const WIDTH = 400;
const STAGE_HEIGHT = 300;
/** The lightbox viewport height the drag distances are measured against. */
const HEIGHT = 800;
const CLOSE_EASING = "cubic-bezier(0.22, 0.61, 0.36, 1)";
const SNAP_BACK_EASING = "cubic-bezier(0.25, 1, 0.5, 1)";

/** A pointer event whose timestamp the test controls, so release velocity is deterministic. */
class TestPointerEvent extends MouseEvent {
  readonly pointerId: number;
  readonly pointerType: string;
  readonly #timeStamp: number | undefined;

  constructor(type: string, init: PointerEventInit & { timeStamp?: number } = {}) {
    super(type, init);
    this.pointerId = init.pointerId ?? 0;
    this.pointerType = init.pointerType ?? "";
    this.#timeStamp = init.timeStamp;
  }

  override get timeStamp(): number {
    return this.#timeStamp ?? super.timeStamp;
  }
}

const stageRect = {
  left: 0,
  top: 0,
  right: WIDTH,
  bottom: STAGE_HEIGHT,
  width: WIDTH,
  height: STAGE_HEIGHT,
  x: 0,
  y: 0,
  toJSON: () => ({}),
} as DOMRect;

const GALLERY: readonly LightboxImage[] = [
  { src: "data:image/png;base64,AAA", alt: "first.png" },
  { src: "data:image/png;base64,BBB", alt: "second.png" },
  { src: "data:image/png;base64,CCC", alt: "third.png" },
];

const SINGLE: readonly LightboxImage[] = [GALLERY[0]!];

/** The gallery with its open image (the second) moved to the end, as a live update can do. */
const REORDERED: readonly LightboxImage[] = [GALLERY[0]!, GALLERY[2]!, GALLERY[1]!];

const VIDEO_GALLERY: readonly LightboxImage[] = [
  { src: "https://example.test/clip.mp4", alt: "clip.mp4", kind: "video" },
  GALLERY[1]!,
];

function renderLightbox(
  images: readonly LightboxImage[] = GALLERY,
  initialIndex = 1,
  onRender?: ProfilerOnRenderCallback,
) {
  vi.stubGlobal("PointerEvent", TestPointerEvent);
  const onClose = vi.fn<() => void>();
  const lightbox = (
    <ImageLightboxView images={images} initialIndex={initialIndex} onClose={onClose} />
  );
  const view = render(
    onRender ? (
      <Profiler id="lightbox" onRender={onRender}>
        {lightbox}
      </Profiler>
    ) : (
      lightbox
    ),
  );
  const stage = document.querySelector<HTMLDivElement>(".poracode-image-lightbox__stage")!;
  Object.defineProperties(stage, {
    clientWidth: { value: WIDTH, configurable: true },
    clientHeight: { value: STAGE_HEIGHT, configurable: true },
    getBoundingClientRect: { value: () => stageRect, configurable: true },
    setPointerCapture: { value: () => undefined, configurable: true },
    hasPointerCapture: { value: () => true, configurable: true },
    releasePointerCapture: { value: () => undefined, configurable: true },
  });
  Object.defineProperty(dialog(), "clientHeight", { value: HEIGHT, configurable: true });
  return { stage, view, onClose };
}

function dialog(): HTMLElement {
  return document.querySelector<HTMLElement>(".poracode-image-lightbox")!;
}

function track(): HTMLElement {
  return document.querySelector<HTMLElement>(".poracode-image-lightbox__track")!;
}

function counter(): string {
  return document.querySelector(".poracode-image-lightbox__counter")?.textContent ?? "";
}

function zoomReadout(): string | null | undefined {
  return document.querySelector(".poracode-image-lightbox__zoom-value")?.textContent;
}

function variable(name: string): string {
  return dialog().style.getPropertyValue(name);
}

/** Vertical offset the lightbox shows, in px. */
function offsetY(): number {
  return Number.parseFloat(variable("--lightbox-dismiss-y") || "0");
}

function phase(): string | undefined {
  return dialog().dataset.dismiss;
}

/** Nothing of a dismissal is left on the dialog. */
function expectAtRest() {
  expect(phase()).toBeUndefined();
  for (const name of [
    "--lightbox-dismiss-y",
    "--lightbox-dismiss-scale",
    "--lightbox-dismiss-backdrop",
    "--lightbox-dismiss-chrome",
    "--lightbox-dismiss-duration",
    "--lightbox-dismiss-easing",
  ]) {
    expect(variable(name)).toBe("");
  }
}

/** The dialog's own backdrop fade finishing, which is the settle's clock. */
function endSettleTransition() {
  fireEvent.transitionEnd(dialog(), { propertyName: "background-color" });
}

/** The pager track's own transform transition finishing. */
function endTrackTransition() {
  fireEvent.transitionEnd(track(), { propertyName: "transform" });
}

type PointerKind = "pointerDown" | "pointerMove" | "pointerUp" | "pointerCancel";

function point(
  stage: HTMLElement,
  type: PointerKind,
  x: number,
  y: number,
  t: number,
  options: { pointerId?: number; pointerType?: string } = {},
) {
  fireEvent[type](stage, {
    pointerId: options.pointerId ?? 1,
    pointerType: options.pointerType ?? "touch",
    button: 0,
    clientX: x,
    clientY: y,
    timeStamp: t,
  });
}

const START_X = 200;
const START_Y = 300;

/** A vertical drag by `dy` px from the start point, lifting at `releaseAt` (last move at `moveAt`). */
function dragVertically(
  stage: HTMLElement,
  dy: number,
  times: { start: number; moveAt: number; releaseAt: number },
  options: { pointerId?: number; pointerType?: string } = {},
) {
  point(stage, "pointerDown", START_X, START_Y, times.start, options);
  point(stage, "pointerMove", START_X, START_Y + dy, times.moveAt, options);
  point(stage, "pointerUp", START_X, START_Y + dy, times.releaseAt, options);
}

describe("swipe down to close", () => {
  it("follows the finger, shrinks the image and fades the backdrop and chrome", () => {
    const { stage, onClose } = renderLightbox();
    expectAtRest();

    // 30% of the height: 240px of the 400px that is full progress.
    point(stage, "pointerDown", START_X, START_Y, 1000);
    point(stage, "pointerMove", START_X, START_Y + 120, 1300);

    expect(phase()).toBe("dragging");
    expect(offsetY()).toBe(120);
    // Progress 0.3: scale 0.955, backdrop 0.79, chrome 1 - 0.9.
    expect(Number(variable("--lightbox-dismiss-scale"))).toBeCloseTo(0.955, 6);
    expect(Number(variable("--lightbox-dismiss-backdrop"))).toBeCloseTo(0.79, 6);
    expect(Number(variable("--lightbox-dismiss-chrome"))).toBeCloseTo(0.1, 6);
    expect(variable("--lightbox-dismiss-duration")).toBe("0ms");

    point(stage, "pointerMove", START_X, START_Y + 240, 1500);
    expect(offsetY()).toBe(240);
    expect(Number(variable("--lightbox-dismiss-scale"))).toBeCloseTo(0.91, 6);
    expect(Number(variable("--lightbox-dismiss-backdrop"))).toBeCloseTo(0.58, 6);
    expect(variable("--lightbox-dismiss-chrome")).toBe("0");

    // The pager does not move while the dismissal holds the gesture.
    expect(track().style.transform).toBe("");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("closes once after a 30% drag, when the settle's transition ends", () => {
    const { stage, onClose } = renderLightbox();
    dragVertically(stage, 240, { start: 1000, moveAt: 1500, releaseAt: 1600 });

    // The image slides off the bottom while the backdrop fades out.
    expect(phase()).toBe("closing");
    expect(offsetY()).toBe(HEIGHT);
    expect(variable("--lightbox-dismiss-backdrop")).toBe("0");
    expect(variable("--lightbox-dismiss-chrome")).toBe("0");
    expect(Number(variable("--lightbox-dismiss-scale"))).toBeCloseTo(0.85, 6);
    expect(variable("--lightbox-dismiss-duration")).toBe("200ms");
    expect(variable("--lightbox-dismiss-easing")).toBe(CLOSE_EASING);
    expect(onClose).not.toHaveBeenCalled();

    // Transitions that are not the dialog's own fade end nothing.
    fireEvent.transitionEnd(stage, { propertyName: "transform" });
    fireEvent.transitionEnd(dialog(), { propertyName: "opacity" });
    expect(onClose).not.toHaveBeenCalled();

    endSettleTransition();
    expect(onClose).toHaveBeenCalledTimes(1);

    // The fallback timer and a repeated transitionend never close a second time.
    endSettleTransition();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("falls back to a timer when the transition never ends, and closes only once", () => {
    vi.useFakeTimers();
    try {
      const { stage, onClose } = renderLightbox();
      dragVertically(stage, 240, { start: 1000, moveAt: 1500, releaseAt: 1600 });
      act(() => {
        vi.advanceTimersByTime(399);
      });
      expect(onClose).not.toHaveBeenCalled();
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(onClose).toHaveBeenCalledTimes(1);

      endSettleTransition();
      act(() => {
        vi.advanceTimersByTime(2000);
      });
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the lightbox open and its visuals at the final frame after the close", () => {
    const { stage, onClose } = renderLightbox();
    dragVertically(stage, 240, { start: 1000, moveAt: 1500, releaseAt: 1600 });
    endSettleTransition();
    expect(onClose).toHaveBeenCalledTimes(1);

    // A mock `onClose` leaves the lightbox mounted; it must not spring back or take new drags.
    expect(phase()).toBe("closing");
    point(stage, "pointerDown", START_X, START_Y, 2000, { pointerId: 2 });
    point(stage, "pointerMove", START_X, START_Y + 50, 2100, { pointerId: 2 });
    expect(offsetY()).toBe(HEIGHT);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("snaps back from a 5% drag without closing, restoring the backdrop and chrome", () => {
    const { stage, onClose } = renderLightbox();
    // 5% of the height is 40px.
    point(stage, "pointerDown", START_X, START_Y, 1000);
    point(stage, "pointerMove", START_X, START_Y + 40, 1500);
    expect(offsetY()).toBe(40);
    point(stage, "pointerUp", START_X, START_Y + 40, 1600);

    expect(phase()).toBe("settling");
    expect(offsetY()).toBe(0);
    expect(variable("--lightbox-dismiss-scale")).toBe("1");
    expect(variable("--lightbox-dismiss-backdrop")).toBe("1");
    expect(variable("--lightbox-dismiss-chrome")).toBe("1");
    expect(variable("--lightbox-dismiss-duration")).toBe("220ms");
    expect(variable("--lightbox-dismiss-easing")).toBe(SNAP_BACK_EASING);

    endSettleTransition();
    expectAtRest();
    expect(onClose).not.toHaveBeenCalled();
    expect(counter()).toBe("2 / 3");
  });

  it("falls back to a timer to finish a snap-back", () => {
    vi.useFakeTimers();
    try {
      const { stage, onClose } = renderLightbox();
      dragVertically(stage, 40, { start: 1000, moveAt: 1500, releaseAt: 1600 });
      expect(phase()).toBe("settling");
      act(() => {
        vi.advanceTimersByTime(400);
      });
      expectAtRest();
      expect(onClose).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("closes on a short, fast flick", () => {
    const { stage, onClose } = renderLightbox();
    // 40px in 30ms: 1.3px/ms from the touch start, and well under 15% of the height.
    dragVertically(stage, 40, { start: 1000, moveAt: 1030, releaseAt: 1035 });

    expect(phase()).toBe("closing");
    expect(offsetY()).toBe(HEIGHT);
    endSettleTransition();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("does not close on a short drag whose finger rested before lifting", () => {
    const { stage, onClose } = renderLightbox();
    point(stage, "pointerDown", START_X, START_Y, 1000);
    point(stage, "pointerMove", START_X, START_Y + 40, 1030);
    // The finger rests for far longer than the velocity window, then lifts.
    point(stage, "pointerUp", START_X, START_Y + 40, 1600);

    expect(phase()).toBe("settling");
    expect(offsetY()).toBe(0);
    endSettleTransition();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("does not close on a flick that stops short of 24px", () => {
    const { stage, onClose } = renderLightbox();
    // Just past the 10px slop, but fast: still under the 24px flick minimum.
    dragVertically(stage, 20, { start: 1000, moveAt: 1010, releaseAt: 1012 });

    expect(phase()).toBe("settling");
    endSettleTransition();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("closes at exactly 15% of the height with no speed", () => {
    const { stage, onClose } = renderLightbox();
    point(stage, "pointerDown", START_X, START_Y, 1000);
    point(stage, "pointerMove", START_X, START_Y + 120, 1100);
    point(stage, "pointerUp", START_X, START_Y + 120, 1900);
    expect(phase()).toBe("closing");
    endSettleTransition();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("does not close just under 15% of the height with no speed", () => {
    const { stage, onClose } = renderLightbox();
    point(stage, "pointerDown", START_X, START_Y, 1000);
    point(stage, "pointerMove", START_X, START_Y + 119, 1100);
    point(stage, "pointerUp", START_X, START_Y + 119, 1900);
    expect(phase()).toBe("settling");
    endSettleTransition();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("never closes on an upward drag, which stretches only up to 48px", () => {
    const { stage, onClose } = renderLightbox();
    point(stage, "pointerDown", START_X, START_Y, 1000);
    point(stage, "pointerMove", START_X, START_Y - 40, 1100);
    expect(offsetY()).toBe(-10);
    point(stage, "pointerMove", START_X, START_Y - 250, 1200);
    expect(offsetY()).toBe(-48);
    // The image grows no smaller and nothing fades: it is a stretch, not a dismissal.
    expect(variable("--lightbox-dismiss-scale")).toBe("1");
    expect(variable("--lightbox-dismiss-backdrop")).toBe("1");
    expect(variable("--lightbox-dismiss-chrome")).toBe("1");

    // Even a fast upward fling after a long drag does not close.
    point(stage, "pointerMove", START_X, START_Y - 290, 1210);
    point(stage, "pointerUp", START_X, START_Y - 290, 1212);
    expect(phase()).toBe("settling");
    expect(offsetY()).toBe(0);
    endSettleTransition();
    expectAtRest();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("works on a pen as it does for a finger", () => {
    const { stage, onClose } = renderLightbox();
    dragVertically(
      stage,
      240,
      { start: 1000, moveAt: 1500, releaseAt: 1600 },
      { pointerType: "pen" },
    );
    expect(phase()).toBe("closing");
    endSettleTransition();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("works for a single image, which has no pager", () => {
    const { stage, onClose } = renderLightbox(SINGLE, 0);
    expect(counter()).toBe("");
    dragVertically(stage, 240, { start: 1000, moveAt: 1500, releaseAt: 1600 });
    expect(phase()).toBe("closing");
    endSettleTransition();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("never closes on a mouse drag", () => {
    const { stage, onClose } = renderLightbox();
    dragVertically(
      stage,
      400,
      { start: 1000, moveAt: 1500, releaseAt: 1600 },
      { pointerType: "mouse" },
    );
    expectAtRest();
    endSettleTransition();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("still pages on a horizontal drag and does not close", () => {
    const { stage, onClose } = renderLightbox();
    point(stage, "pointerDown", 300, START_Y, 1000);
    point(stage, "pointerMove", 180, START_Y + 4, 1500);
    expect(track().style.transform).toContain("translate3d(-120px");
    expectAtRest();
    point(stage, "pointerUp", 180, START_Y + 4, 1600);
    fireEvent.transitionEnd(track(), { propertyName: "transform" });

    expect(counter()).toBe("3 / 3");
    expectAtRest();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("keeps a gesture that began diagonally toward the horizontal lock on the pager", () => {
    const { stage, onClose } = renderLightbox();
    point(stage, "pointerDown", 300, START_Y, 1000);
    // The first movement past the slop is more horizontal: the pager's. A later
    // vertical turn must not hand the gesture to the dismissal.
    point(stage, "pointerMove", 280, START_Y + 8, 1100);
    point(stage, "pointerMove", 270, START_Y + 200, 1200);
    expectAtRest();
    point(stage, "pointerUp", 270, START_Y + 200, 1300);
    expectAtRest();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("locks to the dismissal when the first movement past the slop is vertical, whatever follows", () => {
    const { stage, onClose } = renderLightbox();
    point(stage, "pointerDown", 300, START_Y, 1000);
    point(stage, "pointerMove", 297, START_Y + 12, 1100);
    expect(phase()).toBe("dragging");
    // Turning horizontal afterwards does not move the pager.
    point(stage, "pointerMove", 100, START_Y + 12, 1200);
    expect(track().style.transform).toBe("");
    expect(offsetY()).toBe(12);
    point(stage, "pointerUp", 100, START_Y + 12, 1700);
    endSettleTransition();
    expect(counter()).toBe("2 / 3");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("ignores movement inside the swipe slop", () => {
    const { stage } = renderLightbox();
    point(stage, "pointerDown", START_X, START_Y, 1000);
    point(stage, "pointerMove", START_X, START_Y + 6, 1100);
    expect(phase()).toBeUndefined();
    expectAtRest();
    point(stage, "pointerUp", START_X, START_Y + 6, 1200);
    expect(phase()).toBeUndefined();
    expectAtRest();
  });

  describe("when zoomed", () => {
    it("pans on a vertical drag and does not close", () => {
      const { stage, onClose } = renderLightbox();
      fireEvent.click(document.querySelector("[aria-label='Zoom in']")!);
      expect(zoomReadout()).toBe("150%");
      const image = document.querySelector<HTMLImageElement>("[data-slide='current'] img")!;
      Object.defineProperties(image, {
        clientWidth: { value: WIDTH, configurable: true },
        clientHeight: { value: STAGE_HEIGHT, configurable: true },
      });
      // The pan bounds were measured before the sizes existed.
      fireEvent.load(image);

      dragVertically(stage, 80, { start: 1000, moveAt: 1500, releaseAt: 1600 });

      expectAtRest();
      expect(image.style.transform).toContain("translate3d(0px, 75px, 0px)");
      expect(zoomReadout()).toBe("150%");
      endSettleTransition();
      expect(onClose).not.toHaveBeenCalled();
    });

    it("closes again once zoomed back out to fit", () => {
      const { stage, onClose } = renderLightbox();
      fireEvent.click(document.querySelector("[aria-label='Zoom in']")!);
      fireEvent.click(document.querySelector("[aria-label='Zoom out']")!);
      expect(zoomReadout()).toBe("100%");
      dragVertically(stage, 240, { start: 1000, moveAt: 1500, releaseAt: 1600 });
      expect(phase()).toBe("closing");
      endSettleTransition();
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  describe("a second finger", () => {
    it("cancels the drag with a snap-back, and the pinch takes over", () => {
      const { stage, onClose } = renderLightbox();
      point(stage, "pointerDown", START_X, START_Y, 1000, { pointerId: 1 });
      point(stage, "pointerMove", START_X, START_Y + 100, 1100, { pointerId: 1 });
      expect(phase()).toBe("dragging");
      expect(offsetY()).toBe(100);

      point(stage, "pointerDown", 300, START_Y + 100, 1200, { pointerId: 2 });
      expect(phase()).toBe("settling");
      expect(offsetY()).toBe(0);
      expect(variable("--lightbox-dismiss-duration")).toBe("220ms");

      // The fingers spread apart: a normal pinch zoom.
      expect(zoomReadout()).toBe("100%");
      point(stage, "pointerMove", 350, START_Y + 100, 1300, { pointerId: 2 });
      expect(zoomReadout()).not.toBe("100%");

      // The first finger keeps moving down, but the dismissal is over.
      point(stage, "pointerMove", START_X, START_Y + 400, 1400, { pointerId: 1 });
      expect(offsetY()).toBe(0);
      endSettleTransition();
      expectAtRest();

      point(stage, "pointerUp", 350, START_Y + 100, 1500, { pointerId: 2 });
      point(stage, "pointerUp", START_X, START_Y + 400, 1510, { pointerId: 1 });
      expectAtRest();
      expect(onClose).not.toHaveBeenCalled();
    });

    it("does not start a dismissal when it lands before the lock", () => {
      const { stage, onClose } = renderLightbox();
      point(stage, "pointerDown", START_X, START_Y, 1000, { pointerId: 1 });
      point(stage, "pointerDown", 300, START_Y, 1010, { pointerId: 2 });
      point(stage, "pointerMove", START_X, START_Y + 300, 1100, { pointerId: 1 });
      expectAtRest();
      point(stage, "pointerUp", START_X, START_Y + 300, 1200, { pointerId: 1 });
      point(stage, "pointerUp", 300, START_Y, 1210, { pointerId: 2 });
      expectAtRest();
      expect(onClose).not.toHaveBeenCalled();
    });
  });

  it("snaps back on a pointer cancel", () => {
    const { stage, onClose } = renderLightbox();
    point(stage, "pointerDown", START_X, START_Y, 1000);
    point(stage, "pointerMove", START_X, START_Y + 300, 1100);
    expect(offsetY()).toBe(300);
    point(stage, "pointerCancel", START_X, START_Y + 300, 1200);

    expect(phase()).toBe("settling");
    expect(offsetY()).toBe(0);
    endSettleTransition();
    expectAtRest();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("lets a new drag take over a snap-back in flight", () => {
    const { stage, onClose } = renderLightbox();
    dragVertically(stage, 40, { start: 1000, moveAt: 1500, releaseAt: 1600 });
    expect(phase()).toBe("settling");

    point(stage, "pointerDown", START_X, START_Y, 1700, { pointerId: 2 });
    point(stage, "pointerMove", START_X, START_Y + 60, 1800, { pointerId: 2 });
    expect(phase()).toBe("dragging");
    expect(offsetY()).toBe(60);
    expect(variable("--lightbox-dismiss-duration")).toBe("0ms");

    // The interrupted snap-back's transitionend must not clear the new drag.
    endSettleTransition();
    expect(phase()).toBe("dragging");
    expect(offsetY()).toBe(60);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("drops a drag when another control changes the image", () => {
    const { stage, onClose } = renderLightbox();
    point(stage, "pointerDown", START_X, START_Y, 1000);
    point(stage, "pointerMove", START_X, START_Y + 200, 1100);
    expect(phase()).toBe("dragging");

    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(counter()).toBe("3 / 3");
    expectAtRest();
    expect(onClose).not.toHaveBeenCalled();
  });

  describe("the axis decision at the slop", () => {
    it("pages on a long drag that ends at dx=-120, dy=+110", () => {
      const { stage, onClose } = renderLightbox();
      // One big movement: past the slop at once, and a little more horizontal than vertical.
      point(stage, "pointerDown", 200, START_Y, 1000);
      point(stage, "pointerMove", 80, START_Y + 110, 1500);
      expectAtRest();
      expect(track().style.transform).toContain("translate3d(-120px");
      point(stage, "pointerUp", 80, START_Y + 110, 1600);
      endTrackTransition();

      expect(counter()).toBe("3 / 3");
      expectAtRest();
      expect(onClose).not.toHaveBeenCalled();
    });

    it("pages when the same drag arrives in steps, locking at the first movement past the slop", () => {
      const { stage, onClose } = renderLightbox();
      point(stage, "pointerDown", 200, START_Y, 1000);
      // 12 px across, 8 px down: horizontal, so the pager owns the gesture from here on.
      point(stage, "pointerMove", 188, START_Y + 8, 1100);
      expect(track().style.transform).toContain("translate3d(-12px");
      // The path then bends toward the vertical, ending at dx=-120, dy=+110 (inside the
      // pager's old 1.2 ratio gate, where the gesture used to stall).
      point(stage, "pointerMove", 140, START_Y + 80, 1200);
      point(stage, "pointerMove", 80, START_Y + 110, 1300);
      expect(track().style.transform).toContain("translate3d(-120px");
      expect(phase()).toBeUndefined();
      point(stage, "pointerUp", 80, START_Y + 110, 1900);
      endTrackTransition();

      expect(counter()).toBe("3 / 3");
      expect(onClose).not.toHaveBeenCalled();
    });

    it("dismisses when the first movement past the slop is slightly more vertical", () => {
      const { stage } = renderLightbox();
      point(stage, "pointerDown", 200, START_Y, 1000);
      // 9 px across, 10 px down: a vertical lock, whatever the path does next.
      point(stage, "pointerMove", 209, START_Y + 10, 1100);
      expect(phase()).toBe("dragging");
      expect(offsetY()).toBe(10);
      expect(track().style.transform).toBe("");
      point(stage, "pointerMove", 330, START_Y + 40, 1200);
      expect(offsetY()).toBe(40);
      expect(track().style.transform).toBe("");
    });

    it("pages when the first movement past the slop is slightly more horizontal", () => {
      const { stage } = renderLightbox();
      point(stage, "pointerDown", 200, START_Y, 1000);
      // 10 px across, 9 px down: the pager's, immediately.
      point(stage, "pointerMove", 210, START_Y + 9, 1100);
      expect(phase()).toBeUndefined();
      expect(track().style.transform).toContain("translate3d(10px");
      // A later turn toward the vertical cannot hand the gesture to the dismissal.
      point(stage, "pointerMove", 215, START_Y + 200, 1200);
      expect(phase()).toBeUndefined();
      expect(track().style.transform).toContain("translate3d(15px");
    });

    it("leaves a mouse drag as it was: neither pages nor dismisses", () => {
      const { stage, onClose } = renderLightbox();
      point(stage, "pointerDown", 200, START_Y, 1000, { pointerType: "mouse" });
      point(stage, "pointerMove", 80, START_Y + 110, 1500, { pointerType: "mouse" });
      point(stage, "pointerUp", 80, START_Y + 110, 1600, { pointerType: "mouse" });
      expectAtRest();
      expect(track().style.transform).toBe("");
      expect(counter()).toBe("2 / 3");
      endSettleTransition();
      expect(onClose).not.toHaveBeenCalled();
    });

    it("gives a pen a vertical lock but no pager, as a mouse has none", () => {
      const { stage } = renderLightbox();
      point(stage, "pointerDown", 200, START_Y, 1000, { pointerType: "pen" });
      point(stage, "pointerMove", 80, START_Y + 110, 1500, { pointerType: "pen" });
      expectAtRest();
      expect(track().style.transform).toBe("");
      point(stage, "pointerUp", 80, START_Y + 110, 1600, { pointerType: "pen" });
      expect(counter()).toBe("2 / 3");
    });
  });

  describe("a committed close", () => {
    it("still closes once when an arrow key changes the image before the transition ends", () => {
      const { stage, onClose } = renderLightbox();
      dragVertically(stage, 240, { start: 1000, moveAt: 1500, releaseAt: 1600 });
      expect(phase()).toBe("closing");

      fireEvent.keyDown(window, { key: "ArrowRight" });
      expect(counter()).toBe("3 / 3");
      // Not reset: the image stays off the bottom edge and the close carries on.
      expect(phase()).toBe("closing");
      expect(offsetY()).toBe(HEIGHT);
      expect(onClose).not.toHaveBeenCalled();

      endSettleTransition();
      expect(onClose).toHaveBeenCalledTimes(1);
      endSettleTransition();
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("still closes from the fallback timer after the image changed, and only once", () => {
      vi.useFakeTimers();
      try {
        const { stage, onClose } = renderLightbox();
        dragVertically(stage, 240, { start: 1000, moveAt: 1500, releaseAt: 1600 });
        fireEvent.keyDown(window, { key: "ArrowLeft" });
        expect(counter()).toBe("1 / 3");
        act(() => {
          vi.advanceTimersByTime(399);
        });
        expect(onClose).not.toHaveBeenCalled();
        act(() => {
          vi.advanceTimersByTime(1);
        });
        expect(onClose).toHaveBeenCalledTimes(1);
        endSettleTransition();
        act(() => {
          vi.advanceTimersByTime(2000);
        });
        expect(onClose).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("still closes once when a live update moves the open image", () => {
      const { stage, view, onClose } = renderLightbox();
      dragVertically(stage, 240, { start: 1000, moveAt: 1500, releaseAt: 1600 });
      expect(phase()).toBe("closing");

      // The open image (second) is now the last: the index, and so the page, changes.
      view.rerender(<ImageLightboxView images={REORDERED} initialIndex={1} onClose={onClose} />);
      expect(counter()).toBe("3 / 3");
      expect(phase()).toBe("closing");
      expect(offsetY()).toBe(HEIGHT);
      expect(onClose).not.toHaveBeenCalled();

      endSettleTransition();
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("closes immediately under reduced motion even with a page change right after", () => {
      vi.stubGlobal("matchMedia", (query: string) => ({
        matches: query.includes("prefers-reduced-motion"),
        media: query,
        onchange: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
        dispatchEvent: () => false,
      }));
      const { stage, onClose } = renderLightbox();
      dragVertically(stage, 240, { start: 1000, moveAt: 1500, releaseAt: 1600 });
      expect(onClose).toHaveBeenCalledTimes(1);
      fireEvent.keyDown(window, { key: "ArrowRight" });
      endSettleTransition();
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  describe("an uncommitted drag when the page changes", () => {
    it("snaps back to rest with no close, and no late timer or transition closes it", () => {
      vi.useFakeTimers();
      try {
        const { stage, onClose } = renderLightbox();
        point(stage, "pointerDown", START_X, START_Y, 1000);
        point(stage, "pointerMove", START_X, START_Y + 200, 1100);
        expect(phase()).toBe("dragging");

        fireEvent.keyDown(window, { key: "ArrowRight" });
        expect(counter()).toBe("3 / 3");
        expectAtRest();

        // The finger lifts later: the abandoned drag does not resurrect or commit.
        point(stage, "pointerUp", START_X, START_Y + 400, 1200);
        endSettleTransition();
        act(() => {
          vi.advanceTimersByTime(2000);
        });
        expect(onClose).not.toHaveBeenCalled();
        expectAtRest();
      } finally {
        vi.useRealTimers();
      }
    });

    it("drops a snap-back in flight without closing", () => {
      vi.useFakeTimers();
      try {
        const { stage, onClose } = renderLightbox();
        dragVertically(stage, 40, { start: 1000, moveAt: 1500, releaseAt: 1600 });
        expect(phase()).toBe("settling");

        fireEvent.keyDown(window, { key: "ArrowRight" });
        expectAtRest();
        endSettleTransition();
        act(() => {
          vi.advanceTimersByTime(2000);
        });
        expect(onClose).not.toHaveBeenCalled();
        expect(counter()).toBe("3 / 3");
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("does nothing on a video slide", () => {
    const { stage, onClose } = renderLightbox(VIDEO_GALLERY, 0);
    expect(document.querySelector("video")).not.toBeNull();
    dragVertically(stage, 400, { start: 1000, moveAt: 1500, releaseAt: 1600 });
    expectAtRest();
    endSettleTransition();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("renders nothing in React while dragging", () => {
    const onRender = vi.fn<ProfilerOnRenderCallback>();
    const { stage } = renderLightbox(GALLERY, 1, onRender);
    point(stage, "pointerDown", START_X, START_Y, 1000);
    // The first move locks the gesture; later moves must not render.
    point(stage, "pointerMove", START_X, START_Y + 20, 1010);
    const rendered = onRender.mock.calls.length;
    for (let step = 1; step <= 10; step += 1) {
      point(stage, "pointerMove", START_X, START_Y + 20 + step * 10, 1010 + step * 10);
    }
    expect(onRender.mock.calls.length).toBe(rendered);
    expect(offsetY()).toBe(120);
  });

  describe("under reduced motion", () => {
    function stubReducedMotion() {
      vi.stubGlobal("matchMedia", (query: string) => ({
        matches: query.includes("prefers-reduced-motion"),
        media: query,
        onchange: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
        dispatchEvent: () => false,
      }));
    }

    it("closes immediately on a commit, with no slide animation", () => {
      stubReducedMotion();
      const { stage, onClose } = renderLightbox();
      dragVertically(stage, 240, { start: 1000, moveAt: 1500, releaseAt: 1600 });

      expect(onClose).toHaveBeenCalledTimes(1);
      // No close frame was animated.
      expect(offsetY()).toBe(240);
      expect(variable("--lightbox-dismiss-duration")).toBe("0ms");
      endSettleTransition();
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("snaps back instantly", () => {
      stubReducedMotion();
      const { stage, onClose } = renderLightbox();
      dragVertically(stage, 40, { start: 1000, moveAt: 1500, releaseAt: 1600 });
      expectAtRest();
      expect(onClose).not.toHaveBeenCalled();
    });

    it("cancels instantly on a second finger", () => {
      stubReducedMotion();
      const { stage } = renderLightbox();
      point(stage, "pointerDown", START_X, START_Y, 1000, { pointerId: 1 });
      point(stage, "pointerMove", START_X, START_Y + 100, 1100, { pointerId: 1 });
      point(stage, "pointerDown", 300, START_Y, 1200, { pointerId: 2 });
      expect(phase()).toBeUndefined();
      expect(offsetY()).toBe(0);
      expectAtRest();
    });
  });
});
