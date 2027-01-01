import assert from "node:assert/strict";
import sharp from "sharp";

// Quantized frame palettes can omit a single dark hover row. Sample the
// dominant painted RGB inside each actual target, excluding its border.
async function fill(file, rect, scale) {
  const { x, y, w, h } = rect;
  const inset = Math.min(3, w / 5, h / 5);
  const image = sharp(file);
  const size = await image.metadata();
  const left = Math.max(0, Math.round((x + inset) * scale));
  const top = Math.max(0, Math.round((y + inset) * scale));
  const width = Math.min(size.width, Math.round((x + w - inset) * scale)) - left;
  const height = Math.min(size.height, Math.round((y + h - inset) * scale)) - top;
  if (!(width > 0 && height > 0)) return null;
  const pixels = await image
    .extract({ left, top, width, height })
    .removeAlpha()
    .toColourspace("srgb")
    .raw()
    .toBuffer();
  const counts = new Map();
  let max = 0,
    rgb;
  for (let i = 0; i < pixels.length; i += 3) {
    const value = pixels.readUIntBE(i, 3);
    const count = 1 + (counts.get(value) ?? 0);
    counts.set(value, count);
    if (count > max) {
      max = count;
      rgb = [...pixels.subarray(i, i + 3)];
    }
  }
  assert.ok(rgb);
  return rgb;
}
function oklab(rgb) {
  const [r, g, b] = rgb
    .map((c) => c / 255)
    .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}
export async function compareFill(files, targets, scale) {
  assert.equal(targets.length, 2);
  const colors = await Promise.all(files.map((file, i) => fill(file, targets[i], scale)));
  if (colors.includes(null))
    return { status: 2, reason: "Empty visible fill", side: colors[0] ? "blood" : "reference" };
  const [a, b] = colors.map(oklab);
  const delta = 100 * Math.hypot(...a.map((v, i) => v - b[i]));
  const [ref, after] = colors.map((rgb) => "#" + Buffer.from(rgb).toString("hex"));
  return { ref, after, oklab_de: delta, status: delta >= 2.5 ? 2 : 0 };
}
