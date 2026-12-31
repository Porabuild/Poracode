// UIDiff's whole-screen foreground mask can miss a single pixel at
// a stroke crossing. Sample the center and an arm in authored grid units.
import { strict as assert } from "node:assert";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";

const delta = (a, b) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));

async function measure(path, job) {
  const { data, info } = await sharp(path)
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const { width, height, dpr } = job;
  assert.equal(info.width, width * dpr);
  assert.equal(info.height, height * dpr);
  const read = (x, y) => {
    const at = (Math.floor(y * dpr) * info.width + Math.floor(x * dpr)) * 3;
    return Array.from(data.subarray(at, at + 3));
  };
  const x = width / 2 - 140,
    y = height / 2 - 80;
  const background = read(x - 10, y - 10);
  const sample = (dx, dy) => read(x + dx, y + dy);
  const center = sample(0, 40);
  const arms = [sample(-4, 40), sample(4, 40), sample(0, 36), sample(0, 44)];
  const widths = [];
  for (let col = 0; col < 6; col++) {
    const cx = x + 40 * col,
      cy = y - 4;
    const full = delta(read(cx, cy), background);
    let sum = 0;
    for (let i = -5 * dpr; i < 5 * dpr; i++)
      sum += delta(read(cx + (i + 0.5) / dpr, cy), background);
    widths.push(sum / (full * dpr));
  }
  return { center, arms, widths, background };
}

export async function inspectIconInk(job) {
  const reference = await measure(job.ref, job);
  const blood = await measure(job.after, job);
  const equalInk = [reference, blood].every(
    (r) => delta(r.center, r.background) > 24 && r.arms.every((c) => delta(r.center, c) <= 1),
  );
  const colorDelta = delta(reference.center, blood.center);
  const maxWidthError = Math.max(...reference.widths.map((w, i) => Math.abs(w - blood.widths[i])));
  const distinct = [reference, blood].every((r) =>
    r.widths.every((w, i) => Number.isFinite(w) && w > 0 && (!i || w > r.widths[i - 1])),
  );
  const report = { reference, blood, equalInk, colorDelta, maxWidthError, distinct };
  await writeFile(join(job.dir, "icon-ink.json"), JSON.stringify(report, null, 2) + "\n");
  return report;
}
