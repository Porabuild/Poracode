import { describe, expect, it } from "vitest";
import { readDiffSummary, readFileChangePath, readStringField } from "./fileChangeSummary";

/**
 * Pins the single cross-provider `readStringField` semantic. Historically each
 * provider mapper carried its own variant (codex returned raw/untrimmed values
 * and kept empty strings; acp kept surrounding whitespace). The consolidated
 * rule is: trimmed, blank-as-absent, first matching key wins.
 */
describe("readStringField", () => {
  describe("returns the value of the first key holding a non-blank string", () => {
    it("object with a, b, lowercase token (1 chars), lowercase token (1 chars)", () => {
      expect(readStringField({ a: "x", b: "y" }, "a", "b")).toBe("x");
    });

    it("object with b, lowercase token (1 chars), lowercase token (1 chars)", () => {
      expect(readStringField({ b: "y" }, "a", "b")).toBe("y");
    });
  });

  it("trims surrounding whitespace (including codex cwd/path fields, which were previously untrimmed)", () => {
    expect(readStringField({ cwd: "  /repo/src  " }, "cwd")).toBe("/repo/src");
  });

  describe("treats empty and whitespace-only strings as absent, falling through to later keys", () => {
    it("empty first value", () => {
      expect(readStringField({ a: "", b: "y" }, "a", "b")).toBe("y");
    });

    it("whitespace-only first value", () => {
      expect(readStringField({ a: "   ", b: "y" }, "a", "b")).toBe("y");
    });

    it("empty first value, no later key", () => {
      expect(readStringField({ a: "" }, "a")).toBeUndefined();
    });
  });

  describe("skips non-string values instead of coercing them", () => {
    it("object with a, b, c, lowercase token (1 chars), lowercase token (1 chars), lowercase token (1 chars)", () => {
      expect(readStringField({ a: 5, b: true, c: "ok" }, "a", "b", "c")).toBe("ok");
    });

    it("object with a, lowercase token (1 chars)", () => {
      expect(readStringField({ a: null }, "a")).toBeUndefined();
    });
  });

  describe("returns undefined for missing keys and non-record input", () => {
    it("empty object, lowercase token (1 chars)", () => {
      expect(readStringField({}, "a")).toBeUndefined();
    });

    it("undefined, lowercase token (1 chars)", () => {
      expect(readStringField(undefined, "a")).toBeUndefined();
    });

    it("null, lowercase token (1 chars)", () => {
      expect(readStringField(null, "a")).toBeUndefined();
    });

    it("string (8 chars), lowercase token (1 chars)", () => {
      expect(readStringField("a string", "a")).toBeUndefined();
    });

    it("42, lowercase token (1 chars)", () => {
      expect(readStringField(42, "a")).toBeUndefined();
    });
  });

  it("preserves interior whitespace (only the edges are trimmed)", () => {
    expect(readStringField({ command: "  git commit -m 'x'  " }, "command")).toBe(
      "git commit -m 'x'",
    );
  });
});

describe("readDiffSummary", () => {
  describe("reads Cursor SDK EditSuccess linesAdded/linesRemoved when diffString is absent", () => {
    it("both linesAdded and linesRemoved", () => {
      expect(readDiffSummary({ linesAdded: 4, linesRemoved: 2 })).toEqual({ added: 4, removed: 2 });
    });

    it("only linesAdded", () => {
      expect(readDiffSummary({ linesAdded: 3 })).toEqual({ added: 3, removed: 0 });
    });

    it("only linesRemoved", () => {
      expect(readDiffSummary({ linesRemoved: 5 })).toEqual({ added: 0, removed: 5 });
    });

    it("negative linesAdded", () => {
      expect(readDiffSummary({ linesAdded: -1, linesRemoved: 2 })).toBeUndefined();
    });
  });

  describe("reads Cursor SDK WriteSuccess linesCreated and WriteArgs fileText", () => {
    it("object with path, linesCreated, fileSize", () => {
      expect(readDiffSummary({ path: "src/a.ts", linesCreated: 7, fileSize: 120 })).toEqual({
        added: 7,
        removed: 0,
      });
    });

    it("object with path, fileText", () => {
      expect(readDiffSummary({ path: "src/a.ts", fileText: "line 1\nline 2\n" })).toEqual({
        added: 2,
        removed: 0,
      });
    });
  });

  it("computes exact line stats for replacement edits, multi-edits, and patchContent", () => {
    expect(
      readDiffSummary({
        path: "src/a.ts",
        oldText: "keep\nold\n",
        newText: "keep\nnew\nextra\n",
      }),
    ).toEqual({ added: 2, removed: 1 });
    expect(
      readDiffSummary({
        path: "src/a.ts",
        edits: [
          { oldText: "a\n", newText: "b\n" },
          { old_string: "c\n", new_string: "c\nd\n" },
        ],
      }),
    ).toEqual({ added: 2, removed: 1 });
    expect(
      readDiffSummary({
        path: "src/a.ts",
        patchContent: "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-old\n+new\n*** End Patch",
      }),
    ).toEqual({ added: 1, removed: 1 });
    expect(
      readFileChangePath({
        patchContent: "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-old\n+new\n*** End Patch",
      }),
    ).toBe("src/a.ts");
  });
});
