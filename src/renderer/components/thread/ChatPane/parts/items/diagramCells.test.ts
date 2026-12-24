import { describe, expect, it } from "vitest";
import {
  alignDiagramBorders,
  diagramCellClass,
  isBoxDiagram,
  splitDiagramRuns,
} from "./diagramCells";

function cellWidth(text: string): number {
  return splitDiagramRuns(text).reduce(
    (total, run) => total + (typeof run === "string" ? run.length : run.cells),
    0,
  );
}

describe("diagramCells", () => {
  it("recognizes box-drawing text only", () => {
    expect(isBoxDiagram("┌──┐")).toBe(true);
    expect(isBoxDiagram("const icon = '🔗';")).toBe(false);
    expect(isBoxDiagram("// ── Helpers ──\nconst a = 1;")).toBe(false);
    expect(isBoxDiagram("├── 📁 src\n│   └── a.ts\n└── b.ts")).toBe(false);
  });

  it("gives every row of an icon diagram the same width", () => {
    const rows = [
      "┌─────────────────────────────┐",
      "│ ⎇ steady-ibis…      🗑  ≡  ⟳ │",
      "│ [ ⇅ Sync                 ▾] │",
      "│ 🔗 Link PR…                 │",
    ];
    expect(rows.map(cellWidth)).toEqual([31, 31, 31, 31]);
  });

  it("sizes only color emoji as icons", () => {
    expect(diagramCellClass({ text: "🔗", cells: 2 })).toContain("-icon");
    expect(diagramCellClass({ text: "🗑", cells: 1 })).toContain("-icon");
    expect(diagramCellClass({ text: "⚠️", cells: 2 })).toContain("-icon");
    for (const text of ["⇅", "≡", "⟳", "▾", "✔", "▶", "⚠", "↔"]) {
      expect(diagramCellClass({ text, cells: 1 })).toBe("lc-diagram-cell");
    }
    expect(diagramCellClass({ text: "日", cells: 2 })).not.toContain("-icon");
  });

  it("keeps grapheme clusters whole and preserves the text", () => {
    const text = "│ 👩‍💻 ⚠️ 日本 é │";
    const runs = splitDiagramRuns(text);
    expect(runs).toContainEqual({ text: "👩‍💻", cells: 2 });
    expect(runs).toContainEqual({ text: "⚠️", cells: 2 });
    expect(runs).toContainEqual({ text: "日", cells: 2 });
    expect(runs.map((run) => (typeof run === "string" ? run : run.text)).join("")).toBe(text);
  });

  it("absorbs a miscounted icon in side-by-side boxes", () => {
    const source = [
      "┌─────────────────────────────┐   ┌─────────────────────────────┐",
      "│ ⎇ steady-ibis…      🗑  ≡  ⟳ │   │ ⎇ steady-ibis…  🔗   🗑  ≡  ⟳ │",
      "│     Working tree clean      │   │     Working tree clean      │",
    ];
    const rows = alignDiagramBorders(source.join("\n")).split("\n");
    expect(rows[1]).toBe("│ ⎇ steady-ibis…      🗑  ≡  ⟳ │   │ ⎇ steady-ibis…  🔗  🗑  ≡  ⟳ │");
    expect(rows.map(cellWidth)).toEqual([65, 65, 65]);
  });

  it("widens a short icon row and keeps later boxes in place", () => {
    const rows = alignDiagramBorders("┌──────┐ ┌──┐\n│ → a │ │ok│").split("\n");
    expect(rows.map(cellWidth)).toEqual([13, 13]);
    const fixed = alignDiagramBorders("┌──────┐\n│ → a │\n└──────┘").split("\n");
    expect(fixed.map(cellWidth)).toEqual([8, 8, 8]);
  });

  it("keeps words in any alphabet whole", () => {
    for (const text of ["│ שלום │", "│ مرحبا │", "│ Привет │", "│ don’t… │", "a\u200bb"]) {
      expect(splitDiagramRuns(text)).toEqual([text]);
    }
  });

  it("keeps text-style symbols to one full-size cell", () => {
    const [glyph] = splitDiagramRuns("☕\ufe0e");
    expect(glyph).toEqual({ text: "☕\ufe0e", cells: 1 });
    expect(diagramCellClass(glyph as Exclude<typeof glyph, string | undefined>)).toBe(
      "lc-diagram-cell",
    );
  });

  it("does not move a correct row to match a wrong row above it", () => {
    const source = "┌─────┐\n│ abc  │\n│ →   │\n└─────┘";
    expect(alignDiagramBorders(source)).toBe(source);
  });

  it.each([
    ["no icon in the row", "┌─────┐\n│ abc  │\n└─────┘"],
    ["a large offset", "┌─────┐\n│ → abcdefgh  │\n└─────┘"],
    ["different border counts", "┌─────┐\n│ → │ b │\n└─────┘"],
    ["no gap to shrink", "┌───┐\n│ → a│\n└───┘"],
    ["only ordinary words", "┌──────────┐\n│ Привет  │\n└──────────┘"],
    ["a tab", "┌────┐\n│\t→ │\n└────┘"],
    ["a file tree", "├── a →  b\n│   └── c\n└── d"],
  ])("leaves the source alone with %s", (_name, source) => {
    expect(alignDiagramBorders(source)).toBe(source);
  });
});
