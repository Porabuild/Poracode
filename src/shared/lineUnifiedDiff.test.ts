import { describe, expect, it } from "vitest";
import {
  buildLineUnifiedDiff,
  countLineChangeStats,
  countUnifiedDiffStats,
  normalizeDiffFilePath,
} from "./lineUnifiedDiff";

describe("countLineChangeStats", () => {
  it("counts only changed lines, not the whole file", () => {
    const oldText = ["line one", "line two", "line three"].join("\n");
    const newText = ["line one", "line TWO", "line three"].join("\n");
    expect(countLineChangeStats(oldText, newText)).toEqual({ added: 1, removed: 1 });
  });

  it("stays minimal for a small edit in a large file (Cursor ACP sends whole-file oldText/newText)", () => {
    const oldLines = Array.from({ length: 5000 }, (_, i) => `const line${i} = ${i};`);
    const newLines = [...oldLines];
    newLines[2500] = "const line2500 = CHANGED;";
    expect(countLineChangeStats(oldLines.join("\n"), newLines.join("\n"))).toEqual({
      added: 1,
      removed: 1,
    });
  });

  it("stays minimal for insertions into a large file", () => {
    const oldLines = Array.from({ length: 4000 }, (_, i) => `line ${i}`);
    const newLines = [
      ...oldLines.slice(0, 1000),
      "inserted a",
      "inserted b",
      ...oldLines.slice(1000),
    ];
    expect(countLineChangeStats(oldLines.join("\n"), newLines.join("\n"))).toEqual({
      added: 2,
      removed: 0,
    });
  });

  it("stays minimal for two distant edits in a large file", () => {
    const oldLines = Array.from({ length: 6000 }, (_, i) => `row ${i}`);
    const newLines = [...oldLines];
    newLines[100] = "row 100 edited";
    newLines[5900] = "row 5900 edited";
    expect(countLineChangeStats(oldLines.join("\n"), newLines.join("\n"))).toEqual({
      added: 2,
      removed: 2,
    });
  });
});

describe("countUnifiedDiffStats", () => {
  it("counts files and changed lines without treating diff headers as changes", () => {
    const diff = [
      "diff --git a/src/one.ts b/src/one.ts",
      "--- a/src/one.ts",
      "+++ b/src/one.ts",
      "@@ -1 +1,2 @@",
      "-old",
      "+new",
      "+added",
      "diff --git a/src/two.ts b/src/two.ts",
      "--- a/src/two.ts",
      "+++ b/src/two.ts",
      "@@ -1 +0,0 @@",
      "-removed",
    ].join("\r\n");

    expect(countUnifiedDiffStats(diff)).toEqual({ files: 2, insertions: 2, deletions: 2 });
  });
});

describe("buildLineUnifiedDiff", () => {
  it("emits a minimal hunk for a single-line edit", () => {
    expect(buildLineUnifiedDiff("src/foo.ts", "const x = 1;\n", "const x = 2;\n")).toEqual(
      [
        "diff --git a/src/foo.ts b/src/foo.ts",
        "--- a/src/foo.ts",
        "+++ b/src/foo.ts",
        "@@ -1 +1 @@",
        "-const x = 1;",
        "+const x = 2;",
        "",
      ].join("\n"),
    );
  });

  it("uses @@ -0,0 for new-file creates so /dev/null is not a fake deletion", () => {
    const diff = buildLineUnifiedDiff(
      "src/supervisor/agents/acpRegistryNpx.ts",
      "",
      ['import { rmSync } from "node:fs";', "export function buildNpxPrefetchArgs() {", "}"].join(
        "\n",
      ),
    );
    expect(diff).toContain("--- /dev/null");
    expect(diff).toContain("@@ -0,0 +1,3 @@");
    const minus = diff
      .split("\n")
      .filter((line) => line.startsWith("-") && !line.startsWith("---"));
    expect(minus).toHaveLength(0);
    expect(
      countLineChangeStats(
        "",
        ['import { rmSync } from "node:fs";', "export function buildNpxPrefetchArgs() {", "}"].join(
          "\n",
        ),
      ),
    ).toEqual({ added: 3, removed: 0 });
  });

  it("emits a single small hunk for a one-line edit in a large file", () => {
    const oldLines = Array.from({ length: 5000 }, (_, i) => `const line${i} = ${i};`);
    const newLines = [...oldLines];
    newLines[2500] = "const line2500 = CHANGED;";

    expect(buildLineUnifiedDiff("src/big.ts", oldLines.join("\n"), newLines.join("\n"))).toEqual(
      [
        "diff --git a/src/big.ts b/src/big.ts",
        "--- a/src/big.ts",
        "+++ b/src/big.ts",
        "@@ -2498,7 +2498,7 @@",
        " const line2497 = 2497;",
        " const line2498 = 2498;",
        " const line2499 = 2499;",
        "-const line2500 = 2500;",
        "+const line2500 = CHANGED;",
        " const line2501 = 2501;",
        " const line2502 = 2502;",
        " const line2503 = 2503;",
        "",
      ].join("\n"),
    );
  });

  it("normalizes absolute Windows paths for diff headers", () => {
    const diff = buildLineUnifiedDiff(
      String.raw`C:\Users\me\work\poracode\src\foo.ts`,
      "a\n",
      "b\n",
    );
    expect(diff).not.toContain(String.raw`C:\Users`);
    expect(diff).toContain("diff --git a/work/poracode/src/foo.ts");
  });

  it("keeps context when both file boundaries are within the context window", () => {
    const oldText = "const before = 0;\nconst x = 1;\nconst after = 3;\n";
    const newText = "const before = 0;\nconst x = 2;\nconst after = 3;\n";

    expect(buildLineUnifiedDiff("src/foo.ts", oldText, newText)).toEqual(
      [
        "diff --git a/src/foo.ts b/src/foo.ts",
        "--- a/src/foo.ts",
        "+++ b/src/foo.ts",
        "@@ -1,3 +1,3 @@",
        " const before = 0;",
        "-const x = 1;",
        "+const x = 2;",
        " const after = 3;",
        "",
      ].join("\n"),
    );
  });
});

describe("normalizeDiffFilePath", () => {
  it("keeps short relative paths intact", () => {
    expect(normalizeDiffFilePath("src/renderer/App.tsx")).toBe("src/renderer/App.tsx");
  });
});
