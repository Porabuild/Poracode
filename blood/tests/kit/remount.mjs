// Compare pointer gestures within one document, then compare the independently
// mounted rest frames. A layout or paint difference on reload has its own
// evidence and cannot be attributed to whichever button happened to follow it.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { inspectCapture } from "../ui-diff.mjs";

const digest = async (path) =>
  createHash("sha256")
    .update(await readFile(path))
    .digest("hex");
const tree = async (path) => JSON.parse(await readFile(path.replace(/\.png$/u, ".json"), "utf8"));
export async function inspectMounts(job, initial, rows, inspect = inspectCapture) {
  const { which } = rows[0];
  const root = join(job.dir, "states", which);
  const reference = await digest(initial);
  const controls = await tree(initial);
  assert.ok(controls.length >= rows.length, "Incomplete controls in the resting document");
  const distinct = new Map();
  const observations = [];
  for (const row of rows) {
    assert.equal(row.which, which);
    const rest = row.files.rest;
    assert.notEqual(rest, initial);
    assert.deepEqual(
      await tree(rest),
      controls,
      "Changed control tree before hovering " + row.name,
    );
    const hash = await digest(rest);
    if (hash !== reference && !distinct.has(hash)) {
      const sample = "remount-" + String(distinct.size + 1);
      const result = await inspect([initial, rest], join(root, sample), job.dpr);
      distinct.set(hash, {
        sample,
        owner: row.name,
        exit: result.status,
        iou: result.perceptual.summary.fg_iou,
      });
    }
    observations.push({ owner: row.name, hash });
  }
  const variants = Object.fromEntries(distinct);
  const failed = [...distinct.values()].some((entry) => entry.exit !== 0 || entry.iou < 0.996);
  await writeFile(
    join(root, "mounts.json"),
    JSON.stringify({ reference, observations, variants }, null, 2) + "\n",
  );
  console.log(
    "Remount",
    job.surface,
    job.theme,
    job.backend,
    which,
    rows.length,
    "owners",
    distinct.size,
    "variants",
    failed ? "FAIL" : "PASS",
  );
  job.mounts ??= {};
  job.mounts[which] = { count: observations.length, unique: distinct.size, passed: !failed };
}
