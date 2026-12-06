import { Profiler, type ProfilerOnRenderCallback } from "react";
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

const WIDTH = 400;
const GAP = 16;
const COMMIT_EASING = "cubic-bezier(0.22, 0.61, 0.36, 1)";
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
  bottom: 300,
  width: WIDTH,
  height: 300,
  x: 0,
  y: 0,
  toJSON: () => ({}),
} as DOMRect;

const GALLERY: readonly LightboxImage[] = [
  { src: "data:image/png;base64,AAA", alt: "first.png" },
  { src: "data:image/png;base64,BBB", alt: "second.png" },
  { src: "data:image/png;base64,CCC", alt: "third.png" },
];

function renderPager(
  images: readonly LightboxImage[] = GALLERY,
  initialIndex = 0,
  /** Called for every commit inside the lightbox, so a test can count its renders. */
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
    clientHeight: { value: 300, configurable: true },
    getBoundingClientRect: { value: () => stageRect, configurable: true },
    setPointerCapture: { value: () => undefined, configurable: true },
    hasPointerCapture: { value: () => true, configurable: true },
    releasePointerCapture: { value: () => undefined, configurable: true },
  });
  return { stage, view, onClose };
}

function track(): HTMLElement {
  return document.querySelector<HTMLElement>(".poracode-image-lightbox__track")!;
}

/** The track's own transform transition finishing, as a browser reports it. */
function endTrackTransition() {
  fireEvent.transitionEnd(track(), { propertyName: "transform" });
}

