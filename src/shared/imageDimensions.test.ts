import fixtures from "./fixtures/image-dimensions.json";
import { describe, expect, it } from "vitest";
import { readImageDimensions } from "./imageDimensions";

const PORTRAIT_DIMS = { width: 164, height: 236 };
const LANDSCAPE_DIMS = { width: 236, height: 164 };

const pngExifFixtures: Record<string, string> = fixtures.pngExifOrientation;
const jpegExifFixtures: Record<string, string> = fixtures.jpegExifOrientation;
const webpExifFixtures: Record<string, string> = fixtures.webpExifOrientation;

const PNG_EXIF_ROWS = [
  [1, PORTRAIT_DIMS],
  [3, PORTRAIT_DIMS],
  [5, LANDSCAPE_DIMS],
  [6, LANDSCAPE_DIMS],
  [7, LANDSCAPE_DIMS],
  [8, LANDSCAPE_DIMS],
] as const;
const JPEG_EXIF_ROWS = [
  [1, PORTRAIT_DIMS],
  [4, PORTRAIT_DIMS],
  [6, LANDSCAPE_DIMS],
  [8, LANDSCAPE_DIMS],
] as const;
const WEBP_EXIF_ROWS = [
  [2, PORTRAIT_DIMS],
  [6, LANDSCAPE_DIMS],
] as const;

function fixtureDataUrl(group: Record<string, string>, orientation: number): string {
  const dataUrl = group[String(orientation)];
  if (dataUrl === undefined) {
    throw new Error(`missing image fixture for orientation ${orientation}`);
  }
  return dataUrl;
}

function buildBigEndianJpegWithXmpAndExif(
  width: number,
  height: number,
  orientation: number,
): Buffer {
  const xmpPayload = Buffer.concat([
    Buffer.from("http://ns.adobe.com/xap/1.0/\0", "ascii"),
    Buffer.alloc(12_000, 0x20),
  ]);
  const app1Xmp = Buffer.alloc(4 + xmpPayload.length);
  app1Xmp[0] = 0xff;
  app1Xmp[1] = 0xe1;
  app1Xmp.writeUInt16BE(2 + xmpPayload.length, 2);
  xmpPayload.copy(app1Xmp, 4);

  const tiff = Buffer.alloc(26);
  tiff.write("MM", 0, "ascii");
  tiff.writeUInt16BE(0x002a, 2);
  tiff.writeUInt32BE(8, 4);
  tiff.writeUInt16BE(1, 8);
  tiff.writeUInt16BE(0x0112, 10);
  tiff.writeUInt16BE(3, 12);
  tiff.writeUInt32BE(1, 14);
  tiff.writeUInt16BE(orientation, 18);
  const exifPayload = Buffer.concat([Buffer.from("Exif\0\0", "ascii"), tiff]);
  const app1Exif = Buffer.alloc(4 + exifPayload.length);
  app1Exif[0] = 0xff;
  app1Exif[1] = 0xe1;
  app1Exif.writeUInt16BE(2 + exifPayload.length, 2);
  exifPayload.copy(app1Exif, 4);

  const sof0 = Buffer.from([
    0xff,
    0xc0,
    0x00,
    0x0b,
    0x08,
    (height >> 8) & 0xff,
    height & 0xff,
    (width >> 8) & 0xff,
    width & 0xff,
    0x01,
    0x01,
    0x11,
    0x00,
  ]);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xff]),
    app1Xmp,
    sof0,
    app1Exif,
    Buffer.from([0xff, 0xd9]),
  ]);
}

describe("readImageDimensions", () => {
  it.each(PNG_EXIF_ROWS)("applies PNG eXIf orientation %i", (orientation, expected) => {
    expect(
      readImageDimensions(fixtureDataUrl(pngExifFixtures, orientation), {
        kind: "dataUrl",
        mime: "image/png",
      }),
    ).toEqual(expected);
  });

  it.each(JPEG_EXIF_ROWS)("applies JPEG EXIF orientation %i", (orientation, expected) => {
    expect(
      readImageDimensions(fixtureDataUrl(jpegExifFixtures, orientation), {
        kind: "dataUrl",
        mime: "image/jpeg",
      }),
    ).toEqual(expected);
  });

  it("handles big-endian TIFF EXIF after a large XMP APP1 segment and SOF0", () => {
    const jpeg = buildBigEndianJpegWithXmpAndExif(1640, 2360, 6);
    expect(
      readImageDimensions(jpeg.toString("base64"), { kind: "base64", mime: "image/jpeg" }),
    ).toEqual({ width: 2360, height: 1640 });
  });

  it.each(WEBP_EXIF_ROWS)("applies WebP VP8X EXIF orientation %i", (orientation, expected) => {
    expect(
      readImageDimensions(fixtureDataUrl(webpExifFixtures, orientation), {
        kind: "dataUrl",
        mime: "image/webp",
      }),
    ).toEqual(expected);
  });

  it("reads unoriented lossless WebP dimensions", () => {
    expect(
      readImageDimensions(fixtures.webpLossless, { kind: "dataUrl", mime: "image/webp" }),
    ).toEqual({ width: 90, height: 40 });
  });

  it("reads unoriented GIF dimensions", () => {
    expect(readImageDimensions(fixtures.gif, { kind: "dataUrl", mime: "image/gif" })).toEqual({
      width: 50,
      height: 30,
    });
  });

  it("reads raw SVG dimensions", () => {
    expect(
      readImageDimensions('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 180"/>', {
        kind: "rawSvg",
        mime: "image/svg+xml",
      }),
    ).toEqual({ width: 320, height: 180 });
  });
});
