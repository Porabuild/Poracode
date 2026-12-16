import { isIP } from "node:net";
import { isAbsolute } from "node:path";
import { isRecord } from "@/shared/plugins/marketplaces";
import { findPluginManifest } from "./packageCompatibility";

const MAX_BYTES = 256 * 1024;
const MAX_LOCAL_ARTWORK_BYTES = 10 * 1024 * 1024;
export type NativePluginArtworkRequest =
  | { readonly url: string }
  | { readonly root: string; readonly path: string; readonly maxBytes: number };
type NativePluginArtworkReader = (input: NativePluginArtworkRequest) => Promise<Buffer>;
let nativeArtworkReader: NativePluginArtworkReader | undefined;

/** Installed by the supervisor's private native-host channel. */
export function bindNativePluginArtwork(reader: NativePluginArtworkReader): () => void {
  nativeArtworkReader = reader;
  return () => {
    if (nativeArtworkReader === reader) nativeArtworkReader = undefined;
  };
}

function readNativeArtwork(input: NativePluginArtworkRequest): Promise<Buffer> {
  if (!nativeArtworkReader) throw new Error("Native plugin artwork service is unavailable.");
  return nativeArtworkReader(input);
}

/** Fetches artwork through hostd's pinned public HTTPS operation. */
export function downloadPluginArtwork(value: string): Promise<Buffer> {
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    url.hash ||
    isIP(url.hostname) ||
    url.hostname.startsWith("[")
  )
    throw new Error("Unsupported artwork URL.");
  return Promise.resolve()
    .then(() => readNativeArtwork({ url: url.toString() }))
    .then((bytes) => {
      if (bytes.length > MAX_BYTES) throw new Error("Artwork exceeds size limit.");
      return bytes;
    });
}

export async function readArtworkFile(
  root: string,
  path: string,
  maxBytes = MAX_BYTES,
): Promise<Buffer> {
  if (isAbsolute(path) || /^[a-z][a-z0-9+.-]*:/iu.test(path))
    throw new Error("Unsupported artwork path.");
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_LOCAL_ARTWORK_BYTES)
    throw new Error("Artwork exceeds size limit.");
  const bytes = await readNativeArtwork({ root, path, maxBytes });
  if (bytes.length > maxBytes) throw new Error("Artwork exceeds size limit.");
  return bytes;
}

export function artworkDeclarations(value: unknown): string[] {
  if (!isRecord(value)) return [];
  const metadata = isRecord(value.interface) ? value.interface : {};
  return [metadata.logo, metadata.composerIcon, value.icon].filter(
    (item): item is string => typeof item === "string" && item.length > 0 && item.length <= 2048,
  );
}

export async function packageArtworkDeclarations(root: string): Promise<string[]> {
  const manifest = findPluginManifest(root);
  return manifest
    ? artworkDeclarations(JSON.parse((await readArtworkFile(root, manifest)).toString("utf8")))
    : [];
}

export async function loadPluginArtwork(
  root: string,
  declarations: string[],
): Promise<string | undefined> {
  if (declarations.length === 0) return undefined;
  // S4: `sharp` is a ~30 MB native module; load it only when a plugin actually
  // has artwork to rasterize instead of at supervisor startup.
  const { default: sharp } = await import("sharp");
  for (const declaration of declarations.slice(0, 3)) {
    try {
      const bytes = /^https:/iu.test(declaration)
        ? await downloadPluginArtwork(declaration)
        : await readArtworkFile(root, declaration);
      // Rasterize isolated SVG input without allowing embedded resources or author markup in the UI.
      const text = bytes.toString("utf8");
      const svg = /<svg[\s>]/iu.test(text);
      const raster =
        bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
        bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255])) ||
        bytes.subarray(0, 4).toString() === "GIF8" ||
        (bytes.subarray(0, 4).toString() === "RIFF" && bytes.subarray(8, 12).toString() === "WEBP");
      if (!svg && !raster) continue;
      if (svg && /<!|<image\b|<foreignObject\b|url\s*\(|(?:href|src)\s*=\s*["'](?!#)/iu.test(text))
        continue;
      const png = await sharp(bytes, {
        limitInputPixels: 4_194_304,
        failOn: "warning",
      })
        .resize(64, 64, { fit: "inside", withoutEnlargement: true })
        .png()
        .toBuffer();
      if (png.length <= 24_000) return `data:image/png;base64,${png.toString("base64")}`;
    } catch {
      /* Optional artwork never blocks browsing or installing a plugin. */
    }
  }
  return undefined;
}
