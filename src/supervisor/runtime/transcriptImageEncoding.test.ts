import { randomBytes } from "node:crypto";
import sharp from "sharp";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { RUNTIME_EVENT_MAX_SINGLE_EVENT_BYTES } from "./threadSession/runtimeEventBuffer";
import { createGradientPng } from "./transcriptImage.testFixtures";
import type { RuntimeEvent } from "@/shared/contracts";
import { estimateRuntimeEventBytes } from "@/shared/runtimeEventSize";
import {
  __transcriptImageEncodingTestHooks,
  encodeTranscriptImage,
  encodeTranscriptImages,
  transcriptImageBudgetFor,
  TRANSCRIPT_IMAGE_EVENT_BUDGET_BYTES,
} from "./transcriptImageEncoding";

const WIDTH = 3000;
const HEIGHT = 2000;

function decode(dataUrl: string): { mime: string; bytes: Buffer } {
  const match = /^data:([^;]+);base64,(.*)$/.exec(dataUrl);
  expect(match).not.toBeNull();
  return { mime: match![1]!, bytes: Buffer.from(match![2]!, "base64") };
}

describe("encodeTranscriptImage", () => {
  let noise: Buffer;
  let gradient: Buffer;

  beforeAll(async () => {
    noise = await sharp(randomBytes(WIDTH * HEIGHT * 3), {
      raw: { width: WIDTH, height: HEIGHT, channels: 3 },
    })
      .png({ compressionLevel: 0 })
      .toBuffer();
    gradient = await createGradientPng(WIDTH, HEIGHT);
  }, 30_000);

  it("keeps the event budget well inside the single-event bound once base64 encoded", () => {
    expect((TRANSCRIPT_IMAGE_EVENT_BUDGET_BYTES * 4) / 3 + 64 * 1024).toBeLessThan(
      RUNTIME_EVENT_MAX_SINGLE_EVENT_BYTES,
    );
  });

  it("passes an image that already fits through byte for byte", async () => {
    const png = await sharp({ create: { width: 40, height: 25, channels: 3, background: "blue" } })
      .png()
      .toBuffer();
    const result = await encodeTranscriptImage(png, 1024 * 1024);
    const { mime, bytes } = decode(result!);
    expect(mime).toBe("image/png");
    expect(bytes.equals(png)).toBe(true);
  });

  it.each([
    ["jpeg", "image/jpeg"],
    ["webp", "image/webp"],
    ["gif", "image/gif"],
  ] as const)("passes a fitting %s through with its own media type", async (format, expected) => {
    const source = await sharp({
      create: { width: 32, height: 32, channels: 3, background: "green" },
    })
      .toFormat(format)
      .toBuffer();
    const { mime, bytes } = decode((await encodeTranscriptImage(source, 1024 * 1024))!);
    expect(mime).toBe(expected);
    expect(bytes.equals(source)).toBe(true);
  });

  it("re-encodes random noise above the budget as WebP within the budget", async () => {
    const budget = 400 * 1024;
    expect(noise.length).toBeGreaterThan(budget);
    const { mime, bytes } = decode((await encodeTranscriptImage(noise, budget))!);
    expect(mime).toBe("image/webp");
    expect(bytes.length).toBeLessThanOrEqual(budget);
    const metadata = await sharp(bytes).metadata();
    expect(metadata.format).toBe("webp");
    expect(metadata.width).toBeGreaterThanOrEqual(1024);
  }, 30_000);

  it("keeps the original pixel size when the full-size WebP fits the budget", async () => {
    const budget = 200 * 1024;
    expect(gradient.length).toBeGreaterThan(budget);
    const { mime, bytes } = decode((await encodeTranscriptImage(gradient, budget))!);
    expect(mime).toBe("image/webp");
    expect(bytes.length).toBeLessThanOrEqual(budget);
    const metadata = await sharp(bytes).metadata();
    expect(metadata).toMatchObject({ format: "webp", width: WIDTH, height: HEIGHT });
  }, 30_000);

  it("downscales when the full-size WebP exceeds the budget, never below 1024px", async () => {
    const fullSize = await sharp(gradient).webp({ quality: 85 }).toBuffer();
    const budget = fullSize.length - 1024;
    const result = await encodeTranscriptImage(gradient, budget);
    const { bytes } = decode(result!);
    expect(bytes.length).toBeLessThanOrEqual(budget);
    const metadata = await sharp(bytes).metadata();
    expect(metadata.width).toBeLessThan(WIDTH);
    expect(metadata.width).toBeGreaterThanOrEqual(1024);

    for (const tiny of [2 * 1024, 16 * 1024]) {
      const squeezed = await encodeTranscriptImage(noise, tiny);
      if (squeezed === undefined) continue;
      const decoded = decode(squeezed);
      expect(decoded.bytes.length).toBeLessThanOrEqual(tiny);
      const size = await sharp(decoded.bytes).metadata();
      expect(size.width).toBeGreaterThanOrEqual(1024);
      expect(size.width).toBeLessThan(WIDTH);
    }
  }, 30_000);

  it("gives up instead of exceeding the budget at the 1024px floor", async () => {
    expect(await encodeTranscriptImage(noise, 1024)).toBeUndefined();
  }, 30_000);

  it("does not enlarge a small image that is over a tiny budget", async () => {
    const small = await sharp(randomBytes(512 * 512 * 3), {
      raw: { width: 512, height: 512, channels: 3 },
    })
      .png()
      .toBuffer();
    expect(await encodeTranscriptImage(small, 1024)).toBeUndefined();
  });

  it("rasterizes SVG instead of forwarding its markup", async () => {
    const encoded = await encodeTranscriptImage(
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>'),
      1024 * 1024,
    );
    expect(encoded?.startsWith("data:image/webp;base64,")).toBe(true);
  });

  it("rejects non-image bytes and empty input", async () => {
    expect(await encodeTranscriptImage(Buffer.from("definitely not an image"), 1024 * 1024)).toBe(
      undefined,
    );
    expect(await encodeTranscriptImage(Buffer.alloc(0), 1024)).toBeUndefined();
    expect(await encodeTranscriptImage(Buffer.alloc(4096), 1024 * 1024)).toBeUndefined();
  });

  it("rejects a canvas above the pixel limit even when its file is small", async () => {
    const canvas = await sharp({
      create: { width: 8200, height: 8200, channels: 3, background: "red" },
    })
      .png()
      .toBuffer();
    expect(canvas.length).toBeLessThan(TRANSCRIPT_IMAGE_EVENT_BUDGET_BYTES);
    expect(
      await encodeTranscriptImage(canvas, TRANSCRIPT_IMAGE_EVENT_BUDGET_BYTES),
    ).toBeUndefined();
  }, 30_000);
});

