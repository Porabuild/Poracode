// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  inspectPlainStream,
  inspectWindowedAppend,
  plainTextWindow,
  shouldUseChunkedPlainText,
} from "./longPlainText";

describe("longPlainText", () => {
  it("only pairs appends to a windowed reply, including split Markdown openers", () => {
    const plain = "a".repeat(8192);
    expect(inspectWindowedAppend(plain.slice(1), "a", null).batch).toBe(false);
    const { batch, inspection } = inspectWindowedAppend(plain, "a", null);
    expect(batch).toBe(true);
    expect(inspectWindowedAppend(plain + "]", "(", inspection).batch).toBe(false);
    expect(inspectWindowedAppend(plain + "!", "[", inspection).batch).toBe(false);
    expect(inspectWindowedAppend("\n" + plain, "a", inspection).batch).toBe(false);
    expect(inspectWindowedAppend("\n" + "a".repeat(65_534), "a", null)).toEqual({
      batch: true,
      inspection: null,
    });
  });

  describe("shouldUseChunkedPlainText", () => {
    it("an empty string", () => {
      expect(shouldUseChunkedPlainText("")).toBe(false);
    });

    it("plain text just below the window threshold", () => {
      expect(shouldUseChunkedPlainText("a".repeat(8_191))).toBe(false);
    });

    it("plain text exactly at the window threshold", () => {
      expect(shouldUseChunkedPlainText("a".repeat(8_192))).toBe(true);
    });

    it("plain text just above the window threshold", () => {
      expect(shouldUseChunkedPlainText("a".repeat(8_193))).toBe(true);
    });

    it("text at the threshold with a formatting character", () => {
      expect(shouldUseChunkedPlainText(`${"a".repeat(8_191)}*`)).toBe(false);
    });

    it("text at the threshold ending in a link opener", () => {
      expect(shouldUseChunkedPlainText(`${"a".repeat(8_190)}](`)).toBe(false);
    });

    it("text at the threshold ending in an image opener", () => {
      expect(shouldUseChunkedPlainText(`${"a".repeat(8_190)}![`)).toBe(false);
    });

    it("astral characters without formatting", () => {
      expect(shouldUseChunkedPlainText("🙂".repeat(4_096))).toBe(true);
    });
  });

  describe("inspectPlainStream", () => {
    it("short text without a previous inspection", () => {
      expect(inspectPlainStream("hello", null, true)).toEqual({
        length: 5,
        prefix: "hello",
        boundary: "hello",
        plain: false,
      });
    });

    it("plain text below the window threshold without a previous inspection", () => {
      expect(inspectPlainStream("a".repeat(8_100), null, true)).toEqual({
        length: 8_100,
        prefix: "a".repeat(64),
        boundary: "a".repeat(64),
        plain: false,
      });
    });

    it("long plain text without a previous inspection", () => {
      expect(inspectPlainStream("a".repeat(8_300), null, true)).toEqual({
        length: 8_300,
        prefix: "a".repeat(64),
        boundary: "a".repeat(64),
        plain: true,
      });
    });

    it("long formatted text without a previous inspection", () => {
      expect(inspectPlainStream(`${"a".repeat(8_199)}*`, null, true)).toEqual({
        length: 8_200,
        prefix: "a".repeat(64),
        boundary: `${"a".repeat(63)}*`,
        plain: false,
      });
    });

    it("a completed stream rechecks appended formatting", () => {
      const previous = {
        length: 8_300,
        prefix: "a".repeat(64),
        boundary: "a".repeat(64),
        plain: true,
      };
      expect(inspectPlainStream(`${"a".repeat(8_300)}*`, previous, false)).toEqual({
        length: 8_301,
        prefix: "a".repeat(64),
        boundary: `${"a".repeat(63)}*`,
        plain: false,
      });
    });

    it("a completed stream rechecks a mid-content formatting mark", () => {
      const previous = {
        length: 9_000,
        prefix: "a".repeat(64),
        boundary: "a".repeat(64),
        plain: true,
      };
      const text = `${"a".repeat(4_500)}*${"a".repeat(4_500)}`;
      expect(inspectPlainStream(text, previous, false)).toEqual({
        length: 9_001,
        prefix: "a".repeat(64),
        boundary: "a".repeat(64),
        plain: false,
      });
    });

    it("a shorter replacement gets a full check", () => {
      const previous = {
        length: 8_300,
        prefix: "a".repeat(64),
        boundary: "a".repeat(64),
        plain: true,
      };
      const text = `${"a".repeat(4_096)}*${"a".repeat(4_103)}`;
      expect(inspectPlainStream(text, previous, true)).toEqual({
        length: 8_200,
        prefix: "a".repeat(64),
        boundary: "a".repeat(64),
        plain: false,
      });
    });

    it("a same-length replacement gets a full check", () => {
      const previous = {
        length: 9_000,
        prefix: "a".repeat(64),
        boundary: "a".repeat(64),
        plain: true,
      };
      const text = `${"a".repeat(8_999)}*`;
      expect(inspectPlainStream(text, previous, true)).toEqual({
        length: 9_000,
        prefix: "a".repeat(64),
        boundary: `${"a".repeat(63)}*`,
        plain: false,
      });
    });

    it("a replaced prefix gets a full check", () => {
      const previous = {
        length: 8_300,
        prefix: "a".repeat(64),
        boundary: "a".repeat(64),
        plain: false,
      };
      expect(inspectPlainStream("b".repeat(8_400), previous, true)).toEqual({
        length: 8_400,
        prefix: "b".repeat(64),
        boundary: "b".repeat(64),
        plain: true,
      });
    });

    it("a replaced boundary window gets a full check", () => {
      const previous = {
        length: 8_300,
        prefix: "a".repeat(64),
        boundary: "a".repeat(64),
        plain: false,
      };
      const text = `${"a".repeat(8_236)}${"c".repeat(64)}${"a".repeat(100)}`;
      expect(inspectPlainStream(text, previous, true)).toEqual({
        length: 8_400,
        prefix: "a".repeat(64),
        boundary: "a".repeat(64),
        plain: true,
      });
    });

    it("growth past the window threshold gets a full check", () => {
      const previous = {
        length: 8_100,
        prefix: "a".repeat(64),
        boundary: "a".repeat(64),
        plain: false,
      };
      expect(inspectPlainStream("a".repeat(8_200), previous, true)).toEqual({
        length: 8_200,
        prefix: "a".repeat(64),
        boundary: "a".repeat(64),
        plain: true,
      });
    });

    it("growth across the periodic recheck boundary", () => {
      const previous = {
        length: 32_767,
        prefix: "a".repeat(64),
        boundary: "a".repeat(64),
        plain: false,
      };
      expect(inspectPlainStream("a".repeat(32_768), previous, true)).toEqual({
        length: 32_768,
        prefix: "a".repeat(64),
        boundary: "a".repeat(64),
        plain: true,
      });
    });

    it("growth across the periodic boundary rechecks a changed middle", () => {
      const previous = {
        length: 32_760,
        prefix: "a".repeat(64),
        boundary: "a".repeat(64),
        plain: true,
      };
      const text = `${"a".repeat(12_000)}*${"a".repeat(20_769)}`;
      expect(inspectPlainStream(text, previous, true)).toEqual({
        length: 32_770,
        prefix: "a".repeat(64),
        boundary: "a".repeat(64),
        plain: false,
      });
    });

    it("growth inside the same recheck window skips the full check", () => {
      const previous = {
        length: 32_768,
        prefix: "a".repeat(64),
        boundary: "a".repeat(64),
        plain: false,
      };
      expect(inspectPlainStream("a".repeat(32_769), previous, true)).toEqual({
        length: 32_769,
        prefix: "a".repeat(64),
        boundary: "a".repeat(64),
        plain: false,
      });
    });

    it("a clean append to a plain stream", () => {
      const previous = {
        length: 8_300,
        prefix: "a".repeat(64),
        boundary: "a".repeat(64),
        plain: true,
      };
      expect(inspectPlainStream("a".repeat(8_400), previous, true)).toEqual({
        length: 8_400,
        prefix: "a".repeat(64),
        boundary: "a".repeat(64),
        plain: true,
      });
    });

    it("an append with formatting in the new suffix", () => {
      const previous = {
        length: 8_300,
        prefix: "a".repeat(64),
        boundary: "a".repeat(64),
        plain: true,
      };
      expect(inspectPlainStream(`${"a".repeat(8_300)}*`, previous, true)).toEqual({
        length: 8_301,
        prefix: "a".repeat(64),
        boundary: `${"a".repeat(63)}*`,
        plain: false,
      });
    });

    it("a non-plain stream stays non-plain on append", () => {
      const previous = {
        length: 8_300,
        prefix: "a".repeat(64),
        boundary: "a".repeat(64),
        plain: false,
      };
      expect(inspectPlainStream("a".repeat(8_400), previous, true)).toEqual({
        length: 8_400,
        prefix: "a".repeat(64),
        boundary: "a".repeat(64),
        plain: false,
      });
    });

    it("a formatting mark in the unchecked middle of an append (today: plain)", () => {
      const previous = {
        length: 8_300,
        prefix: "a".repeat(64),
        boundary: "a".repeat(64),
        plain: true,
      };
      const text = `${"a".repeat(8_200)}*${"a".repeat(199)}`;
      expect(inspectPlainStream(text, previous, true)).toEqual({
        length: 8_400,
        prefix: "a".repeat(64),
        boundary: "a".repeat(64),
        plain: true,
      });
    });
  });

  describe("plainTextWindow", () => {
    it("empty text", () => {
      expect(plainTextWindow("", 0)).toEqual({ start: 0, end: 0, text: "" });
    });

    it("a negative end", () => {
      expect(plainTextWindow("abc", -5)).toEqual({ start: 0, end: 0, text: "" });
    });

    it("an end of zero", () => {
      expect(plainTextWindow("abc", 0)).toEqual({ start: 0, end: 0, text: "" });
    });

    it("text shorter than the window", () => {
      expect(plainTextWindow("a".repeat(100), 100)).toEqual({
        start: 0,
        end: 100,
        text: "a".repeat(100),
      });
    });

    it("text exactly window-sized", () => {
      expect(plainTextWindow("a".repeat(8_192), 8_192)).toEqual({
        start: 0,
        end: 8_192,
        text: "a".repeat(8_192),
      });
    });

    it("text longer than the window", () => {
      expect(plainTextWindow("a".repeat(9_000), 9_000)).toEqual({
        start: 808,
        end: 9_000,
        text: "a".repeat(8_192),
      });
    });

    it("an end inside a long text", () => {
      expect(plainTextWindow("a".repeat(9_000), 5_000)).toEqual({
        start: 0,
        end: 5_000,
        text: "a".repeat(5_000),
      });
    });

    it("an end beyond the text", () => {
      expect(plainTextWindow("a".repeat(100), 500)).toEqual({
        start: 0,
        end: 100,
        text: "a".repeat(100),
      });
    });

    it("a surrogate pair at the window start", () => {
      const source = `🙂${"a".repeat(8_191)}`;
      expect(plainTextWindow(source, source.length)).toEqual({
        start: 0,
        end: 8_193,
        text: source,
      });
    });

    it("a surrogate pair just inside the window start", () => {
      const text = `${"a".repeat(10)}🙂${"a".repeat(8_190)}`;
      expect(plainTextWindow(text, 8_202)).toEqual({
        start: 10,
        end: 8_202,
        text: `🙂${"a".repeat(8_190)}`,
      });
    });

    it("an end inside a surrogate pair (today: lone trailing surrogate)", () => {
      const text = `${"a".repeat(10)}🙂${"a".repeat(10)}`;
      expect(plainTextWindow(text, 11)).toEqual({
        start: 0,
        end: 11,
        text: `${"a".repeat(10)}\uD83D`,
      });
    });
  });
});