/** Horizontal offset of the track in px; a track at rest carries no transform. */
function trackOffset(): number {
  const match = /translate3d\((-?[\d.]+)px/.exec(track().style.transform);
  return match ? Number(match[1]) : 0;
}

function slideImage(role: "previous" | "current" | "next"): HTMLImageElement | null {
  return document.querySelector<HTMLImageElement>(`[data-slide='${role}'] img`);
}

function counter(): string {
  return document.querySelector(".poracode-image-lightbox__counter")?.textContent ?? "";
}

function touch(
  stage: HTMLElement,
  type: "pointerDown" | "pointerMove" | "pointerUp",
  x: number,
  t: number,
  pointerId = 1,
  y = 200,
) {
  fireEvent[type](stage, {
    pointerId,
    pointerType: "touch",
    button: 0,
    clientX: x,
    clientY: y,
    timeStamp: t,
  });
}

/** Drag from `from` to `to`, lifting at `releaseAt` ms (the last move happens at `moveAt`). */
function swipe(
  stage: HTMLElement,
  from: number,
  to: number,
  times: { start: number; moveAt: number; releaseAt: number },
  pointerId = 1,
) {
  touch(stage, "pointerDown", from, times.start, pointerId);
  touch(stage, "pointerMove", to, times.moveAt, pointerId);
  touch(stage, "pointerUp", to, times.releaseAt, pointerId);
}

describe("lightbox pager", () => {
  it("drags the whole track while the current image keeps its own transform", () => {
    const { stage } = renderPager(GALLERY, 1);
    expect(trackOffset()).toBe(0);
    expect(track().className).not.toContain("--active");
    expect(document.querySelectorAll("[data-slide]")).toHaveLength(3);

    touch(stage, "pointerDown", 300, 1000);
    touch(stage, "pointerMove", 200, 1500);

    expect(trackOffset()).toBe(-100);
    expect(track().className).toContain("poracode-image-lightbox__track--active");
    // The swipe offset is no longer part of the image transform.
    expect(slideImage("current")!.style.transform).toBe("translate3d(0px, 0px, 0px) scale(1)");
    expect(counter()).toBe("2 / 3");
  });

  it("commits at 30% of the width and keeps the neighbor's image element", () => {
    const { stage } = renderPager(GALLERY, 1);
    const neighbor = slideImage("next")!;
    const outgoing = slideImage("current")!;
    expect(neighbor).toHaveAttribute("src", "data:image/png;base64,CCC");

    swipe(stage, 300, 180, { start: 1000, moveAt: 1600, releaseAt: 1700 });

    // The track animates to the neighbor; the index waits for the transition to end.
    expect(counter()).toBe("2 / 3");
    expect(trackOffset()).toBe(-(WIDTH + GAP));
    expect(track().style.transition).toContain("transform");
    expect(track().style.transition).toContain(COMMIT_EASING);

    endTrackTransition();

    expect(counter()).toBe("3 / 3");
    expect(trackOffset()).toBe(0);
    expect(track().style.transition).toBe("");
    expect(track().className).not.toContain("--active");
    // Same DOM node: the neighbor was promoted, not remounted.
    expect(slideImage("current")).toBe(neighbor);
    expect(neighbor.isConnected).toBe(true);
    expect(neighbor).toHaveAttribute("alt", "third.png");
    expect(slideImage("previous")).toBe(outgoing);
  });

  it("commits a short, fast flick", () => {
    const { stage } = renderPager(GALLERY, 1);
    swipe(stage, 300, 280, { start: 1000, moveAt: 1030, releaseAt: 1030 });

    expect(counter()).toBe("2 / 3");
    expect(trackOffset()).toBe(-(WIDTH + GAP));
    // Remaining travel over the clamped release speed lands on the slowest duration.
    expect(track().style.transition).toContain("320ms");
    endTrackTransition();
    expect(counter()).toBe("3 / 3");
  });

  it("flicks backwards towards the previous image", () => {
    const { stage } = renderPager(GALLERY, 1);
    swipe(stage, 100, 130, { start: 1000, moveAt: 1030, releaseAt: 1035 });
    expect(trackOffset()).toBe(WIDTH + GAP);
    endTrackTransition();
    expect(counter()).toBe("1 / 3");
  });

  it("snaps back from a slow 20% release without navigating", () => {
    const { stage } = renderPager(GALLERY, 1);
    swipe(stage, 300, 220, { start: 1000, moveAt: 1500, releaseAt: 1600 });

    expect(counter()).toBe("2 / 3");
    expect(trackOffset()).toBe(0);
    expect(track().style.transition).toContain("220ms");
    expect(track().style.transition).toContain(SNAP_BACK_EASING);
    expect(track().className).toContain("--active");

    endTrackTransition();
    expect(counter()).toBe("2 / 3");
    expect(track().style.transform).toBe("");
    expect(track().className).not.toContain("--active");
  });

  it("ignores a flick that opposes the drag direction", () => {
    const { stage } = renderPager(GALLERY, 1);
    touch(stage, "pointerDown", 300, 1000);
    touch(stage, "pointerMove", 250, 1040);
    // Moving back right at speed right before lifting: the net drag is leftwards.
    touch(stage, "pointerMove", 280, 1070);
    touch(stage, "pointerUp", 280, 1080);
    expect(counter()).toBe("2 / 3");
    expect(trackOffset()).toBe(0);
  });

  it("rubber-bands at the first image and never navigates past it", () => {
    const { stage } = renderPager(GALLERY, 0);
    touch(stage, "pointerDown", 100, 1000);
    touch(stage, "pointerMove", 300, 1500);
    const displayed = trackOffset();
    expect(displayed).toBeGreaterThan(0);
    expect(displayed).toBeLessThan(200);
    expect(displayed).toBeCloseTo(86.27, 1);

    touch(stage, "pointerUp", 300, 1600);
    expect(counter()).toBe("1 / 3");
    endTrackTransition();
    expect(counter()).toBe("1 / 3");
    expect(track().style.transform).toBe("");

    // Even a fast flick has nothing to reveal.
    swipe(stage, 100, 140, { start: 2000, moveAt: 2030, releaseAt: 2030 }, 2);
    endTrackTransition();
    expect(counter()).toBe("1 / 3");
  });

  it("rubber-bands at the last image and never navigates past it", () => {
    const { stage } = renderPager(GALLERY, 2);
    touch(stage, "pointerDown", 300, 1000);
    touch(stage, "pointerMove", 100, 1500);
    expect(trackOffset()).toBeCloseTo(-86.27, 1);
    touch(stage, "pointerUp", 100, 1600);
    endTrackTransition();
    expect(counter()).toBe("3 / 3");
  });

  describe("a touch that lands on a settling track", () => {
    /** Reports `x` as the track's live translation, as a browser does mid-transition. */
    function holdTrackAt(x: number) {
      return vi
        .spyOn(window, "getComputedStyle")
        .mockReturnValue({ transform: `matrix(1, 0, 0, 1, ${x}, 0)` } as CSSStyleDeclaration);
    }

    /** A commit toward the next image from the middle of a three-image gallery, now settling. */
    function startCommitSettle() {
      const view = renderPager(GALLERY, 1);
      swipe(view.stage, 300, 100, { start: 1000, moveAt: 1500, releaseAt: 1600 });
      expect(counter()).toBe("2 / 3");
      expect(trackOffset()).toBe(-(WIDTH + GAP));
      return view;
    }

    it("takes the track over where it is, drags back, and never navigates from the cancelled settle", () => {
      vi.useFakeTimers();
      try {
        const { stage } = startCommitSettle();

        const computed = holdTrackAt(-250);
        touch(stage, "pointerDown", 200, 1700, 2);
        computed.mockRestore();
        // Held still where the transition had got to: no animation, no navigation yet.
        expect(trackOffset()).toBe(-250);
        expect(track().style.transition).toBe("none");
        expect(counter()).toBe("2 / 3");

        // The cancelled settle's transitionend and fallback timer arrive late.
        endTrackTransition();
        act(() => {
          vi.advanceTimersByTime(1000);
        });
        expect(counter()).toBe("2 / 3");
        expect(trackOffset()).toBe(-250);

        // Dragging back right by 200 puts the track 50px left of the open page.
        touch(stage, "pointerMove", 400, 1800, 2);
        expect(trackOffset()).toBe(-50);
        touch(stage, "pointerUp", 400, 2000, 2);

        // |-50| is under a quarter of the width and nothing flicked: snap back, same index.
        expect(counter()).toBe("2 / 3");
        expect(trackOffset()).toBe(0);
        expect(track().style.transition).toContain("220ms");
        endTrackTransition();
        act(() => {
          vi.advanceTimersByTime(1000);
        });
        expect(counter()).toBe("2 / 3");
        expect(track().style.transform).toBe("");
        expect(slideImage("current")).toHaveAttribute("alt", "second.png");
      } finally {
        vi.useRealTimers();
      }
    });

    it("decides a release from the whole displayed offset: a catch past a quarter still commits", () => {
      const { stage } = startCommitSettle();

      const computed = holdTrackAt(-250);
      touch(stage, "pointerDown", 200, 1700, 2);
      computed.mockRestore();
      // A tap without moving: the track already sits 250px from the open page.
      touch(stage, "pointerUp", 200, 1710, 2);

      expect(counter()).toBe("2 / 3");
      expect(trackOffset()).toBe(-(WIDTH + GAP));
      expect(track().style.transition).toContain(COMMIT_EASING);
      endTrackTransition();
      expect(counter()).toBe("3 / 3");
      expect(trackOffset()).toBe(0);
    });

    it("continues an interrupted end bounce from the offset it showed", () => {
      const { stage } = renderPager(GALLERY, 0);
      // Pulled past the first image and let go: the rubber band bounces back.
      swipe(stage, 100, 300, { start: 1000, moveAt: 1500, releaseAt: 1600 });
      expect(counter()).toBe("1 / 3");

      const computed = holdTrackAt(50);
      touch(stage, "pointerDown", 200, 1700, 2);
      computed.mockRestore();
      expect(trackOffset()).toBe(50);

      // The pager takes the gesture on pointer-down, so the first one-pixel move already
      // follows the finger from the frozen offset; the band is not compressed a second time.
      touch(stage, "pointerMove", 201, 1710, 2);
      expect(trackOffset()).toBeGreaterThan(50);
      expect(trackOffset() - 50).toBeLessThan(1);

      touch(stage, "pointerMove", 212, 1715, 2);
      expect(Math.abs(trackOffset() - 50)).toBeLessThan(15);
      expect(trackOffset()).toBeGreaterThan(50);

      touch(stage, "pointerMove", 100, 1720, 2);
      expect(trackOffset()).toBeLessThan(50);
    });

    it("ignores a late timer and transitionend of an interrupted settle", () => {
      vi.useFakeTimers();
      const fallbacks: Array<() => void> = [];
      const fakeSetTimeout = globalThis.setTimeout;
      const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
        callback: () => void,
        delay?: number,
        ...args: unknown[]
      ) => {
        if (delay === 400) fallbacks.push(callback);
        return fakeSetTimeout(callback, delay, ...args);
      }) as typeof setTimeout);
      try {
        // Settle A: a commit toward the next image.
        const { stage } = startCommitSettle();
        expect(fallbacks).toHaveLength(1);

        // The finger catches A and lets go: settle B replaces it.
        const computed = holdTrackAt(-250);
        touch(stage, "pointerDown", 200, 1700, 2);
        computed.mockRestore();
        touch(stage, "pointerUp", 200, 1710, 2);
        expect(fallbacks).toHaveLength(2);
        expect(trackOffset()).toBe(-(WIDTH + GAP));

        // A's fallback timer, and transitionends that are not the track's transform.
        act(() => fallbacks[0]!());
        fireEvent.transitionEnd(track(), { propertyName: "opacity" });
        fireEvent.transitionEnd(slideImage("current")!, { propertyName: "transform" });

        // B is still in flight and nothing navigated.
        expect(counter()).toBe("2 / 3");
        expect(trackOffset()).toBe(-(WIDTH + GAP));
        expect(track().className).toContain("--active");

        // B completes normally, once.
        endTrackTransition();
        expect(counter()).toBe("3 / 3");
        expect(trackOffset()).toBe(0);
        act(() => {
          vi.advanceTimersByTime(1000);
        });
        expect(counter()).toBe("3 / 3");
      } finally {
        setTimeoutSpy.mockRestore();
        vi.useRealTimers();
      }
    });

    it("lets a catch near the start snap back instead of committing", () => {
      const { stage } = startCommitSettle();

      const computed = holdTrackAt(-30);
      touch(stage, "pointerDown", 200, 1700, 2);
      computed.mockRestore();
      touch(stage, "pointerUp", 200, 1710, 2);

      expect(trackOffset()).toBe(0);
      endTrackTransition();
      expect(counter()).toBe("2 / 3");
    });
  });

  it("falls back to a timer when the transition never ends", () => {
    vi.useFakeTimers();
    try {
      const { stage } = renderPager(GALLERY, 0);
      swipe(stage, 300, 100, { start: 1000, moveAt: 1500, releaseAt: 1600 });
      expect(counter()).toBe("1 / 3");
      act(() => {
        vi.advanceTimersByTime(399);
      });
      expect(counter()).toBe("1 / 3");
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(counter()).toBe("2 / 3");
      expect(trackOffset()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops a settle when another control changes the image", () => {
    const { stage } = renderPager(GALLERY, 0);
    swipe(stage, 300, 100, { start: 1000, moveAt: 1500, releaseAt: 1600 });
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(counter()).toBe("2 / 3");
    expect(trackOffset()).toBe(0);
    // The stale transition ending must not advance a second time.
    endTrackTransition();
    expect(counter()).toBe("2 / 3");
  });

  describe("a second finger during a locked swipe", () => {
    const zoomReadout = () =>
      document.querySelector(".poracode-image-lightbox__zoom-value")?.textContent;

    it("is ignored: no pinch, no snap, and the swipe follows the first finger", () => {
      const { stage } = renderPager(GALLERY, 1);
      touch(stage, "pointerDown", 300, 1000, 1);
      touch(stage, "pointerMove", 200, 1500, 1);
      expect(trackOffset()).toBe(-100);
      expect(zoomReadout()).toBe("100%");

      touch(stage, "pointerDown", 350, 1600, 2);
      expect(trackOffset()).toBe(-100);
      expect(track().style.transition).toBe("");

      // The extra finger spreads far from the first; it would pinch if it counted.
      touch(stage, "pointerMove", 395, 1650, 2);
      touch(stage, "pointerMove", 380, 1700, 2);
      expect(zoomReadout()).toBe("100%");
      expect(trackOffset()).toBe(-100);

      touch(stage, "pointerMove", 150, 1800, 1);
      expect(trackOffset()).toBe(-150);
      expect(zoomReadout()).toBe("100%");
      expect(track().style.transition).toBe("");
    });

    it("keeps WebKit gesture events from zooming the image under the swipe", () => {
      const { stage } = renderPager(GALLERY, 1);
      touch(stage, "pointerDown", 300, 1000, 1);
      touch(stage, "pointerMove", 200, 1500, 1);
      expect(trackOffset()).toBe(-100);

      const gesture = (type: string, scale: number) => {
        const event = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(event, "scale", { value: scale });
        act(() => {
          stage.dispatchEvent(event);
        });
        return event;
      };
      expect(gesture("gesturestart", 1).defaultPrevented).toBe(true);
      expect(gesture("gesturechange", 2).defaultPrevented).toBe(true);
      expect(gesture("gesturechange", 3).defaultPrevented).toBe(true);
      expect(zoomReadout()).toBe("100%");
      expect(trackOffset()).toBe(-100);

      gesture("gestureend", 3);
      touch(stage, "pointerMove", 150, 1600, 1);
      expect(trackOffset()).toBe(-150);
      expect(zoomReadout()).toBe("100%");
    });

    it("settles from the current offset when the first finger lifts while the other stays", () => {
      const { stage } = renderPager(GALLERY, 1);
      touch(stage, "pointerDown", 300, 1000, 1);
      touch(stage, "pointerMove", 150, 1500, 1);
      touch(stage, "pointerDown", 350, 1600, 2);

      touch(stage, "pointerUp", 150, 1700, 1);

      // A normal release: 150px is past a quarter, so it commits from where the track is.
      expect(counter()).toBe("2 / 3");
      expect(trackOffset()).toBe(-(WIDTH + GAP));
      expect(track().style.transition).toContain(COMMIT_EASING);
      endTrackTransition();
      expect(counter()).toBe("3 / 3");
      // The remaining finger is still ignored.
      touch(stage, "pointerMove", 100, 1800, 2);
      touch(stage, "pointerUp", 100, 1900, 2);
      expect(counter()).toBe("3 / 3");
      expect(zoomReadout()).toBe("100%");
    });

    it("still pinches when the two fingers land before any swipe has locked", () => {
      const { stage } = renderPager(GALLERY, 1);
      touch(stage, "pointerDown", 150, 1000, 1);
      touch(stage, "pointerDown", 250, 1010, 2);
      touch(stage, "pointerMove", 100, 1100, 1);
      touch(stage, "pointerMove", 300, 1110, 2);
      expect(zoomReadout()).not.toBe("100%");
      expect(trackOffset()).toBe(0);
    });
  });

  it("settles back when the browser cancels the touch", () => {
    const { stage } = renderPager(GALLERY, 1);
    touch(stage, "pointerDown", 300, 1000);
    touch(stage, "pointerMove", 100, 1500);
    fireEvent.pointerCancel(stage, { pointerId: 1, pointerType: "touch" });
    expect(trackOffset()).toBe(0);
    endTrackTransition();
    expect(counter()).toBe("2 / 3");
  });
});

