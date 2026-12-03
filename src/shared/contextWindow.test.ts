import { describe, expect, it } from "vitest";
import {
  MAX_CONTEXT_WINDOW_TOKENS,
  MIN_CONTEXT_WINDOW_TOKENS,
  parseContextWindowTokens,
} from "./contextWindow";

describe("context window range", () => {
  it("exports the existing 1,000 through 10,000,000 token bounds", () => {
    expect(MIN_CONTEXT_WINDOW_TOKENS).toBe(1_000);
    expect(MAX_CONTEXT_WINDOW_TOKENS).toBe(10_000_000);
  });

  it("rejects 999 tokens below the minimum", () => {
    expect(parseContextWindowTokens("999")).toBeUndefined();
  });

  it("accepts 1000 tokens at the minimum", () => {
    expect(parseContextWindowTokens("1000")).toBe(MIN_CONTEXT_WINDOW_TOKENS);
  });

  it("accepts 10m tokens at the maximum", () => {
    expect(parseContextWindowTokens("10m")).toBe(MAX_CONTEXT_WINDOW_TOKENS);
  });

  it("rejects 10000001 tokens above the maximum", () => {
    expect(parseContextWindowTokens("10000001")).toBeUndefined();
  });

  it("accepts 1001 tokens just above the minimum", () => {
    expect(parseContextWindowTokens("1001")).toBe(1001);
  });

  it("accepts 9999999 tokens just below the maximum", () => {
    expect(parseContextWindowTokens("9999999")).toBe(9999999);
  });

  it("accepts 500000 tokens in the middle of the range", () => {
    expect(parseContextWindowTokens("500000")).toBe(500000);
  });

  it("accepts 10000000 plain tokens at the maximum", () => {
    expect(parseContextWindowTokens("10000000")).toBe(10_000_000);
  });

  it("rejects 10.000001m tokens above the maximum", () => {
    expect(parseContextWindowTokens("10.000001m")).toBeUndefined();
  });

  it("trims surrounding whitespace", () => {
    expect(parseContextWindowTokens(" 1500 ")).toBe(1500);
  });

  it("removes thousands separators", () => {
    expect(parseContextWindowTokens("1,500")).toBe(1500);
  });

  it("accepts a decimal with a k suffix", () => {
    expect(parseContextWindowTokens("1.5k")).toBe(1500);
  });

  it("accepts a decimal with an m suffix", () => {
    expect(parseContextWindowTokens("2.5m")).toBe(2_500_000);
  });

  it("rounds a plain decimal to the nearest token", () => {
    expect(parseContextWindowTokens("1500.5")).toBe(1501);
  });

  it("accepts an uppercase K suffix", () => {
    expect(parseContextWindowTokens("2K")).toBe(2000);
  });

  it("accepts an uppercase M suffix", () => {
    expect(parseContextWindowTokens("2M")).toBe(2_000_000);
  });

  it("rejects an empty string", () => {
    expect(parseContextWindowTokens("")).toBeUndefined();
  });

  it("rejects a whitespace-only string", () => {
    expect(parseContextWindowTokens("   ")).toBeUndefined();
  });

  it("rejects zero tokens", () => {
    expect(parseContextWindowTokens("0")).toBeUndefined();
  });

  it("rejects a decimal zero", () => {
    expect(parseContextWindowTokens("0.0")).toBeUndefined();
  });

  it("rejects scientific notation", () => {
    expect(parseContextWindowTokens("1e6")).toBeUndefined();
  });

  it("rejects non-numeric text", () => {
    expect(parseContextWindowTokens("abc")).toBeUndefined();
  });

  it("rejects an unsupported suffix", () => {
    expect(parseContextWindowTokens("10b")).toBeUndefined();
  });

  it("rejects a negative value", () => {
    expect(parseContextWindowTokens("-5")).toBeUndefined();
  });

  it("rejects a digit string whose parsed value is not finite", () => {
    expect(parseContextWindowTokens("9".repeat(400))).toBeUndefined();
  });
});
