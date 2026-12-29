import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
export const equations = readFileSync(new URL("./equations.tex", import.meta.url), "utf8")
  .split(/\r?\n/)
  .filter((line) => line && !line.startsWith("%"));
assert.ok(new Set(equations).size >= 200);
export const formulas = equations.flatMap((tex) =>
  [false, true].map((displayMode) => ({ tex, displayMode })),
);
export const malformed = [
  "\\frac{x}{",
  "\\sqrt{",
  "{a",
  "x}",
  "x^",
  "x^2^3",
  "x_1_2",
  "\\left(1",
  "\\right)",
  "\\begin{pmatrix}a&b\\end{matrix}",
  "\\begin{cases}a",
  "\\end{matrix}",
  "\\textcolor{bad css!}{x}",
  "\\frac",
  "\\frac{2}",
  "\\sqrt[3{x}",
  "\\left@x\\right]",
];
