import { strict as assert } from "node:assert";
import { readFile } from "node:fs/promises";

const normalize = (s) => s.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
const position = (a, b) => a.y - b.y || a.x - b.x || a.w - b.w || a.h - b.h;
const slanted = (style) => /^(italic|oblique)\b/iu.test(style);
function family(name) {
  const value = normalize(name).replace(/["']/gu, "");
  // Chromium may return the internal name of a bundled variable cut.
  if (/^geist( variable|tabular)?$/u.test(value)) return "geist";
  if (/^geist ?mono( variable)?$/u.test(value)) return "geist mono";
  return value;
}

// Every digit in a monospaced face already has one advance, with or without tnum.
const monospaced = (name) =>
  /\bmono(space)?\b|^(menlo|monaco|consolas|courier( new)?)$/u.test(family(name));

function inventory(runs) {
  const groups = new Map();
  for (const run of runs) {
    if (run.visible === false || !run.text.trim() || run.w <= 0 || run.h <= 0) continue;
    assert.ok(
      [run.x, run.y, run.w, run.h, run.fontSize, run.fontWeight, run.letterSpacing].every(
        Number.isFinite,
      ) &&
        run.fontStyle &&
        run.renderedFamily &&
        typeof run.tabularNums === "boolean",
      "Invalid typography evidence, recapture both images",
    );
    const key = normalize(run.text);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(run);
  }
  for (const group of groups.values()) group.sort(position);
  return groups;
}

// Consume exact boxes first. Choose the closest remaining pair globally
// within a label, so a missing repeated row cannot steal the next row.
function* matched(refs, candidates) {
  const pending = [];
  for (const ref of refs) {
    const index = candidates.findIndex((after) => position(ref, after) === 0);
    if (index >= 0) yield [ref, candidates.splice(index, 1)[0]];
    else pending.push(ref);
  }
  const edges = pending.flatMap((ref, i) =>
    candidates.map((after, j) => ({
      i,
      j,
      distance: Math.abs(ref.x - after.x) + Math.abs(ref.y - after.y),
      extent: Math.abs(ref.w - after.w) + Math.abs(ref.h - after.h),
    })),
  );
  edges.sort((a, b) => a.distance - b.distance || a.extent - b.extent);
  for (const { i, j } of edges) {
    if (!pending[i] || !candidates[j]) continue;
    yield [pending[i], candidates[j]];
    pending[i] = candidates[j] = null;
  }
}

export function compareTypography(reference, candidate) {
  const findings = [];
  const after = inventory(candidate);
  const expected = inventory(reference);
  let count = 0;
  for (const [key, refs] of expected) {
    for (const [a, b] of matched(refs, after.get(key) ?? [])) {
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
  // Evidence that shares no text proves nothing about the typography.
  if (!count && expected.size) {
    const [[first]] = expected.values();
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
        return null;
      }
    }),
  );
  // Old kit captures have at most a reference-only CSS shorthand dump.
  // Never treat a missing half of a new capture as a clean comparison.
  if (!required && !layouts[1] && (!layouts[0] || layouts[0].every((run) => "font" in run)))
    return null;
  assert.ok(layouts.every(Array.isArray), "Missing typography evidence, recapture both images");
  return compareTypography(...layouts);
}

export function describeTypographyFinding(f) {
  const format = (v) => (typeof v === "number" ? Number(v.toFixed(3)) : v);
  return `${f.kind} ${JSON.stringify(f.text)} at (${Math.round(f.x)}, ${Math.round(f.y)}) Blood=${format(f.after)} vs reference=${format(f.ref)}`;
}
