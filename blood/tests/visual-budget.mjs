import { strict as assert } from "node:assert";
import { readFile, rename, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
const path = fileURLToPath(new URL("../parity/visual-budget.json", import.meta.url));
const fields = [
  "min_iou",
  "max_missing_controls",
  "max_geometry_drift_px",
  "max_clipped_controls",
  "max_hover_oklab_de",
];

function validate(metrics) {
  assert.deepEqual(Object.keys(metrics).sort(), [...fields].sort());
  for (const key of fields) {
    const n = metrics[key];
    assert.ok(Number.isFinite(n) && n >= 0, "Invalid " + key);
    if (key.endsWith("_controls")) assert.ok(Number.isSafeInteger(n));
  }
  assert.ok(metrics.min_iou <= 1);
}

export function evaluateBudget(before, current, clean = false) {
  validate(current);
  if (!before) return { failures: clean ? [] : ["unrecorded scene"], next: current };
  validate(before);
  const next = {},
    failures = [];
  for (const key of fields) {
    const n = current[key],
      limit = before[key];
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
  assert.equal(book.version, 1);
  const result = evaluateBudget(book.scenes[key], current, clean);
  if (update && (!book.scenes[key] || !result.failures.length)) {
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
