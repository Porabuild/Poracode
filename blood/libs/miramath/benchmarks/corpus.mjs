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
  "\\begin{array}{x}a\\end{array}",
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

// Keep timed inputs stable while adding targeted differential regressions.
export const regressions = [
  "a\\bmod b",
  "n\\mod{p}",
  "n\\pod{p}",
  "\\operatorname*X_i",
  "\\operatorname* X_i",
  "\\operatorname*{argmax}_{x} P(x)",
  "{\\bf ABC}D",
  "{\\rm abc}x",
  "{\\cal ABC}+D",
  "1+2\\scriptstyle x",
  "f'^2",
  "\\acute{x}+\\grave{y}",
  "\\smallint_0^1",
  "\\intop_0^1",
  "\\oiint",
  "\\oiiint",
  "\\begin{array}{cc}x&y\\end{array}",
  "\\begin{array}{l|r}a&bc\\\\de&f\\end{array}",
  "\\begin{gathered}\\sum_i x_i\\\\b\\end{gathered}",
  "\\begin{darray}{lr}\\sum_i a_i&b\\end{darray}",
].flatMap((tex) => [false, true].map((displayMode) => ({ tex, displayMode })));
