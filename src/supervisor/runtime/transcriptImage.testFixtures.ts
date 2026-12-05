import sharp from "sharp";

/**
 * A smooth RGB gradient PNG. It is large as a PNG (about 1 MiB at 3000x2000)
 * yet compresses to a few dozen KiB as WebP, so it separates "over the byte
 * budget" from "needs fewer pixels".
 */
export async function createGradientPng(width: number, height: number): Promise<Buffer> {
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 3;
      raw[offset] = (x * 255) / width;
      raw[offset + 1] = (y * 255) / height;
      raw[offset + 2] = ((x + y) * 255) / (width + height);
    }
  }
  return await sharp(raw, { raw: { width, height, channels: 3 } })
    .png()
    .toBuffer();
}
