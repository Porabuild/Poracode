import sharp from "sharp";

// Blood v0.0.25 ui_metal_read_pixels returns sRGB(linearRGB * alpha).
// hero.capture v0.2.0 swizzles BGRA into RGBA without changing that encoding.
// Use the same linear-light division as ui_metal_save_png before encoding
// straight-alpha PNG for comparisons with Chromium. Keep the raw file too.
// Match Metal's float32 rounding on each step. A double-precision
// intermediate changes the final byte for some low-alpha texels.
const f32 = Math.fround;
const offset = f32(0.055),
  scale = f32(1.055),
  slope = f32(12.92),
  power = f32(2.4);
const table = new Uint8Array(256 * 256);
for (let value = 0; value < 256; value++) {
  const x = f32(value / 255);
  const linear = x <= 0.04045 ? f32(x / slope) : f32(f32(f32(x + offset) / scale) ** power);
  for (let a = 1; a < 255; a++) {
    const y = Math.min(1, f32(linear / f32(a / 255)));
    const encoded =
      y <= 0.0031308 ? f32(slope * y) : f32(f32(scale * f32(y ** f32(1 / power))) - offset);
    table[a * 256 + value] = Math.round(f32(encoded * 255));
  }
}

// UPSTREAM(bloodheroui/metal-png): encodeMetalCapture converts the Metal readback to a straight-alpha PNG.
export async function encodeMetalCapture(rawFile, png) {
  const { data, info } = await sharp(rawFile)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  for (let i = 0; i < data.length; i += 4) {
    const alpha = data[i + 3];
    if (alpha === 255) continue;
    const start = alpha * 256;
    data[i] = table[start + data[i]];
    data[i + 1] = table[start + data[i + 1]];
    data[i + 2] = table[start + data[i + 2]];
  }
  await sharp(data, { raw: info }).png().toFile(png);
}
