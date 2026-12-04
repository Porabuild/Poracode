import { describe, expect, it } from "vitest";
import {
  catalogIdSequencesEqual,
  isCatalogReorderNoOp,
  reorderCatalogBlockIds,
  reorderCatalogIds,
} from "./catalogOrder";

describe("reorderCatalogIds", () => {
  it("moves an item after the target", () => {
    expect(reorderCatalogIds(["a", "b", "c"], "a", "c", "after")).toEqual(["b", "c", "a"]);
  });

  it("moves an item before the target", () => {
    expect(reorderCatalogIds(["a", "b", "c"], "c", "a", "before")).toEqual(["c", "a", "b"]);
  });

  it("keeps the original array for a before its neighbor b", () => {
    const ids = ["a", "b", "c"];
    expect(reorderCatalogIds(ids, "a", "b", "before")).toBe(ids);
  });

  it("keeps the original array for c after its neighbor b", () => {
    const ids = ["a", "b", "c"];
    expect(reorderCatalogIds(ids, "c", "b", "after")).toBe(ids);
  });

  it("keeps the original array when the source is missing", () => {
    const ids = ["a", "b", "c"];
    expect(reorderCatalogIds(ids, "missing", "b", "before")).toBe(ids);
  });

  it("keeps the original array when the target is missing", () => {
    const ids = ["a", "b", "c"];
    expect(reorderCatalogIds(ids, "a", "missing", "after")).toBe(ids);
  });

  it("keeps the original array for a self-move", () => {
    const ids = ["a", "b", "c"];
    expect(reorderCatalogIds(ids, "a", "a", "after")).toBe(ids);
  });
});

describe("isCatalogReorderNoOp", () => {
  it("detects a before b in [a, b, c] as an equivalent reorder position", () => {
    expect(isCatalogReorderNoOp(["a", "b", "c"], "a", "b", "before")).toBe(true);
  });

  it("detects c after b in [a, b, c] as an equivalent reorder position", () => {
    expect(isCatalogReorderNoOp(["a", "b", "c"], "c", "b", "after")).toBe(true);
  });

  it("detects a after c in [a, b, c] as a non-equivalent reorder position", () => {
    expect(isCatalogReorderNoOp(["a", "b", "c"], "a", "c", "after")).toBe(false);
  });

  it("detects c before a in [a, b, c] as a non-equivalent reorder position", () => {
    expect(isCatalogReorderNoOp(["a", "b", "c"], "c", "a", "before")).toBe(false);
  });

  it("treats a missing source as a no-op", () => {
    expect(isCatalogReorderNoOp(["a", "b", "c"], "missing", "b", "before")).toBe(true);
  });

  it("treats a missing target as a no-op", () => {
    expect(isCatalogReorderNoOp(["a", "b", "c"], "a", "missing", "after")).toBe(true);
  });

  it("treats a self-move as a no-op", () => {
    expect(isCatalogReorderNoOp(["a", "b", "c"], "a", "a", "after")).toBe(true);
  });
});

describe("reorderCatalogBlockIds", () => {
  it("moves a block before the target, preserving block and bystander order", () => {
    expect(reorderCatalogBlockIds(["a", "b", "c", "d"], ["c", "d"], "a", "before")).toEqual([
      "c",
      "d",
      "a",
      "b",
    ]);
  });

  it("moves a block after the target", () => {
    expect(reorderCatalogBlockIds(["a", "b", "c", "d"], ["a", "b"], "d", "after")).toEqual([
      "c",
      "d",
      "a",
      "b",
    ]);
  });

  it("keeps the original array when the block is already before its target", () => {
    const ids = ["a", "b", "c", "d"];
    expect(reorderCatalogBlockIds(ids, ["a", "b"], "c", "before")).toBe(ids);
  });

  it("keeps the original array when the block is already after its target", () => {
    const ids = ["a", "b", "c", "d"];
    expect(reorderCatalogBlockIds(ids, ["c", "d"], "b", "after")).toBe(ids);
  });

  it("treats a target inside the block as a no-op", () => {
    const ids = ["a", "b", "c"];
    expect(reorderCatalogBlockIds(ids, ["a", "b"], "a", "before")).toBe(ids);
  });

  it("keeps the original array for an empty block", () => {
    const ids = ["a", "b", "c"];
    expect(reorderCatalogBlockIds(ids, [], "a", "before")).toBe(ids);
  });

  it("keeps the original array when the block is entirely absent", () => {
    const ids = ["a", "b", "c"];
    expect(reorderCatalogBlockIds(ids, ["missing"], "a", "before")).toBe(ids);
  });

  it("keeps the original array when one member of the block is absent", () => {
    const ids = ["a", "b", "c"];
    expect(reorderCatalogBlockIds(ids, ["b", "missing"], "a", "before")).toBe(ids);
  });

  it("keeps the original array when the target is absent", () => {
    const ids = ["a", "b", "c"];
    expect(reorderCatalogBlockIds(ids, ["b"], "missing", "before")).toBe(ids);
  });
});

describe("catalogIdSequencesEqual", () => {
  it("accepts the same array on both sides", () => {
    const ids = ["a", "b"];
    expect(catalogIdSequencesEqual(ids, ids)).toBe(true);
  });

  it("treats two empty arrays as equal", () => {
    expect(catalogIdSequencesEqual([], [])).toBe(true);
  });

  it("treats [a, b] and [a, b] as equal by value", () => {
    expect(catalogIdSequencesEqual(["a", "b"], ["a", "b"])).toBe(true);
  });

  it("treats [a, b] and [b, a] as different by order", () => {
    expect(catalogIdSequencesEqual(["a", "b"], ["b", "a"])).toBe(false);
  });

  it("treats [a] and [a, b] as different by length", () => {
    expect(catalogIdSequencesEqual(["a"], ["a", "b"])).toBe(false);
  });
});
