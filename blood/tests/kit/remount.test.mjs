import { test } from "node:test";
import { strict as assert } from "node:assert";
import { join, dirname } from "node:path";
import { mkdtemp, mkdir, writeFile, rm, readFile } from "node:fs/promises";
import { inspectMounts } from "./remount.mjs";

async function cases(t, which = "blood") {
  const parent = join(process.cwd(), "tmp/blood");
  await mkdir(parent, { recursive: true });
  const dir = await mkdtemp(join(parent, "audit-remount-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, "states", which);
  const owners = ["a", "b", "c"];
  const tree = owners.map((label, i) => ({
    x: i * 15,
    y: 1,
    w: 15,
    h: 20,
    label,
    role: "button",
    text: label,
  }));
  const put = async (name, value) => {
    const file = join(root, name + ".png");
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, value);
    await writeFile(file.replace(/\.png$/u, ".json"), JSON.stringify(tree));
    return file;
  };
  const initial = await put("initial", "same pixels");
  const rows = [];
  for (const name of owners)
    rows.push({
      name,
      which,
      files: { rest: await put(name + "/rest", name === "a" ? "same pixels" : "other pixels") },
    });
  const job = { dir, dpr: 3, surface: "mobile-pwa", backend: "webgpu", theme: "dark" };
  return { job, initial, rows, root };
}

await test("same-document rest records every owner and separately checks each changed rendering once", async (t) => {
  const { job, initial, rows, root } = await cases(t);
  const calls = [];
  await inspectMounts(job, initial, rows, async (pair, out, dpr) => {
    calls.push({ pair, out, dpr });
    return { status: 0, perceptual: { summary: { fg_iou: 0.999 } } };
  });
  assert.deepEqual(calls, [
    { pair: [initial, rows[1].files.rest], out: join(root, "remount-1"), dpr: 3 },
  ]);
  assert.deepEqual(job.mounts.blood, { count: 3, unique: 1, passed: true });
  const report = JSON.parse(await readFile(join(root, "mounts.json"), "utf8"));
  assert.equal(report.observations.length, 3);
  assert.equal(report.observations[0].hash, report.reference);
  assert.equal(report.observations[1].hash, report.observations[2].hash);
});
await test("a remount may never hide a changed tree, failed pixel gate or lower overlap", async (t) => {
  for (const which of ["ref", "blood"]) {
    const { job, initial, rows } = await cases(t, which);
    for (const [status, fg_iou] of [
      [2, 1],
      [0, 0.995],
    ]) {
      await inspectMounts(job, initial, rows, async () => ({
        status,
        perceptual: { summary: { fg_iou } },
      }));
      assert.equal(job.mounts[which].passed, false);
    }
    await writeFile(rows[0].files.rest.replace(/\.png$/u, ".json"), "[]");
    await assert.rejects(inspectMounts(job, initial, rows), /Changed control tree/u);
    rows[0].files.rest = initial;
    await assert.rejects(inspectMounts(job, initial, rows), assert.AssertionError);
  }
});
