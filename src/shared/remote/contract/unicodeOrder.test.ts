import { describe, expect, it } from "vitest";
import { compareUnicodeCodePoints, sortByUnicodeCodePoints } from "./unicodeOrder";

describe("compareUnicodeCodePoints", () => {
  it("an uppercase letter sorts before its lowercase counterpart", () => {
    expect(Math.sign(compareUnicodeCodePoints("A", "a"))).toBe(-1);
  });

  it("a lowercase letter sorts after its uppercase counterpart", () => {
    expect(Math.sign(compareUnicodeCodePoints("a", "A"))).toBe(1);
  });

  it("two equal strings", () => {
    expect(compareUnicodeCodePoints("thread", "thread")).toBe(0);
  });

  it("an emoji before the next code point", () => {
    expect(Math.sign(compareUnicodeCodePoints("😀", "😁"))).toBe(-1);
  });

  it("a differing tail after a shared emoji", () => {
    expect(Math.sign(compareUnicodeCodePoints("😀a", "😀b"))).toBe(-1);
  });

  it("a string that is an exact prefix of the other", () => {
    expect(Math.sign(compareUnicodeCodePoints("a", "ab"))).toBe(-1);
  });

  it("two empty strings", () => {
    expect(compareUnicodeCodePoints("", "")).toBe(0);
  });

  it("an empty string before a non-empty one", () => {
    expect(Math.sign(compareUnicodeCodePoints("", "a"))).toBe(-1);
  });

  it("a BMP private-use code point before a supplementary one UTF-16 would reverse", () => {
    expect(Math.sign(compareUnicodeCodePoints("\uE000", "\u{10000}"))).toBe(-1);
  });
});

describe("sortByUnicodeCodePoints", () => {
  it("sorts the mixed set into code-point order", () => {
    expect(sortByUnicodeCodePoints(["thread-steer-set", "thread-send", "Thread"])).toEqual([
      "Thread",
      "thread-send",
      "thread-steer-set",
    ]);
  });

  it("empty strings sort first", () => {
    expect(sortByUnicodeCodePoints(["b", "", "a"])).toEqual(["", "a", "b"]);
  });

  it("repeated equal entries keep their multiplicity", () => {
    expect(sortByUnicodeCodePoints(["b", "a", "a", "b"])).toEqual(["a", "a", "b", "b"]);
  });

  it("an empty array", () => {
    expect(sortByUnicodeCodePoints([])).toEqual([]);
  });
});
