import { describe, expect, it } from "vitest";
import { isCursorSemverSupportedForHooks, parseCursorVersionLine } from "./detection";

describe("parseCursorVersionLine", () => {
  it('parseCursorVersionLine maps "1.7.0"', () => {
    expect(parseCursorVersionLine("1.7.0")).toEqual([1, 7, 0]);
  });

  it('parseCursorVersionLine maps "cursor-agent 1.7.2"', () => {
    expect(parseCursorVersionLine("cursor-agent 1.7.2")).toEqual([1, 7, 2]);
  });

  it('parseCursorVersionLine maps "Cursor CLI v2.0.10\\n"', () => {
    expect(parseCursorVersionLine("Cursor CLI v2.0.10\n")).toEqual([2, 0, 10]);
  });

  it('parseCursorVersionLine maps "\\u001b[32m1.8.3\\u001b[0m"', () => {
    expect(parseCursorVersionLine("[32m1.8.3[0m")).toEqual([1, 8, 3]);
  });

  it("returns null for empty version output", () => {
    expect(parseCursorVersionLine("")).toBeNull();
  });

  it("returns null for output without a version", () => {
    expect(parseCursorVersionLine("not a version")).toBeNull();
  });

  it("returns null for a partial version", () => {
    expect(parseCursorVersionLine("v1.7")).toBeNull();
  });

  it('parseCursorVersionLine maps "1.7.2 then 2.3.4"', () => {
    expect(parseCursorVersionLine("1.7.2 then 2.3.4")).toEqual([1, 7, 2]);
  });
});

describe("isCursorSemverSupportedForHooks", () => {
  it("isCursorSemverSupportedForHooks maps [1,7,0]", () => {
    expect(isCursorSemverSupportedForHooks([1, 7, 0])).toBe(true);
  });

  it("isCursorSemverSupportedForHooks maps [1,7,5]", () => {
    expect(isCursorSemverSupportedForHooks([1, 7, 5])).toBe(true);
  });

  it("isCursorSemverSupportedForHooks maps [2,0,0]", () => {
    expect(isCursorSemverSupportedForHooks([2, 0, 0])).toBe(true);
  });

  it("isCursorSemverSupportedForHooks maps [1,6,999]", () => {
    expect(isCursorSemverSupportedForHooks([1, 6, 999])).toBe(false);
  });

  it("isCursorSemverSupportedForHooks maps [0,99,99]", () => {
    expect(isCursorSemverSupportedForHooks([0, 99, 99])).toBe(false);
  });

  it("returns false for null", () => {
    expect(isCursorSemverSupportedForHooks(null)).toBe(false);
  });

  it("isCursorSemverSupportedForHooks maps [1,8,0]", () => {
    expect(isCursorSemverSupportedForHooks([1, 8, 0])).toBe(true);
  });
});
