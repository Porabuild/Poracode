import { describe, expect, it } from "vitest";
import { canonicalizeEffortId, sortEffortsByCanonicalOrder } from "./effortOrder";

describe("canonicalizeEffortId", () => {
  it("maps extra-high to xhigh", () => {
    expect(canonicalizeEffortId("extra-high")).toBe("xhigh");
  });

  it("maps Extra-High to xhigh", () => {
    expect(canonicalizeEffortId("Extra-High")).toBe("xhigh");
  });

  it("maps extra_high to xhigh", () => {
    expect(canonicalizeEffortId("extra_high")).toBe("xhigh");
  });

  it("leaves canonical ids unchanged", () => {
    expect(canonicalizeEffortId("high")).toBe("high");
  });

  it("leaves off unchanged", () => {
    expect(canonicalizeEffortId("off")).toBe("off");
  });

  it("maps very-high to xhigh", () => {
    expect(canonicalizeEffortId("very-high")).toBe("xhigh");
  });

  it("trims surrounding whitespace", () => {
    expect(canonicalizeEffortId("  HIGH  ")).toBe("high");
  });

  it("an empty string", () => {
    expect(canonicalizeEffortId("")).toBe("");
  });

  it("a whitespace-only string", () => {
    expect(canonicalizeEffortId("   ")).toBe("");
  });
});

describe("sortEffortsByCanonicalOrder", () => {
  it("places disabled reasoning before explicit tiers", () => {
    expect(sortEffortsByCanonicalOrder(["low", "high", "max", "off"])).toEqual([
      "off",
      "low",
      "high",
      "max",
    ]);
  });

  it("orders a scrambled ladder weakest to strongest", () => {
    expect(sortEffortsByCanonicalOrder(["xhigh", "low", "medium", "none"])).toEqual([
      "none",
      "low",
      "medium",
      "xhigh",
    ]);
  });

  it("keeps an already canonical ladder untouched", () => {
    const efforts = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
    expect(sortEffortsByCanonicalOrder(efforts)).toEqual(efforts);
  });

  it("ranks extra-high spellings with xhigh", () => {
    expect(sortEffortsByCanonicalOrder(["max", "extra-high", "low"])).toEqual([
      "low",
      "extra-high",
      "max",
    ]);
  });

  it("appends unknown levels after the ladder in discovery order", () => {
    expect(sortEffortsByCanonicalOrder(["turbo", "high", "on", "low"])).toEqual([
      "low",
      "high",
      "turbo",
      "on",
    ]);
  });

  it("does not mutate the input", () => {
    const efforts = ["high", "low"];
    sortEffortsByCanonicalOrder(efforts);
    expect(efforts).toEqual(["high", "low"]);
  });

  it("handles an empty list", () => {
    expect(sortEffortsByCanonicalOrder([])).toEqual([]);
  });

  it("handles a single-element list", () => {
    expect(sortEffortsByCanonicalOrder(["high"])).toEqual(["high"]);
  });

  it("preserves discovery order when every level is unknown", () => {
    expect(sortEffortsByCanonicalOrder(["turbo", "ludicrous", "on"])).toEqual([
      "turbo",
      "ludicrous",
      "on",
    ]);
  });

  it("normalizes case and surrounding whitespace before ranking", () => {
    expect(sortEffortsByCanonicalOrder([" HIGH ", "low", "Extra-High"])).toEqual([
      "low",
      " HIGH ",
      "Extra-High",
    ]);
  });

  it("ranks very-high with xhigh", () => {
    expect(sortEffortsByCanonicalOrder(["max", "very-high", "low"])).toEqual([
      "low",
      "very-high",
      "max",
    ]);
  });

  it("places empty and whitespace-only levels after the ladder", () => {
    expect(sortEffortsByCanonicalOrder(["", "high", "  "])).toEqual(["high", "", "  "]);
  });

  it("keeps both copies of repeated tiers in rank order", () => {
    expect(sortEffortsByCanonicalOrder(["high", "low", "high", "low"])).toEqual([
      "low",
      "low",
      "high",
      "high",
    ]);
  });
});
