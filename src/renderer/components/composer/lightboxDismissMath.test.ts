import { describe, expect, it } from "vitest";
import {
  DISMISS_CLOSE_EASING,
  DISMISS_CLOSE_MS,
  DISMISS_SNAP_BACK_EASING,
  DISMISS_SNAP_BACK_MS,
  dismissOffset,
  dismissProgress,
  dismissVisuals,
  isDismissPointerType,
  isVerticalDrag,
  shouldCommitDismiss,
} from "./lightboxDismissMath";

describe("dismiss animation constants", () => {
  it("matches the shared spec", () => {
    expect(DISMISS_CLOSE_MS).toBe(200);
    expect(DISMISS_CLOSE_EASING).toBe("cubic-bezier(0.22, 0.61, 0.36, 1)");
    expect(DISMISS_SNAP_BACK_MS).toBe(220);
    expect(DISMISS_SNAP_BACK_EASING).toBe("cubic-bezier(0.25, 1, 0.5, 1)");
  });
});

describe("isDismissPointerType", () => {
  it("accepts a finger and a pen but never a mouse", () => {
    expect(isDismissPointerType("touch")).toBe(true);
    expect(isDismissPointerType("pen")).toBe(true);
    expect(isDismissPointerType("mouse")).toBe(false);
    expect(isDismissPointerType("")).toBe(false);
  });
});

describe("isVerticalDrag", () => {
  it("claims only a drag that is strictly more vertical than horizontal", () => {
    expect(isVerticalDrag(3, 12)).toBe(true);
    expect(isVerticalDrag(-3, -12)).toBe(true);
    expect(isVerticalDrag(12, 3)).toBe(false);
    // A tie stays with the horizontal pager.
    expect(isVerticalDrag(8, 8)).toBe(false);
    expect(isVerticalDrag(-8, 8)).toBe(false);
    expect(isVerticalDrag(0, 0)).toBe(false);
  });
});

describe("dismissOffset", () => {
  it("follows the finger one to one downward", () => {
    expect(dismissOffset(0)).toBe(0);
    expect(dismissOffset(1)).toBe(1);
    expect(dismissOffset(240)).toBe(240);
    expect(dismissOffset(5000)).toBe(5000);
  });

  it("stretches a quarter as far upward", () => {
    expect(dismissOffset(-1)).toBe(-0.25);
    expect(dismissOffset(-100)).toBe(-25);
    expect(dismissOffset(-192)).toBe(-48);
  });

  it("caps the upward stretch at 48px", () => {
    expect(dismissOffset(-193)).toBe(-48);
    expect(dismissOffset(-1000)).toBe(-48);
    expect(dismissOffset(-1e9)).toBe(-48);
  });

  it("treats unreadable input as no drag", () => {
    expect(dismissOffset(Number.NaN)).toBe(0);
    expect(dismissOffset(Number.POSITIVE_INFINITY)).toBe(0);
    expect(dismissOffset(Number.NEGATIVE_INFINITY)).toBe(0);
  });
});

describe("dismissProgress", () => {
  it("reaches 1 after half the viewport height", () => {
    expect(dismissProgress(0, 800)).toBe(0);
    expect(dismissProgress(100, 800)).toBe(0.25);
    expect(dismissProgress(200, 800)).toBe(0.5);
    expect(dismissProgress(400, 800)).toBe(1);
  });

  it("clamps to the 0 to 1 range", () => {
    expect(dismissProgress(401, 800)).toBe(1);
    expect(dismissProgress(10_000, 800)).toBe(1);
    // An upward stretch is no progress.
    expect(dismissProgress(-48, 800)).toBe(0);
  });

  it("is zero without a measurable height or offset", () => {
    expect(dismissProgress(100, 0)).toBe(0);
    expect(dismissProgress(100, -5)).toBe(0);
    expect(dismissProgress(100, Number.NaN)).toBe(0);
    expect(dismissProgress(Number.NaN, 800)).toBe(0);
  });
});

describe("dismissVisuals", () => {
  it("is the resting look at progress 0", () => {
    expect(dismissVisuals(0)).toEqual({ scale: 1, backdropOpacity: 1, chromeOpacity: 1 });
  });

  it("shrinks 7.5%, fades the backdrop 35% and drops the chrome to nothing at 0.5", () => {
    const visuals = dismissVisuals(0.5);
    expect(visuals.scale).toBeCloseTo(0.925, 10);
    expect(visuals.backdropOpacity).toBeCloseTo(0.65, 10);
    expect(visuals.chromeOpacity).toBe(0);
  });

  it("shrinks 15% and leaves 30% of the backdrop at progress 1", () => {
    const visuals = dismissVisuals(1);
    expect(visuals.scale).toBeCloseTo(0.85, 10);
    expect(visuals.backdropOpacity).toBeCloseTo(0.3, 10);
    expect(visuals.chromeOpacity).toBe(0);
  });

  it("fades the chrome three times as fast as progress, reaching 0 at a third", () => {
    expect(dismissVisuals(0.1).chromeOpacity).toBeCloseTo(0.7, 10);
    expect(dismissVisuals(1 / 3).chromeOpacity).toBeCloseTo(0, 10);
    expect(dismissVisuals(0.34).chromeOpacity).toBe(0);
  });

  it("clamps progress outside 0 to 1", () => {
    expect(dismissVisuals(-1)).toEqual(dismissVisuals(0));
    expect(dismissVisuals(2)).toEqual(dismissVisuals(1));
  });
});

describe("shouldCommitDismiss", () => {
  const height = 800;

  it("commits at exactly 15% of the height, with no speed", () => {
    expect(shouldCommitDismiss(120, 0, height)).toBe(true);
    expect(shouldCommitDismiss(119.99, 0, height)).toBe(false);
    expect(shouldCommitDismiss(500, 0, height)).toBe(true);
  });

  it("commits a flick of at least 0.5 px/ms from 24px", () => {
    expect(shouldCommitDismiss(24, 0.5, height)).toBe(true);
    expect(shouldCommitDismiss(40, 2, height)).toBe(true);
  });

  it("does not commit a flick that is too short or too slow", () => {
    expect(shouldCommitDismiss(23, 0.5, height)).toBe(false);
    expect(shouldCommitDismiss(23.99, 5, height)).toBe(false);
    expect(shouldCommitDismiss(24, 0.49, height)).toBe(false);
    expect(shouldCommitDismiss(60, 0, height)).toBe(false);
  });

  it("never commits an upward or upward-flung release", () => {
    expect(shouldCommitDismiss(-48, 3, height)).toBe(false);
    expect(shouldCommitDismiss(0, 3, height)).toBe(false);
    expect(shouldCommitDismiss(40, -3, height)).toBe(false);
  });

  it("does not commit without a measurable height", () => {
    expect(shouldCommitDismiss(500, 3, 0)).toBe(false);
    expect(shouldCommitDismiss(500, 3, -1)).toBe(false);
    expect(shouldCommitDismiss(500, 3, Number.NaN)).toBe(false);
  });
});