function textEvent(bytes: number): RuntimeEvent {
  return {
    type: "item.completed",
    threadId: "thread",
    itemId: "item",
    payload: { status: "success", text: "x".repeat(bytes) },
  };
}

describe("transcriptImageBudgetFor", () => {
  it("grants the full event budget to a small event", () => {
    expect(transcriptImageBudgetFor(textEvent(1024))).toBe(TRANSCRIPT_IMAGE_EVENT_BUDGET_BYTES);
  });

  it("shrinks the budget for an event that already carries a lot of text", () => {
    const event = textEvent(5_000_000);
    const budget = transcriptImageBudgetFor(event);
    expect(budget).toBeGreaterThan(0);
    expect(budget).toBeLessThan(TRANSCRIPT_IMAGE_EVENT_BUDGET_BYTES);
    // The base64 image plus the rest of the event still fits the bound.
    expect(estimateRuntimeEventBytes(event) + Math.ceil((budget * 4) / 3)).toBeLessThan(
      RUNTIME_EVENT_MAX_SINGLE_EVENT_BYTES,
    );
  });

  it("leaves no room once the event itself reaches the single-event bound", () => {
    expect(transcriptImageBudgetFor(textEvent(RUNTIME_EVENT_MAX_SINGLE_EVENT_BYTES))).toBe(0);
    expect(transcriptImageBudgetFor(textEvent(RUNTIME_EVENT_MAX_SINGLE_EVENT_BYTES - 1024))).toBe(
      0,
    );
  });
});

describe("encodeTranscriptImage bounds", () => {
  afterEach(() => {
    delete __transcriptImageEncodingTestHooks.onEncodeStart;
    delete __transcriptImageEncodingTestHooks.onEncodeEnd;
  });

  it("caps a re-encoded canvas at 16 Mpx and keeps its aspect ratio", async () => {
    const source = await createGradientPng(5000, 5000);
    const budget = 1024 * 1024;
    expect(source.length).toBeGreaterThan(budget);
    const { mime, bytes } = decode((await encodeTranscriptImage(source, budget))!);
    expect(mime).toBe("image/webp");
    expect(bytes.length).toBeLessThanOrEqual(budget);
    const { width, height } = await sharp(bytes).metadata();
    expect(width! * height!).toBeLessThanOrEqual(16 * 1024 * 1024);
    expect(Math.abs(width! - height!)).toBeLessThanOrEqual(1);
  }, 60_000);

  it("runs at most two encodes at once and skips callers past the queue", async () => {
    let running = 0;
    let peak = 0;
    __transcriptImageEncodingTestHooks.onEncodeStart = () => {
      running += 1;
      peak = Math.max(peak, running);
    };
    __transcriptImageEncodingTestHooks.onEncodeEnd = () => {
      running -= 1;
    };
    const source = await createGradientPng(2000, 1300);
    const budget = 64 * 1024;
    expect(source.length).toBeGreaterThan(budget);
    const results = await Promise.all(
      Array.from({ length: 12 }, () => encodeTranscriptImage(source, budget)),
    );
    // Two run, eight wait, and the last two find the queue full.
    expect(results.filter((result) => result === undefined).length).toBeGreaterThanOrEqual(2);
    for (const result of results.filter((entry) => entry !== undefined)) {
      expect(result.startsWith("data:image/webp;base64,")).toBe(true);
    }
    expect(peak).toBe(2);
    expect(running).toBe(0);
    // The gate is free again afterwards.
    expect(await encodeTranscriptImage(source, budget)).toMatch(/^data:image\/webp;base64,/);
  }, 60_000);

  it("releases its slot when an encode fails", async () => {
    const calls: string[] = [];
    __transcriptImageEncodingTestHooks.onEncodeStart = () => calls.push("start");
    __transcriptImageEncodingTestHooks.onEncodeEnd = () => calls.push("end");
    for (let index = 0; index < 5; index += 1) {
      expect(await encodeTranscriptImage(Buffer.from("not an image"), 1024)).toBeUndefined();
    }
    expect(calls).toEqual(Array.from({ length: 5 }, () => ["start", "end"]).flat());
  });
});

