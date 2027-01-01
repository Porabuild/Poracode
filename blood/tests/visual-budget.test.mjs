import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { evaluateBudget, sceneBudget } from "./visual-budget.mjs";
const v1 = {
  min_iou: 0.91,
  max_missing_controls: 3,
  max_geometry_drift_px: 5,
  max_clipped_controls: 1,
  max_hover_oklab_de: 2.4,
};
const base = {
  ...v1,
  max_typography_findings: 0,
  max_control_border_drifts: 0,
  max_control_bg_drifts: 0,
  max_control_fg_drifts: 0,
};
await test("floor and all ceilings are inclusive, tightening only toward parity", () => {
  assert.deepEqual(evaluateBudget(base, base).failures, []);
  for (const key of Object.keys(base)) {
    const better = { ...base, [key]: key === "min_iou" ? 1 : 0 };
    assert.deepEqual(evaluateBudget(base, better).next, better);
    const regression = evaluateBudget(better, { ...base, [key]: base[key] || 1 });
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
  assert.equal((await sceneBudget(key, base, { file })).failures.length, 1);
  await sceneBudget(key, base, { update: true, file });
  const next = { ...base, max_clipped_controls: 0 };
  await sceneBudget(key, next, { update: true, file });
  assert.ok((await sceneBudget(key, base, { update: true, file })).failures.length);
  await sceneBudget(key.replace("dark", "light"), base, { update: true, file });
  assert.deepEqual(JSON.parse(await readFile(file)).scenes[key], next);
});

await test("clean unrecorded contexts pass, dirty ones fail, and recorded limits always apply", () => {
  assert.deepEqual(evaluateBudget(null, base, true).failures, []);
  assert.deepEqual(evaluateBudget(null, base, false).failures, ["unrecorded scene"]);
  assert.equal(evaluateBudget(base, { ...base, min_iou: 0.87 }, true).failures.length, 1);
});

await test("v1 migration preserves every old limit and never budgets away new findings", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "poracode-budget-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "book.json");
  const key = "editor/dark/1280x800/desktop-pwa";
  const other = key.replace("dark", "light");
  const original = JSON.stringify({ version: 1, scenes: { [key]: v1, [other]: v1 } });
  await writeFile(file, original);
  for (const field of Object.keys(base).filter((k) => !(k in v1))) {
    for (const scene of [key, key.replace("editor", "new")]) {
      const current = { ...base, [field]: 1 };
      const result = await sceneBudget(scene, current, { file, update: true });
      assert.ok(result.failures.some((message) => message.includes(field)));
      assert.equal(result.next[field], 0);
      assert.equal(await readFile(file, "utf8"), original);
      assert.throws(() => evaluateBudget(base, { ...base, [field]: 0.5 }));
    }
  }
  await sceneBudget(key, { ...base, min_iou: 0.98 }, { file, update: true });
  const book = JSON.parse(await readFile(file));
  assert.equal(book.version, 2);
  assert.deepEqual(book.scenes[other], base);
  assert.deepEqual(book.scenes[key], { ...base, min_iou: 0.98 });
  assert.equal((await sceneBudget(key, base, { file })).failures.length, 1);
});

await test("a book written by a newer budget version is refused untouched", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "poracode-budget-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "book.json");
  const original = JSON.stringify({ version: 3, scenes: {} });
  await writeFile(file, original);
  for (const update of [false, true])
    await assert.rejects(
      sceneBudget("draft/dark/540x720/electron-native", base, { file, update, clean: true }),
      { code: "ERR_ASSERTION" },
    );
  assert.equal(await readFile(file, "utf8"), original);
});
