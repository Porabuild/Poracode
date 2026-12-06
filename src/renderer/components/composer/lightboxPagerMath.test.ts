import { describe, expect, it } from "vitest";
import {
  PAGER_GAP_PX,
  commitDurationMs,
  dragOffset,
  inverseRubberBandOffset,
  parseTranslateX,
  recordVelocitySample,
  releaseVelocity,
  rubberBandOffset,
  shouldCommitSwipe,
  type VelocitySample,
} from "./lightboxPagerMath";
import { lightboxSlideKeys } from "./lightboxTypes";

describe("rubberBandOffset", () => {
  it("follows the finger at first and always trails it", () => {
    expect(rubberBandOffset(0, 400)).toBe(0);
    expect(rubberBandOffset(200, 400)).toBeCloseTo(86.27, 1);
    expect(rubberBandOffset(-200, 400)).toBeCloseTo(-86.27, 1);
    expect(rubberBandOffset(40, 400)).toBeLessThan(40);
    expect(rubberBandOffset(10_000, 400)).toBeLessThan(400);
  });

  it("does not move without a measurable width", () => {
    expect(rubberBandOffset(100, 0)).toBe(0);
  });
});

describe("inverseRubberBandOffset", () => {
  it("recovers the drag behind every reachable displayed offset", () => {
    for (const width of [320, 400, 1024]) {
      for (let step = 0; step < 100; step += 1) {
        const shown = (width * step) / 100;
        expect(rubberBandOffset(inverseRubberBandOffset(shown, width), width)).toBeCloseTo(
          shown,
          6,
        );
        expect(rubberBandOffset(inverseRubberBandOffset(-shown, width), width)).toBeCloseTo(
          -shown,
          6,
        );
      }
    }
  });

  it("is the inverse the other way round too, with the sign of the offset", () => {
    for (const dx of [1, 10, 200, 5000, -1, -10, -200, -5000]) {
      expect(inverseRubberBandOffset(rubberBandOffset(dx, 400), 400)).toBeCloseTo(dx, 4);
    }
    expect(inverseRubberBandOffset(0, 400)).toBe(0);
  });

  it("stays finite at and past the band's limit, and has no inverse without a width", () => {
    expect(Number.isFinite(inverseRubberBandOffset(400, 400))).toBe(true);
    expect(Number.isFinite(inverseRubberBandOffset(-900, 400))).toBe(true);
    expect(inverseRubberBandOffset(50, 0)).toBe(0);
  });
});

describe("dragOffset", () => {
  it("follows the finger up to the neighbor's resting position when one exists", () => {
    expect(dragOffset(-100, 400, true)).toBe(-100);
    expect(dragOffset(-5000, 400, true)).toBe(-(400 + PAGER_GAP_PX));
    expect(dragOffset(5000, 400, true)).toBe(400 + PAGER_GAP_PX);
  });

  it("rubber-bands when nothing lies in the drag direction", () => {
    expect(dragOffset(200, 400, false)).toBe(rubberBandOffset(200, 400));
  });
});

describe("shouldCommitSwipe", () => {
  it("commits from a quarter of the width", () => {
    expect(shouldCommitSwipe(-100, 0, 400)).toBe(true);
    expect(shouldCommitSwipe(99, 0, 400)).toBe(false);
  });

  it("commits a flick only when it is fast, long enough and agrees with the drag", () => {
    expect(shouldCommitSwipe(-20, -0.5, 400)).toBe(true);
    expect(shouldCommitSwipe(-20, -0.44, 400)).toBe(false);
    expect(shouldCommitSwipe(-15, -2, 400)).toBe(false);
    expect(shouldCommitSwipe(-20, 0.9, 400)).toBe(false);
  });

  it("never commits without a measurable width", () => {
    expect(shouldCommitSwipe(-500, -3, 0)).toBe(false);
  });
});

describe("commitDurationMs", () => {
  it("scales with distance over speed and clamps to 160–320 ms", () => {
    expect(commitDurationMs(300, 0.3)).toBe(250);
    expect(commitDurationMs(100, 5)).toBe(160);
    expect(commitDurationMs(416, 0)).toBe(320);
    expect(commitDurationMs(396, -0.667)).toBe(320);
  });
});

describe("releaseVelocity", () => {
  it("measures over the samples of the last 100 ms", () => {
    const samples: VelocitySample[] = [
      { t: 1000, x: 300 },
      { t: 1060, x: 280 },
    ];
    expect(releaseVelocity(samples, 1100, 260)).toBeCloseTo(-0.4, 5);
  });

  it("ignores samples older than the window", () => {
    const samples: VelocitySample[] = [
      { t: 1000, x: 300 },
      { t: 1500, x: 200 },
    ];
    expect(releaseVelocity(samples, 1580, 200)).toBe(0);
  });

  it("has no velocity from a single sample or a zero time span", () => {
    expect(releaseVelocity([], 1000, 100)).toBe(0);
    expect(releaseVelocity([{ t: 1000, x: 300 }], 1000, 100)).toBe(0);
  });
});

describe("recordVelocitySample", () => {
  it("drops samples that can no longer count but keeps the newest", () => {
    const samples: VelocitySample[] = [];
    recordVelocitySample(samples, 1000, 10);
    recordVelocitySample(samples, 1050, 20);
    recordVelocitySample(samples, 1200, 30);
    expect(samples).toEqual([{ t: 1200, x: 30 }]);
  });
});

describe("lightboxSlideKeys", () => {
  it("keys each entry by its stable identity and numbers repeats by occurrence", () => {
    const keys = lightboxSlideKeys([
      { src: "a" },
      { src: "b", previewSrc: "card-b" },
      { src: "a" },
      {
        src: "c",
        resource: {
          key: "r",
          subscribe: () => () => undefined,
          getSnapshot: () => "",
          request: () => undefined,
        },
      },
      { src: "a" },
    ]);
    expect(keys).toEqual(["0:a", "0:card-b", "1:a", "0:r", "2:a"]);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("keeps identities that look like another entry's suffixed key distinct and stable", () => {
    const keys = lightboxSlideKeys([{ src: "a" }, { src: "a" }, { src: "a#1" }]);
    expect(keys).toEqual(["0:a", "1:a", "0:a#1"]);
    expect(new Set(keys).size).toBe(3);
    // The same gallery always yields the same keys; a longer one only appends.
    expect(lightboxSlideKeys([{ src: "a" }, { src: "a" }, { src: "a#1" }])).toEqual(keys);
    expect(lightboxSlideKeys([{ src: "a" }, { src: "a" }, { src: "a#1" }, { src: "a" }])).toEqual([
      ...keys,
      "2:a",
    ]);
  });
});

describe("parseTranslateX", () => {
  it("reads a computed matrix, a matrix3d and an authored translation", () => {
    expect(parseTranslateX("matrix(1, 0, 0, 1, -250.5, 0)")).toBe(-250.5);
    expect(parseTranslateX("matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 123, 0, 0, 1)")).toBe(123);
    expect(parseTranslateX("translate3d(-100px, 0px, 0px)")).toBe(-100);
    expect(parseTranslateX("translateX(42px)")).toBe(42);
  });

  it("treats none, empty and unreadable values as no translation", () => {
    expect(parseTranslateX("none")).toBe(0);
    expect(parseTranslateX("")).toBe(0);
    expect(parseTranslateX("rotate(10deg)")).toBe(0);
    expect(parseTranslateX("matrix(1, 0, 0, 1)")).toBe(0);
    expect(parseTranslateX("matrix(a, b, c, d, e, f)")).toBe(0);
  });
});
