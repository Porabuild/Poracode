import { strict as assert } from "node:assert";
import { test } from "node:test";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";
import { encodeMetalCapture } from "./metal-capture.mjs";

await test("Metal readback encodes linear premultiplied colors as straight PNG and keeps the original", async (t) => {
  const dir = await mkdtemp(join("tmp", "metal-shot-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const raw = join(dir, "original.png");
  const file = join(dir, "straight.png");
  const inputs = [
    15, 28, 234, 255, 0, 0, 0, 0, 154, 154, 155, 89, 188, 137, 0, 128, 1, 2, 3, 85, 0, 0, 0, 100,
  ];
  await sharp(Buffer.from(inputs), { raw: { width: 3, height: 2, channels: 4 } })
    .png()
    .toFile(raw);
  const original = await readFile(raw);
  await encodeMetalCapture(raw, file);
  assert.deepEqual(await readFile(raw), original);
  const { data, info } = await sharp(file).raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([info.width, info.height, info.channels], [3, 2, 4]);
  assert.deepEqual(
    [...data],
    [15, 28, 234, 255, 0, 0, 0, 0, 247, 247, 248, 89, 255, 187, 0, 128, 3, 6, 9, 85, 0, 0, 0, 100],
  );
});
