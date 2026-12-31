// Pass pkg/ui/web/js from a disposable checkout, or a staged browser bundle.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
const load = (file) => import(pathToFileURL(resolve(process.argv[2], file)).href);
const { readRuns } = await load("render.js");
const { RUN, STRIDE, RUN_BANDED, RUN_CLIP_INDEX, NO_CLIP } = await load("abi.js");
const offset = 16,
  size = 15,
  text = offset + STRIDE.run;
const data = new DataView(new ArrayBuffer(text + 10));
data.setUint8(offset + RUN.align, RUN_BANDED | RUN_CLIP_INDEX);
data.setUint32(offset + RUN.clip, NO_CLIP, true);
data.setUint16(offset + RUN.sizeMilli, size * 16, true);
data.setUint32(offset + RUN.byteLen, 1, true);
data.setUint8(text, 65);
for (const [bits, em] of [
  [0, 0],
  [51, 51],
  [51 | 512 | 1024, -51],
  [300, 388],
  [511 | 1024, -1021],
]) {
  for (const scale of [1, 2.5]) {
    data.setUint32(offset + RUN.clip + 4, 0x80000013 | (bits << 8) | (360 << 19), true);
    data.setFloat32(offset + RUN.clip + 8, scale, true);
    const [run] = readRuns(data.buffer, offset, 1, text, 1);
    assert.equal(run.letterSpacing, (em / 4096) * size * scale);
    assert.equal(run.band, 19);
    assert.equal(run.tabularDigits, Boolean(bits & 512));
    assert.equal(run.text, "A");
  }
}
data.setUint8(offset + RUN.align, 0);
const [plain] = readRuns(data.buffer, offset, 1, text, 1);
assert.equal(plain.letterSpacing, 0);
assert.equal(plain.band, 0);
assert.equal(plain.tabularDigits, false);
console.log("Passed signed, scaled and legacy run tracking with independent band and pitch bits");