describe("lightbox pager touch ownership", () => {
  it("swipes away from a page that has nothing to paint yet", () => {
    const loading = createResource({ key: "loading", full: "", preview: "" });
    const { stage } = renderPager(
      [{ src: "", resource: loading.resource, alt: "loading.png" }, GALLERY[1]!, GALLERY[2]!],
      0,
    );
    // No paintable source: the stage shows only its Loading… notice, no <img>.
    expect(slideImage("current")).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("Loading…");

    touch(stage, "pointerDown", 300, 1000);
    touch(stage, "pointerMove", 180, 1500);
    expect(trackOffset()).toBe(-120);
    touch(stage, "pointerUp", 180, 1600);

    expect(trackOffset()).toBe(-(WIDTH + GAP));
    endTrackTransition();
    expect(counter()).toBe("2 / 3");
    expect(slideImage("current")).toHaveAttribute("alt", "second.png");
  });

  it("swipes away from a page whose original failed and that has no card", () => {
    const failed = createResource({ key: "failed", full: "", preview: "" });
    const { stage } = renderPager([GALLERY[0]!, { src: "", resource: failed.resource }], 1);
    expect(slideImage("current")).toBeNull();

    swipe(stage, 100, 300, { start: 1000, moveAt: 1500, releaseAt: 1600 });
    endTrackTransition();
    expect(counter()).toBe("1 / 2");
  });
});

