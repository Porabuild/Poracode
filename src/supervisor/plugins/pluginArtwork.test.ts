import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  artworkDeclarations,
  bindNativePluginArtwork,
  downloadPluginArtwork,
  loadPluginArtwork,
  readArtworkFile,
  type NativePluginArtworkRequest,
} from "./pluginArtwork";

const files = new Map<string, Buffer>();
const calls: NativePluginArtworkRequest[] = [];
let unbind: (() => void) | undefined;
const root = "/plugins/example";
const svg = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><path fill="#55aaff" d="M0 0h32v32H0z"/></svg>',
);

describe("plugin artwork", () => {
  beforeEach(() => {
    files.clear();
    calls.length = 0;
    unbind = bindNativePluginArtwork(async (input) => {
      calls.push(input);
      if ("url" in input) return Buffer.from("remote image");
      const bytes = files.get(input.path);
      if (!bytes) throw new Error("Artwork path is missing or outside package root.");
      if (bytes.length > input.maxBytes) throw new Error("Artwork exceeds size limit.");
      return bytes;
    });
  });

  afterEach(() => {
    unbind?.();
    unbind = undefined;
  });

  it("uses authored logo/composerIcon/icon declarations in priority order", () => {
    expect(
      artworkDeclarations({
        icon: "fallback.png",
        interface: { logo: "logo.png", composerIcon: "glyph.svg" },
      }),
    ).toEqual(["logo.png", "glyph.svg", "fallback.png"]);
    expect(artworkDeclarations({ icon: {}, interface: { logo: "x".repeat(2049) } })).toEqual([]);
  });

  it("rasterizes contained authored artwork to a bounded PNG and skips missing preferred assets", async () => {
    files.set("./icon.svg", svg);
    const icon = await loadPluginArtwork(root, ["missing.png", "./icon.svg"]);
    expect(icon).toMatch(/^data:image\/png;base64,/u);
    const metadata = await sharp(Buffer.from(icon!.split(",")[1]!, "base64")).metadata();
    expect(metadata.format).toBe("png");
    expect(metadata.width).toBeLessThanOrEqual(64);
    expect(calls.map((call) => ("path" in call ? call.path : call.url))).toEqual([
      "missing.png",
      "./icon.svg",
    ]);
  });

  it("delegates contained file reads and their byte bound to native host", async () => {
    files.set("large.png", Buffer.alloc(16));
    await expect(readArtworkFile(root, "large.png", 8)).rejects.toThrow("size limit");
    expect(calls).toEqual([{ root, path: "large.png", maxBytes: 8 }]);
  });

  it("does not render SVG external resources or oversized decoded images", async () => {
    for (const [index, unsafeSvg] of [
      '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://example.org/pixel"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject>author content</foreignObject></svg>',
      '<!DOCTYPE svg><svg xmlns="http://www.w3.org/2000/svg"/>',
      '<svg xmlns="http://www.w3.org/2000/svg" width="10000" height="10000"/>',
    ].entries()) {
      files.set(`unsafe-${index}.svg`, Buffer.from(unsafeSvg));
      expect(await loadPluginArtwork(root, [`unsafe-${index}.svg`])).toBeUndefined();
    }
  });

  it("routes remote downloads through native hostd and validates URLs before dispatch", async () => {
    await expect(downloadPluginArtwork("https://images.example/icon.png")).resolves.toEqual(
      Buffer.from("remote image"),
    );
    expect(calls).toEqual([{ url: "https://images.example/icon.png" }]);
    for (const url of [
      "http://example.org/icon.png",
      "https://user:password@example.org/icon",
      "https://127.0.0.1/icon",
      "https://[::1]/icon",
      "https://example.org:444/icon",
    ]) {
      expect(() => downloadPluginArtwork(url)).toThrow("Unsupported artwork URL");
    }
    expect(calls).toHaveLength(1);
  });

  it("has no Node filesystem fallback when the native service is not bound", async () => {
    unbind?.();
    unbind = undefined;
    await expect(readArtworkFile(root, "icon.svg")).rejects.toThrow(
      "Native plugin artwork service is unavailable.",
    );
  });
});