describe("encodeTranscriptImage corrupt passthrough", () => {
  it("rejects a PNG truncated to its first 100 bytes", async () => {
    const png = await createGradientPng(300, 200);
    expect(png.length).toBeGreaterThan(100);
    expect(await encodeTranscriptImage(png.subarray(0, 100), 1024 * 1024)).toBeUndefined();
  });

  it("rejects a JPEG truncated to half its length", async () => {
    const jpeg = await sharp(await createGradientPng(300, 200))
      .jpeg()
      .toBuffer();
    expect(
      await encodeTranscriptImage(jpeg.subarray(0, Math.floor(jpeg.length / 2)), 1024 * 1024),
    ).toBeUndefined();
    // The intact file still passes through.
    expect(await encodeTranscriptImage(jpeg, 1024 * 1024)).toBe(
      `data:image/jpeg;base64,${jpeg.toString("base64")}`,
    );
  });
});

describe("encodeTranscriptImages", () => {
  const dataUrl = (mime: string, bytes: Buffer) =>
    `data:${mime};base64,${bytes.toString("base64")}`;
  const decodedBytes = (images: readonly string[]) =>
    images.reduce((sum, image) => sum + decode(image).bytes.length, 0);
  let tiny: Buffer;

  beforeAll(async () => {
    tiny = await sharp({ create: { width: 40, height: 25, channels: 3, background: "blue" } })
      .png()
      .toBuffer();
  });

  it("passes a large image and three tiny ones through in their original order", async () => {
    const big = await createGradientPng(3000, 2000);
    expect(big.length).toBeGreaterThan(1024 * 1024);
    const sources = [tiny, big, tiny, tiny];
    expect(big.length + 3 * tiny.length).toBeLessThanOrEqual(TRANSCRIPT_IMAGE_EVENT_BUDGET_BYTES);
    const images = await encodeTranscriptImages(sources, 4, TRANSCRIPT_IMAGE_EVENT_BUDGET_BYTES);
    expect(images).toEqual(sources.map((source) => dataUrl("image/png", source)));
  }, 30_000);

  it("skips header-invalid sources without letting them use a slot", async () => {
    const invalid = Buffer.from("definitely not an image");
    expect(
      await encodeTranscriptImages([invalid, invalid, invalid, invalid, tiny], 4, 1024 * 1024),
    ).toEqual([dataUrl("image/png", tiny)]);
    const second = await sharp({ create: { width: 8, height: 8, channels: 3, background: "red" } })
      .png()
      .toBuffer();
    expect(
      await encodeTranscriptImages([invalid, tiny, invalid, second, tiny], 2, 1024 * 1024),
    ).toEqual([dataUrl("image/png", tiny), dataUrl("image/png", second)]);
    expect(await encodeTranscriptImages([tiny], 0, 1024 * 1024)).toEqual([]);
  });

  it("refills the slots of images that fail to decode from later sources", async () => {
    // A valid header over truncated data: the header check passes, the decode fails.
    const truncated = tiny.subarray(0, 100);
    expect(
      await encodeTranscriptImages(
        [truncated, truncated, truncated, truncated, tiny],
        4,
        1024 * 1024,
      ),
    ).toEqual([dataUrl("image/png", tiny)]);
  });

  it("keeps the first maxImages of more readable sources, in order", async () => {
    const sources = await Promise.all(
      ["red", "green", "blue", "white", "black", "yellow"].map((background) =>
        sharp({ create: { width: 8, height: 8, channels: 3, background } })
          .png()
          .toBuffer(),
      ),
    );
    expect(await encodeTranscriptImages(sources, 4, 1024 * 1024)).toEqual(
      sources.slice(0, 4).map((source) => dataUrl("image/png", source)),
    );
  });

  it("never exceeds the total budget across the images it returns", async () => {
    const noisy = await sharp(randomBytes(1500 * 1000 * 3), {
      raw: { width: 1500, height: 1000, channels: 3 },
    })
      .png({ compressionLevel: 0 })
      .toBuffer();
    const totalBudget = 1536 * 1024;
    const images = await encodeTranscriptImages([noisy, tiny, noisy], 4, totalBudget);
    expect(images.length).toBeGreaterThan(0);
    expect(decodedBytes(images)).toBeLessThanOrEqual(totalBudget);
    // The tiny image keeps its place between the two re-encoded ones.
    expect(images[1]).toBe(dataUrl("image/png", tiny));
  }, 60_000);
});
