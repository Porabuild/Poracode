import { strict as assert } from "node:assert";
import { readFile } from "node:fs/promises";

import { byPosition, normalizeLabel, pairBoxes } from "./control-geometry.mjs";

const MISSING = Symbol("missing");
const slanted = (style) => /^(italic|oblique)\b/iu.test(style);
function family(name) {
  const value = normalizeLabel(name).replace(/["']/gu, "");
  // Chromium may return the internal name of a bundled variable cut.
  if (/^geist( variable|tabular)?$/u.test(value)) return "geist";
  if (/^geist ?mono( variable)?$/u.test(value)) return "geist mono";
  return value;
}

// Every digit in a monospaced face already has one advance, with or without tnum.
const monospaced = (name) =>
  /\bmono(space)?\b|^(menlo|monaco|consolas|courier( new)?)$/u.test(family(name));

const named = (value) => typeof value === "string" && value.trim() !== "";
const extent = (a, b) => Math.abs(a.w - b.w) + Math.abs(a.h - b.h);

function inventory(runs) {
  const invalid = "Invalid typography evidence, recapture both images";
  const groups = new Map();
  for (const run of runs) {
    assert.ok(run && typeof run === "object" && typeof run.text === "string", invalid);
    if (run.visible === false || !run.text.trim()) continue;
    // Only a real empty box is skipped; an unreadable size must fail below.
    if ([run.w, run.h].some((size) => Number.isFinite(size) && size <= 0)) continue;
    assert.ok(
      [run.x, run.y, run.w, run.h, run.fontSize, run.fontWeight, run.letterSpacing].every(
        Number.isFinite,
      ) &&
        run.fontSize > 0 &&
        run.fontWeight > 0 &&
        // An absent line pitch is legitimate, an unreadable one disables the check.
        (run.lineHeight == null || (Number.isFinite(run.lineHeight) && run.lineHeight > 0)) &&
        named(run.fontStyle) &&
        named(run.renderedFamily) &&
        typeof run.tabularNums === "boolean",
      invalid,
    );
    const key = normalizeLabel(run.text);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(run);
  }
  for (const group of groups.values()) group.sort(byPosition);
  return groups;
}

export function compareTypography(reference, candidate) {
  const findings = [];
  const after = inventory(candidate);
  const expected = inventory(reference);
  let count = 0;
  for (const [key, refs] of expected) {
    for (const [a, b] of pairBoxes(refs, after.get(key) ?? [], extent)) {
      if (!b) continue;
      count++;
      const add = (kind, field) =>
        findings.push({
          kind,
          text: a.text,
          ref: a[field],
          after: b[field],
          x: b.x,
          y: b.y,
          w: b.w,
          h: b.h,
        });
      if (slanted(a.fontStyle) !== slanted(b.fontStyle)) add("font_style", "fontStyle");
      if (family(a.renderedFamily) !== family(b.renderedFamily))
        add("font_family", "renderedFamily");
      if (Math.abs(a.fontWeight - b.fontWeight) >= 100) add("font_weight", "fontWeight");
      if (Math.abs(a.fontSize - b.fontSize) > 0.5) add("font_size", "fontSize");
      if (
        Number.isFinite(a.lineHeight) &&
        Number.isFinite(b.lineHeight) &&
        Math.abs(a.lineHeight - b.lineHeight) > 1.5
      )
        add("line_height", "lineHeight");
      if (Math.abs(a.letterSpacing - b.letterSpacing) > 0.25)
        add("letter_spacing", "letterSpacing");
      if (a.tabularNums && !b.tabularNums && !monospaced(b.renderedFamily) && /\p{Nd}/u.test(key))
        add("tabular_nums", "tabularNums");
    }
  }
  // Evidence that shares no text proves nothing about the typography, including
  // an empty reference beside a candidate that painted text.
  if (!count && (expected.size || after.size)) {
    const [[first]] = (expected.size ? expected : after).values();
    findings.push({
      kind: "no_matched_text",
      text: first.text,
      ref: reference.length,
      after: candidate.length,
      x: first.x,
      y: first.y,
      w: first.w,
      h: first.h,
    });
  }
  return {
    matched: count,
    reference: reference.length,
    candidate: candidate.length,
    findings,
    status: findings.length ? 2 : 0,
  };
}

export async function inspectTypography(files, required = false) {
  const layouts = await Promise.all(
    files.map(async (file) => {
      try {
        return JSON.parse(await readFile(file.replace(/\.png$/u, ".layout.json"), "utf8"));
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        return MISSING;
      }
    }),
  );
  // Old kit captures have nothing, or a reference-only CSS shorthand dump.
  // Never treat a missing half of a new capture as a clean comparison.
  const [reference, candidate] = layouts;
  const legacy =
    candidate === MISSING &&
    (reference === MISSING ||
      (Array.isArray(reference) &&
        reference.length > 0 &&
        reference.every(
          (run) => run && typeof run === "object" && "font" in run && !("renderedFamily" in run),
        )));
  if (!required && legacy) return null;
  assert.ok(layouts.every(Array.isArray), "Missing typography evidence, recapture both images");
  return compareTypography(reference, candidate);
}

export function describeTypographyFinding(f) {
  const format = (v) => (typeof v === "number" ? Number(v.toFixed(3)) : v);
  return `${f.kind} ${JSON.stringify(f.text)} at (${Math.round(f.x)}, ${Math.round(f.y)}) Blood=${format(f.after)} vs reference=${format(f.ref)}`;
}
