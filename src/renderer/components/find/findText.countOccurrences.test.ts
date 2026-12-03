// @vitest-environment node

import { describe, expect, it } from "vitest";
import { countOccurrences } from "./findText";

describe("countOccurrences", () => {
  it("counts case-insensitively by default", () => {
    expect(countOccurrences("foo Foo FOO", "foo", false)).toBe(3);
  });

  it("respects case sensitivity", () => {
    expect(countOccurrences("foo Foo FOO", "foo", true)).toBe(1);
  });

  it("counts non-overlapping occurrences", () => {
    expect(countOccurrences("aaaa", "aa", false)).toBe(2);
  });

  it("returns 0 for an empty needle", () => {
    expect(countOccurrences("anything", "", false)).toBe(0);
  });
});
