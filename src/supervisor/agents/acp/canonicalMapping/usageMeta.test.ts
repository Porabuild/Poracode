import { describe, expect, it } from "vitest";
import {
  PORACODE_ACP_USAGE_BREAKDOWN_META_KEY,
  acpUsageBreakdownForUsedTokens,
  readAcpUsageBreakdownMeta,
} from "./usageMeta";

describe("readAcpUsageBreakdownMeta", () => {
  it("reads a valid annotation", () => {
    expect(
      readAcpUsageBreakdownMeta({
        [PORACODE_ACP_USAGE_BREAKDOWN_META_KEY]: { inputTokens: 12_659, outputTokens: 74 },
      }),
    ).toEqual({ inputTokens: 12_659, outputTokens: 74 });
  });

  it.each([
    ["missing metadata", undefined],
    ["null metadata", null],
    ["string metadata", "meta"],
    ["array metadata", []],
    ["array breakdown", { [PORACODE_ACP_USAGE_BREAKDOWN_META_KEY]: [1, 2] }],
    ["missing annotation key", { other: { inputTokens: 1, outputTokens: 2 } }],
  ])("rejects %s", (_name, meta) => {
    expect(readAcpUsageBreakdownMeta(meta)).toBeUndefined();
  });

  it.each([
    ["missing breakdown", undefined],
    ["missing output", { inputTokens: 1 }],
    ["missing input", { outputTokens: 1 }],
    ["string input", { inputTokens: "1", outputTokens: 2 }],
    ["fractional input", { inputTokens: 1.5, outputTokens: 2 }],
    ["negative input", { inputTokens: -1, outputTokens: 2 }],
    ["unsafe input", { inputTokens: Number.MAX_SAFE_INTEGER + 1, outputTokens: 0 }],
    ["NaN input", { inputTokens: NaN, outputTokens: 0 }],
    ["string output", { inputTokens: 2, outputTokens: "1" }],
    ["fractional output", { inputTokens: 2, outputTokens: 1.5 }],
    ["negative output", { inputTokens: 2, outputTokens: -1 }],
    ["unsafe output", { inputTokens: 0, outputTokens: Number.MAX_SAFE_INTEGER + 1 }],
    ["NaN output", { inputTokens: 0, outputTokens: NaN }],
  ])("rejects %s", (_name, breakdown) => {
    expect(
      readAcpUsageBreakdownMeta({ [PORACODE_ACP_USAGE_BREAKDOWN_META_KEY]: breakdown }),
    ).toBeUndefined();
  });

  it.each([
    [
      "maximum input",
      { inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 0 },
      { inputTokens: 9_007_199_254_740_991, outputTokens: 0 },
    ],
    [
      "maximum output",
      { inputTokens: 0, outputTokens: Number.MAX_SAFE_INTEGER },
      { inputTokens: 0, outputTokens: 9_007_199_254_740_991 },
    ],
    [
      "one input and output just below the maximum",
      { inputTokens: 1, outputTokens: Number.MAX_SAFE_INTEGER - 1 },
      { inputTokens: 1, outputTokens: 9_007_199_254_740_990 },
    ],
    [
      "input just below the maximum and one output",
      { inputTokens: Number.MAX_SAFE_INTEGER - 1, outputTokens: 1 },
      { inputTokens: 9_007_199_254_740_990, outputTokens: 1 },
    ],
  ])("accepts %s", (_name, breakdown, expected) => {
    expect(
      readAcpUsageBreakdownMeta({ [PORACODE_ACP_USAGE_BREAKDOWN_META_KEY]: breakdown }),
    ).toEqual(expected);
  });
});

describe("acpUsageBreakdownForUsedTokens", () => {
  const meta = {
    [PORACODE_ACP_USAGE_BREAKDOWN_META_KEY]: { inputTokens: 12_659, outputTokens: 74 },
  };

  it("accepts an annotation that sums exactly to the authoritative used count", () => {
    expect(acpUsageBreakdownForUsedTokens(meta, 12_733)).toEqual({
      inputTokens: 12_659,
      outputTokens: 74,
    });
  });

  it("accepts an all-zero annotation against a zero used count", () => {
    expect(
      acpUsageBreakdownForUsedTokens(
        { [PORACODE_ACP_USAGE_BREAKDOWN_META_KEY]: { inputTokens: 0, outputTokens: 0 } },
        0,
      ),
    ).toEqual({ inputTokens: 0, outputTokens: 0 });
  });

  it.each([
    ["used count 12,732 is one below the sum 12,733", meta, 12_732],
    ["used count 12,734 is one above the sum 12,733", meta, 12_734],
    [
      "used count 11 is one above the balanced sum 5 + 5",
      { [PORACODE_ACP_USAGE_BREAKDOWN_META_KEY]: { inputTokens: 5, outputTokens: 5 } },
      11,
    ],
  ])("drops annotations when %s", (_name, annotation, used) => {
    expect(acpUsageBreakdownForUsedTokens(annotation, used)).toBeUndefined();
  });

  it.each([
    ["exact", Number.MAX_SAFE_INTEGER, { inputTokens: 9_007_199_254_740_990, outputTokens: 1 }],
    ["one above", Number.MAX_SAFE_INTEGER + 1, undefined],
  ])("compares a maximum safe sum to an authoritative count %s", (_name, used, expected) => {
    const breakdown = { inputTokens: Number.MAX_SAFE_INTEGER - 1, outputTokens: 1 };
    expect(
      acpUsageBreakdownForUsedTokens({ [PORACODE_ACP_USAGE_BREAKDOWN_META_KEY]: breakdown }, used),
    ).toEqual(expected);
  });

  it("drops annotations when there is no authoritative used count", () => {
    // Without `used` the breakdown must never backfill occupancy via the sum.
    expect(acpUsageBreakdownForUsedTokens(meta, undefined)).toBeUndefined();
  });

  describe("drops malformed metadata", () => {
    it("undefined, 12733", () => {
      expect(acpUsageBreakdownForUsedTokens(undefined, 12_733)).toBeUndefined();
    });

    it("object (1 fields), 12733", () => {
      expect(acpUsageBreakdownForUsedTokens({ other: 1 }, 12_733)).toBeUndefined();
    });
  });
});
