// Approved reference cases for two supplemental, translucent WebGPU
// captions. The browser compositor dithers even when the frame is at rest.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import sharp from "sharp";

const frames = new Map([
  ["desktop-pwa/dark/1280x800/webgpu/hints/new-thread", "new-thread.png"],
  ["desktop-pwa/light/1280x800/webgpu/hints/rail-home", "home.png"],
]);

const digest = (data) => createHash("sha256").update(data).digest("hex");

// No mask, cropping, alignment, resampling, or change in alpha. The two
// fixtures are real 2x captures, never inputs to the application or uidiff.
export function compareInk(expected, actual) {
  if (actual.length !== expected.length || !expected.length || expected.length % 4) return null;
  let changed = 0;
  for (let i = 0; i < actual.length; i += 4) {
    if (expected[i + 3] !== actual[i + 3]) return null;
    const d = Math.max(
      Math.abs(expected[i] - actual[i]),
      Math.abs(expected[i + 1] - actual[i + 1]),
      Math.abs(expected[i + 2] - actual[i + 2]),
    );
    if (d > 1) return null;
    if (d) changed++;
  }
  return changed * 1000 <= expected.length / 4 ? changed : null;
}

export async function replayFrame(key, approved, file) {
  const name = frames.get(key);
  if (!name) return null;
  const original = await readFile(new URL("./reviewed/" + name, import.meta.url));
  if (digest(original) !== approved) return null;
  const live = await readFile(file);
  const decode = async (bytes) => {
    const { info, data } = await sharp(bytes)
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    return info.width === 2560 && info.height === 1600 && info.channels === 4 ? data : null;
  };
  const expected = await decode(original);
  const actual = await decode(live);
  if (!expected || !actual) return null;
  const pixels = compareInk(expected, actual);
  return pixels === null ? null : { candidate: digest(live), pixels };
}
