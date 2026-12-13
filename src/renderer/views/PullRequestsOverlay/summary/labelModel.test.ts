// @vitest-environment node

import { beforeAll, describe, expect, it } from "vitest";
import { applyLabelChange, mergeLabelOptions, netLabelChange } from "./labelModel";

describe("netLabelChange", () => {
  it("returns only the names that differ", () => {
    expect(netLabelChange([{ name: "a" }, { name: "b" }], new Set(["b", "c"]))).toEqual({
      add: ["c"],
      remove: ["a"],
    });
  });

  it("returns empty diffs when the labels already match", () => {
    expect(netLabelChange([{ name: "a" }], new Set(["a"]))).toEqual({ add: [], remove: [] });
  });
});

describe("mergeLabelOptions", () => {
  beforeAll(() => {
    // Initialize locale collation before timing the first label sort.
    "a".localeCompare("b");
  });

  it("keeps the review's own labels when a truncated read omits them", () => {
    expect(
      mergeLabelOptions([{ name: "z" }, { name: "b" }], [{ name: "q" }, { name: "b" }]),
    ).toEqual([{ name: "b" }, { name: "q" }, { name: "z" }]);
  });
});

describe("applyLabelChange", () => {
  it("removes, then appends new names without duplicating a label that stays", () => {
    expect(
      applyLabelChange([{ name: "a", color: "fff" }, { name: "b" }], ["b", "c"], ["a"]),
    ).toEqual([{ name: "b" }, { name: "c" }]);
  });
});
