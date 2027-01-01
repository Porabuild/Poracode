import { strict as assert } from "node:assert";
import { readFile, rename, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
const path = fileURLToPath(new URL("../parity/visual-budget.json", import.meta.url));
// V1 had no run or per-control evidence. Give every old scene zero
// allowance on those channels, preserving all recorded floors and ceilings.
// Persist the lossless upgrade only on an explicit successful update.
const version = 2;
const exact = {
  max_typography_findings: 0,
  max_control_border_drifts: 0,
  max_control_bg_drifts: 0,
  max_control_fg_drifts: 0,
};
const legacy = [
  "min_iou",
  "max_missing_controls",
  "max_geometry_drift_px",
  "max_clipped_controls",
  "max_hover_oklab_de",
];

const fields = [...legacy, ...Object.keys(exact)];

function validate(metrics, keys = fields) {
  assert.deepEqual(Object.keys(metrics).sort(), [...keys].sort());
  for (const key of keys) {
    const n = metrics[key];
    assert.ok(Number.isFinite(n) && n >= 0, "Invalid " + key);
    if (key.endsWith("_controls") || Object.hasOwn(exact, key)) assert.ok(Number.isSafeInteger(n));
  }
  assert.ok(metrics.min_iou <= 1);
}

export function evaluateBudget(before, current, clean = false) {
  validate(current);
  if (before) validate(before);
  const ceiling = before ?? { ...current, ...exact };
  const next = {},
    failures = !before && !clean ? ["unrecorded scene"] : [];
  for (const key of fields) {
    const n = current[key],
      limit = ceiling[key];
    const worse = key === "min_iou" ? n < limit : n > limit;
    if (worse)
      failures.push(
        key + " " + n + (key === "min_iou" ? " below floor " : " above ceiling ") + limit,
      );
    next[key] = worse ? limit : n;
  }
  return { failures, next };
}

// Unique context keys prevent one size, theme or backend from relaxing another.
export async function sceneBudget(
  key,
  current,
  { update = false, clean = false, file = path } = {},
) {
  assert.match(key, /^[a-z0-9-]+\/(dark|light)\/\d+x\d+\/[a-z0-9-]+$/u);
  const book = JSON.parse(await readFile(file, "utf8"));
  if (book.version === 1) {
    for (const metrics of Object.values(book.scenes)) {
      validate(metrics, legacy);
      Object.assign(metrics, exact);
    }
    book.version = version;
  }
  assert.equal(book.version, version);
  const result = evaluateBudget(book.scenes[key], current, clean);
  if (update && result.failures.every((f) => f === "unrecorded scene")) {
    book.scenes[key] = result.next;
    book.scenes = Object.fromEntries(
      Object.entries(book.scenes).sort(([a], [b]) => a.localeCompare(b)),
    );
    const temp = file + "." + process.pid + ".tmp";
    await writeFile(temp, JSON.stringify(book, null, 2) + "\n");
    await rename(temp, file);
    result.failures = [];
  }
  return { ...result, key, current };
}
