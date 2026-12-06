import { describe, expect, it } from "vitest";
import {
  ABSOLUTE_MAX_SCALE,
  BASE_MAX_SCALE,
  NATIVE_DETAIL_FACTOR,
  lightboxMaxScale,
} from "./useImageLightboxZoom";

describe("lightboxMaxScale", () => {
  it("keeps the base ceiling for images with no more detail than the fitted size", () => {
    expect(lightboxMaxScale(400, 300, 400, 300)).toBe(BASE_MAX_SCALE);
    expect(lightboxMaxScale(800, 600, 1000, 750)).toBe(BASE_MAX_SCALE);
    // 2 * 1.5 = 3 is below the base ceiling.
    expect(lightboxMaxScale(1500, 1000, 1000, 667)).toBe(BASE_MAX_SCALE);
  });

  it("lets one image pixel span two CSS pixels at the ceiling", () => {
    expect(lightboxMaxScale(8000, 4000, 1000, 500)).toBe(16);
    expect(lightboxMaxScale(8000, 4000, 1000, 500)).toBe(NATIVE_DETAIL_FACTOR * (8000 / 1000));
  });

  it("uses the axis with the most detail", () => {
    expect(lightboxMaxScale(4000, 8000, 500, 1000)).toBe(16);
    expect(lightboxMaxScale(2000, 8000, 1000, 1000)).toBe(16);
  });

  it("never exceeds the absolute ceiling", () => {
    expect(lightboxMaxScale(100_000, 50_000, 1000, 500)).toBe(ABSOLUTE_MAX_SCALE);
    expect(ABSOLUTE_MAX_SCALE).toBe(32);
  });

  it.each([
    ["zero natural size", 0, 0, 1000, 500],
    ["zero layout size", 8000, 4000, 0, 0],
    ["one zero layout axis", 8000, 4000, 1000, 0],
    ["NaN natural size", Number.NaN, 4000, 1000, 500],
    ["infinite layout size", 8000, 4000, Number.POSITIVE_INFINITY, 500],
    ["negative size", 8000, -4000, 1000, 500],
  ])("falls back to the base ceiling for %s", (_name, nw, nh, lw, lh) => {
    expect(lightboxMaxScale(nw, nh, lw, lh)).toBe(BASE_MAX_SCALE);
  });
});
