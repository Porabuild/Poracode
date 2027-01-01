import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { evaluateBudget, sceneBudget } from "./visual-budget.mjs";
const base = {
  min_iou: 0.91,
  max_missing_controls: 3,
  max_geometry_drift_px: 5,
  max_clipped_controls: 1,
  max_hover_oklab_de: 2.4,
};
await test("floor and all ceilings are inclusive, tightening only toward parity", () => {
  assert.deepEqual(evaluateBudget(base, base).failures, []);
  for (const key of Object.keys(base)) {
    const better = { ...base, [key]: key === "min_iou" ? 1 : 0 };
    assert.deepEqual(evaluateBudget(base, better).next, better);
    const regression = evaluateBudget(better, base);
    assert.equal(regression.failures.length, 1);
    assert.deepEqual(regression.next, better);
    for (const n of [-1, undefined, NaN, Infinity])
      assert.throws(() => evaluateBudget(base, { ...base, [key]: n }));
  }
});
await test("updates persist only verified improvements and retain other contexts", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "poracode-budget-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "book.json");
  await writeFile(file, JSON.stringify({ version: 1, scenes: {} }));
  const key = "draft/dark/540x720/electron-native";
  assert.equal((await sceneBudget(key, base, false, file)).failures.length, 1);
  await sceneBudget(key, base, true, file);
  const next = { ...base, max_clipped_controls: 0 };
  await sceneBudget(key, next, true, file);
  assert.ok((await sceneBudget(key, base, true, file)).failures.length);
  await sceneBudget(key.replace("dark", "light"), base, true, file);
  assert.deepEqual(JSON.parse(await readFile(file)).scenes[key], next);
});