describe("lightbox pager at a zoomed edge", () => {
  const zoomReadout = () =>
    document.querySelector(".poracode-image-lightbox__zoom-value")?.textContent;

  /** Image translation in px, read from the stage image's own transform. */
  function imageTranslateX(image: HTMLElement): number {
    return Number(/translate3d\((-?[\d.]+)px/.exec(image.style.transform)?.[1]);
  }

  /** Opens the gallery zoomed to 1.5x: a 400px image against a 400px stage pans 100px each way. */
  function renderZoomed(initialIndex: number) {
    const view = renderPager(GALLERY, initialIndex);
    const image = slideImage("current")!;
    Object.defineProperty(image, "clientWidth", { value: WIDTH, configurable: true });
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(zoomReadout()).toBe("150%");
    return { ...view, image };
  }

  it("pages to the next image on an outward drag that starts at the right edge", () => {
    const { stage, image } = renderZoomed(0);
    // Pan to the right edge first: from the middle, the same drag pans.
    touch(stage, "pointerDown", 300, 1000, 1);
    touch(stage, "pointerMove", 100, 1100, 1);
    touch(stage, "pointerUp", 100, 1200, 1);
    expect(imageTranslateX(image)).toBe(-100);
    expect(trackOffset()).toBe(0);

    touch(stage, "pointerDown", 300, 2000, 2);
    touch(stage, "pointerMove", 250, 2100, 2);
    // The gesture is a swipe for good: the track follows, the image does not pan.
    expect(trackOffset()).toBe(-50);
    touch(stage, "pointerMove", 120, 2200, 2);
    expect(trackOffset()).toBe(-180);
    expect(imageTranslateX(image)).toBe(-100);
    touch(stage, "pointerUp", 120, 2300, 2);

    expect(trackOffset()).toBe(-(WIDTH + GAP));
    endTrackTransition();
    expect(counter()).toBe("2 / 3");
    // The old page's zoom resets with the key change.
    expect(zoomReadout()).toBe("100%");
    expect(slideImage("current")).toHaveAttribute("alt", "second.png");
  });

  it("pages to the previous image on an outward drag that starts at the left edge", () => {
    const { stage, image } = renderZoomed(1);
    touch(stage, "pointerDown", 100, 1000, 1);
    touch(stage, "pointerMove", 300, 1100, 1);
    touch(stage, "pointerUp", 300, 1200, 1);
    expect(imageTranslateX(image)).toBe(100);

    touch(stage, "pointerDown", 100, 2000, 2);
    touch(stage, "pointerMove", 280, 2100, 2);
    expect(trackOffset()).toBe(180);
    touch(stage, "pointerUp", 280, 2200, 2);

    endTrackTransition();
    expect(counter()).toBe("1 / 3");
  });

  it("pans on an inward drag at the edge, and on any drag that starts away from it", () => {
    const { stage, image } = renderZoomed(0);
    touch(stage, "pointerDown", 300, 1000, 1);
    touch(stage, "pointerMove", 100, 1100, 1);
    touch(stage, "pointerUp", 100, 1200, 1);
    expect(imageTranslateX(image)).toBe(-100);

    // Inward (to the right) at the right edge pans the image back.
    touch(stage, "pointerDown", 200, 2000, 2);
    touch(stage, "pointerMove", 250, 2100, 2);
    touch(stage, "pointerUp", 250, 2200, 2);
    expect(imageTranslateX(image)).toBe(-50);
    expect(trackOffset()).toBe(0);
    expect(counter()).toBe("1 / 3");

    // Now away from both edges: even a long leftward drag pans rather than pages.
    touch(stage, "pointerDown", 300, 3000, 3);
    touch(stage, "pointerMove", 280, 3100, 3);
    expect(trackOffset()).toBe(0);
    expect(imageTranslateX(image)).toBe(-70);
    touch(stage, "pointerUp", 280, 3200, 3);
    expect(counter()).toBe("1 / 3");
  });

  it("keeps panning for the whole gesture when its first locked movement is vertical", () => {
    const { stage, image } = renderZoomed(0);
    touch(stage, "pointerDown", 300, 1000, 1);
    touch(stage, "pointerMove", 100, 1100, 1);
    touch(stage, "pointerUp", 100, 1200, 1);
    expect(imageTranslateX(image)).toBe(-100);

    // At the edge, but the first movement past the lock distance is mostly vertical.
    touch(stage, "pointerDown", 300, 2000, 2, 200);
    touch(stage, "pointerMove", 296, 2050, 2, 160);
    touch(stage, "pointerMove", 150, 2100, 2, 160);
    touch(stage, "pointerUp", 150, 2200, 2, 160);

    expect(trackOffset()).toBe(0);
    expect(counter()).toBe("1 / 3");
  });
});

describe("lightbox navigation stops at the ends", () => {
  it("disables previous at the first image and next at the last", () => {
    renderPager(GALLERY, 0);
    const previous = screen.getByRole("button", { name: "Previous image" });
    const next = screen.getByRole("button", { name: "Next image" });
    expect(previous).toBeDisabled();
    expect(next).toBeEnabled();

    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(counter()).toBe("1 / 3");
    fireEvent.click(previous);
    expect(counter()).toBe("1 / 3");

    // Buttons switch instantly: nothing animates.
    fireEvent.click(next);
    expect(counter()).toBe("2 / 3");
    expect(track().style.transition).toBe("");
    expect(trackOffset()).toBe(0);
    fireEvent.click(next);
    expect(counter()).toBe("3 / 3");

    expect(next).toBeDisabled();
    expect(previous).toBeEnabled();
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(counter()).toBe("3 / 3");
    fireEvent.click(next);
    expect(counter()).toBe("3 / 3");

    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(counter()).toBe("2 / 3");
  });

  it("switches by thumbnail without animating", () => {
    renderPager(GALLERY, 0);
    fireEvent.click(screen.getByRole("button", { name: "Open image 3 of 3" }));
    expect(counter()).toBe("3 / 3");
    expect(track().style.transition).toBe("");
    expect(slideImage("current")).toHaveAttribute("alt", "third.png");
  });

  it("renders a single image without a pager gesture or navigation", () => {
    const { stage } = renderPager([GALLERY[0]!], 0);
    expect(screen.queryByRole("button", { name: "Next image" })).toBeNull();
    expect(document.querySelectorAll("[data-slide]")).toHaveLength(1);
    touch(stage, "pointerDown", 300, 1000);
    touch(stage, "pointerMove", 100, 1500);
    expect(trackOffset()).toBe(0);
  });

  it("dismisses on a click that lands on an empty slide", () => {
    const { onClose } = renderPager(GALLERY, 0);
    fireEvent.click(document.querySelector("[data-slide='current']")!);
    expect(onClose).toHaveBeenCalledOnce();
  });
});

type Resource = NonNullable<LightboxImage["resource"]>;

function createResource(initial: { key: string; full?: string; preview?: string }) {
  let full = initial.full ?? "";
  let preview = initial.preview ?? "";
  const previewListeners = new Set<() => void>();
  const request = vi.fn<Resource["request"]>();
  const subscribe = vi.fn<Resource["subscribe"]>(() => () => undefined);
  const requestPreview = vi.fn<NonNullable<Resource["requestPreview"]>>();
  const subscribePreview = vi.fn<NonNullable<Resource["subscribePreview"]>>((listener) => {
    previewListeners.add(listener);
    return () => {
      previewListeners.delete(listener);
    };
  });
  const resource: Resource = {
    key: initial.key,
    subscribe,
    getSnapshot: () => full,
    request,
    getPreviewSnapshot: () => preview,
    subscribePreview,
    requestPreview,
  };
  return {
    resource,
    request,
    subscribe,
    requestPreview,
    subscribePreview,
    setFull(next: string) {
      full = next;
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
  vi.stubGlobal(
    "Image",
    class {
      src = "";
      decode = () => decoded.promise;
    },
  );
  return decoded;
}

describe("lightbox neighbor slides", () => {
  it("paint the card and prefetch it without ever requesting the original", () => {
    deferredDecode();
    const next = createResource({ key: "next", full: "", preview: "" });
    renderPager([GALLERY[0]!, { src: "", resource: next.resource, alt: "next.png" }], 0);

    // No card yet: the neighbor is an empty slide and asks for its card at prefetch priority.
    expect(slideImage("next")).toBeNull();
    expect(next.requestPreview).toHaveBeenCalledWith("prefetch");
    expect(next.subscribePreview).toHaveBeenCalledWith(expect.any(Function), "prefetch");

    next.setPreview("blob:card-next");
    expect(slideImage("next")).toHaveAttribute("src", "blob:card-next");
    expect(slideImage("next")).toHaveAttribute("alt", "");
    expect(slideImage("next")!.closest("[data-slide]")).toHaveAttribute("aria-hidden", "true");

    // The original is fetched for the open image only.
    expect(next.request).not.toHaveBeenCalled();
    expect(next.subscribe).not.toHaveBeenCalled();
  });

  it("paint the opener's preview without touching the resource's original", () => {
    deferredDecode();
    const next = createResource({ key: "next", full: "blob:full-next", preview: "" });
    renderPager(
      [GALLERY[0]!, { src: "", previewSrc: "blob:opener-card", resource: next.resource }],
      0,
    );
    // A resolved but never decoded original is not painted for a neighbor.
    expect(next.request).not.toHaveBeenCalled();
    expect(slideImage("next")).toBeNull();
  });

  it("paint an original that was decoded earlier", async () => {
    const decoded = deferredDecode();
    const first = createResource({ key: "first", full: "blob:full-first", preview: "blob:card" });
    renderPager([{ src: "", resource: first.resource, alt: "first.png" }, GALLERY[1]!], 0);
    expect(slideImage("current")).toHaveAttribute("src", "blob:card");
    await act(async () => decoded.resolve());
    expect(slideImage("current")).toHaveAttribute("src", "blob:full-first");

    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(slideImage("previous")).toHaveAttribute("src", "blob:full-first");
  });

  it("paint a plain image's source", () => {
    renderPager(GALLERY, 0);
    expect(slideImage("next")).toHaveAttribute("src", "data:image/png;base64,BBB");
    expect(slideImage("previous")).toBeNull();
  });

  it("paint a plain image's preview rather than its source", () => {
    renderPager(
      [
        GALLERY[0]!,
        { src: "data:image/png;base64,FULL", previewSrc: "blob:thumb", alt: "second.png" },
      ],
      0,
    );
    expect(slideImage("next")).toHaveAttribute("src", "blob:thumb");
  });

  it("paint the card when it is the original itself, so a small image's neighbor is never blank", () => {
    deferredDecode();
    // Refs of 128 KiB or less share one coordinate: the card URL is the original URL.
    const next = createResource({ key: "next", full: "blob:shared", preview: "blob:shared" });
    renderPager([GALLERY[0]!, { src: "", resource: next.resource, alt: "next.png" }], 0);

    expect(slideImage("next")).toHaveAttribute("src", "blob:shared");
    // Painting it needs no request, and the original is still the open image's alone.
    expect(next.requestPreview).not.toHaveBeenCalled();
    expect(next.request).not.toHaveBeenCalled();
    expect(next.subscribe).not.toHaveBeenCalled();
  });

  it("keep asking for a small neighbor's coordinate at prefetch priority until it paints", () => {
    deferredDecode();
    const next = createResource({ key: "next", full: "", preview: "" });
    renderPager([GALLERY[0]!, { src: "", resource: next.resource, alt: "next.png" }], 0);
    expect(slideImage("next")).toBeNull();
    expect(next.requestPreview).toHaveBeenCalledWith("prefetch");

    next.setPreview("blob:shared");
    expect(slideImage("next")).toHaveAttribute("src", "blob:shared");
  });

  it("paint a video's preview, or stay empty without one", () => {
    renderPager(
      [
        GALLERY[0]!,
        { kind: "video", src: "https://example.test/a.mp4", previewSrc: "blob:poster" },
        { kind: "video", src: "https://example.test/b.mp4" },
      ],
      0,
    );
    expect(slideImage("next")).toHaveAttribute("src", "blob:poster");
    fireEvent.keyDown(window, { key: "ArrowRight" });
    // A video stage has no neighbors, and its player owns the stage.
    expect(document.querySelectorAll("[data-slide]")).toHaveLength(1);
    expect(document.querySelector("video")).toHaveAttribute("src", "https://example.test/a.mp4");
  });
});

describe("lightbox drag stays out of React", () => {
  /** Calls the slides made, as opposed to the thumbnail strip's own tile subscriptions. */
  function slideCalls(spy: { mock: { calls: unknown[][] } }) {
    return spy.mock.calls.filter(([, priority]) => priority === "focus" || priority === "prefetch")
      .length;
  }

  function renderResourcePager(onRender: ProfilerOnRenderCallback) {
    deferredDecode();
    const current = createResource({ key: "current", full: "", preview: "" });
    const next = createResource({ key: "next", full: "", preview: "blob:card-next" });
    const view = renderPager(
      [
        { src: "", resource: current.resource, alt: "current.png" },
        { src: "", resource: next.resource, alt: "next.png" },
      ],
      0,
      onRender,
    );
    return { ...view, current, next };
  }

  function snapshot(
    onRender: ReturnType<typeof vi.fn>,
    current: ReturnType<typeof createResource>,
    next: ReturnType<typeof createResource>,
  ) {
    return {
      renders: onRender.mock.calls.length,
      currentRequest: current.request.mock.calls.length,
      currentRequestPreview: current.requestPreview.mock.calls.length,
      currentSubscribe: current.subscribe.mock.calls.length,
      currentSubscribePreview: slideCalls(current.subscribePreview),
      nextRequest: next.request.mock.calls.length,
      nextRequestPreview: next.requestPreview.mock.calls.length,
      nextSubscribe: next.subscribe.mock.calls.length,
      nextSubscribePreview: slideCalls(next.subscribePreview),
    };
  }

  it("moves the track on every pointer move without rendering, requesting or subscribing", () => {
    const onRender = vi.fn<ProfilerOnRenderCallback>();
    const { stage, current, next } = renderResourcePager(onRender);
    expect(current.request).toHaveBeenCalled();

    touch(stage, "pointerDown", 300, 1000);
    // The first move past the lock distance enters the dragging phase: one render.
    touch(stage, "pointerMove", 280, 1100);
    expect(trackOffset()).toBe(-20);
    const before = snapshot(onRender, current, next);

    for (const [i, x] of [270, 250, 230, 200, 160].entries()) {
      touch(stage, "pointerMove", x, 1200 + i * 50);
    }

    expect(trackOffset()).toBe(-140);
    expect(snapshot(onRender, current, next)).toEqual(before);
  });

  it("settles through the same direct writes, rendering only at the phase changes", () => {
    const onRender = vi.fn<ProfilerOnRenderCallback>();
    const { stage, current, next } = renderResourcePager(onRender);
    touch(stage, "pointerDown", 300, 1000);
    touch(stage, "pointerMove", 280, 1100);
    touch(stage, "pointerMove", 100, 1500);
    const beforeRelease = snapshot(onRender, current, next);

    touch(stage, "pointerUp", 100, 1600);
    expect(trackOffset()).toBe(-(WIDTH + GAP));
    // Release renders once for the settling phase; it requests and subscribes to nothing.
    expect(onRender.mock.calls.length).toBeLessThanOrEqual(beforeRelease.renders + 2);
    expect({ ...snapshot(onRender, current, next), renders: 0 }).toEqual({
      ...beforeRelease,
      renders: 0,
    });
  });

  it("does not resubscribe or re-request when a render changes no resource", () => {
    const onRender = vi.fn<ProfilerOnRenderCallback>();
    const { stage, current, next } = renderResourcePager(onRender);
    const before = snapshot(onRender, current, next);

    // A tap renders the lightbox (pointer interaction state) but touches no resource.
    touch(stage, "pointerDown", 300, 1000);
    touch(stage, "pointerUp", 300, 1050);

    const after = snapshot(onRender, current, next);
    expect(after.renders).toBeGreaterThan(before.renders);
    expect({ ...after, renders: 0 }).toEqual({ ...before, renders: 0 });
  });

  it("still asks again when a notification lapses a failure's retry window", () => {
    const onRender = vi.fn<ProfilerOnRenderCallback>();
    const { current } = renderResourcePager(onRender);
    const requested = current.request.mock.calls.length;
    expect(requested).toBeGreaterThan(0);

    // The open image's card URL stays "" on both sides of the notification, so
    // no snapshot changes; only the notification itself makes the slide ask again.
    current.setPreview("");
    expect(current.request.mock.calls.length).toBe(requested + 1);
  });
});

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

describe("lightbox pager under reduced motion", () => {
  it("navigates on release without waiting for a transition, still tracking the finger", () => {
    stubReducedMotion();
    const { stage } = renderPager(GALLERY, 0);
    const neighbor = slideImage("next");

    touch(stage, "pointerDown", 300, 1000);
    touch(stage, "pointerMove", 180, 1600);
    expect(trackOffset()).toBe(-120);
    touch(stage, "pointerUp", 180, 1700);

    expect(counter()).toBe("2 / 3");
    expect(track().style.transform).toBe("");
    expect(track().style.transition).toBe("");
    expect(slideImage("current")).toBe(neighbor);
  });

  it("returns the track to rest when a fast drag and its release land in one commit", () => {
    stubReducedMotion();
    const { stage } = renderPager(GALLERY, 0);
    const neighbor = slideImage("next");

    // One batch: the phase never leaves `idle` as far as React can see.
    act(() => {
      touch(stage, "pointerDown", 300, 1000);
      touch(stage, "pointerMove", 180, 1030);
      touch(stage, "pointerUp", 180, 1035);
    });

    expect(counter()).toBe("2 / 3");
    expect(track().style.transform).toBe("");
    expect(track().style.transition).toBe("");
    expect(track().className).not.toContain("--active");
    expect(slideImage("current")).toBe(neighbor);
  });

  it("snaps back at once", () => {
    stubReducedMotion();
    const { stage } = renderPager(GALLERY, 1);
    swipe(stage, 300, 260, { start: 1000, moveAt: 1500, releaseAt: 1600 });
    expect(counter()).toBe("2 / 3");
    expect(track().style.transform).toBe("");
    expect(track().style.transition).toBe("");
  });
});

describe("lightbox focus", () => {
  it("focuses the close button, traps Tab, and restores focus on close", () => {
    const opener = document.createElement("button");
    opener.textContent = "open";
    document.body.append(opener);
    opener.focus();
    expect(opener).toHaveFocus();

    const { view } = renderPager(GALLERY, 0);
    const close = screen.getByRole("button", { name: "Close preview" });
    expect(close).toHaveFocus();

    const dialog = screen.getByRole("dialog");
    const focusable = [...dialog.querySelectorAll<HTMLElement>("button:not(:disabled)")];
    const first = focusable[0]!;
    const last = focusable[focusable.length - 1]!;
    expect(first).toBe(close);
    expect(last).toBe(screen.getByRole("button", { name: "Open image 3 of 3" }));

    // Past the last control wraps to the first, and before the first wraps to the last.
    last.focus();
    expect(fireEvent.keyDown(window, { key: "Tab" })).toBe(false);
    expect(first).toHaveFocus();
    expect(fireEvent.keyDown(window, { key: "Tab", shiftKey: true })).toBe(false);
    expect(last).toHaveFocus();

    // Inside the dialog the browser moves focus itself.
    focusable[2]!.focus();
    expect(fireEvent.keyDown(window, { key: "Tab" })).toBe(true);
    expect(fireEvent.keyDown(window, { key: "Tab", shiftKey: true })).toBe(true);
    expect(focusable[2]).toHaveFocus();

    // Focus that escaped the dialog returns to it.
    opener.focus();
    expect(fireEvent.keyDown(window, { key: "Tab" })).toBe(false);
    expect(first).toHaveFocus();
    opener.focus();
    expect(fireEvent.keyDown(window, { key: "Tab", shiftKey: true })).toBe(false);
    expect(last).toHaveFocus();

    view.unmount();
    expect(opener).toHaveFocus();
    opener.remove();
  });

  it("keeps Tab inside when the focused control became disabled", () => {
    renderPager(GALLERY, 1);
    const previous = screen.getByRole("button", { name: "Previous image" });
    previous.focus();
    fireEvent.click(previous);
    expect(previous).toBeDisabled();
    expect(fireEvent.keyDown(window, { key: "Tab", shiftKey: true })).toBe(false);
    expect(screen.getByRole("button", { name: "Open image 3 of 3" })).toHaveFocus();
  });
});

describe("lightbox original status", () => {
  const status = () => document.querySelector(".poracode-image-lightbox__status");

  it("reads Loading full resolution… while the card paints ahead of the original", async () => {
    const decoded = deferredDecode();
    const fake = createResource({ key: "big", full: "blob:full", preview: "blob:card" });
    renderPager([{ src: "", resource: fake.resource, alt: "big.png" }], 0);

    // The card has no size yet, so the stage image is hidden — the status shows anyway.
    expect(slideImage("current")!.style.visibility).toBe("hidden");
    expect(screen.getByText("Loading full resolution…")).toHaveAttribute("aria-live", "polite");
    expect(status()).not.toBeNull();
    expect(screen.queryByText("Full resolution unavailable")).toBeNull();

    await act(async () => decoded.resolve());
    expect(slideImage("current")).toHaveAttribute("src", "blob:full");
    expect(status()).toBeNull();
  });

  it("reads Full resolution unavailable after a decode failure and keeps the card", async () => {
    const decoded = deferredDecode();
    const fake = createResource({ key: "big", full: "blob:full", preview: "blob:card" });
    renderPager([{ src: "", resource: fake.resource, alt: "big.png" }], 0);
    expect(screen.getByText("Loading full resolution…")).toBeInTheDocument();

    await act(async () => decoded.reject(new Error("invalid image")));
    expect(screen.getByText("Full resolution unavailable")).toHaveAttribute("aria-live", "polite");
    expect(screen.queryByText("Loading full resolution…")).toBeNull();
    expect(slideImage("current")).toHaveAttribute("src", "blob:card");
  });

  it("reads Full resolution unavailable when the painted original errors", () => {
    deferredDecode();
    const fake = createResource({ key: "big", full: "blob:full", preview: "" });
    renderPager([{ src: "", resource: fake.resource, alt: "big.png" }], 0);
    expect(status()).toBeNull();

    fireEvent.error(slideImage("current")!);
    expect(screen.getByText("Full resolution unavailable")).toBeInTheDocument();
  });

  it("shows no status for a plain image or while only a Loading… stage waits", () => {
    renderPager(GALLERY, 0);
    expect(status()).toBeNull();
  });
});
