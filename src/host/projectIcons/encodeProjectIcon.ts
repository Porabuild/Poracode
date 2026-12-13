import { readFileSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import type { ProjectLocation } from "@/shared/contracts";
import {
  isValidProjectIconDataUrl,
  MAX_PROJECT_ICON_DATA_URL_BYTES,
  resolveProjectIconPath,
  type ProjectIconSpec,
} from "@/shared/projectIcon";
import { getProjectFsPath } from "@/shared/wsl";
import {
  pickDirectoryIconFile,
  resolveContainedFile,
  scanProjectIconCandidates,
} from "./discoverProjectIcon";

const MAX_SVG_BYTES = 64 * 1024;
const MAX_RASTER_BYTES = 8 * 1024 * 1024;
const MAX_RASTER_SIDE = 4096;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const RASTERS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const ICNS_ORDER = ["ic07", "ic13", "ic08", "ic12", "ic14", "ic09", "ic11", "ic10"] as const;

type SharpFn = (typeof import("sharp"))["default"];
let sharpLoader: Promise<SharpFn | null> | null = null;

function loadSharp(): Promise<SharpFn | null> {
  if (!sharpLoader) {
    sharpLoader = import("sharp").then((mod) => mod.default).catch(() => null);
  }
  return sharpLoader;
}

function pngDimensions(bytes: Buffer): { width: number; height: number } | null {
  if (bytes.byteLength < 24 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  if (bytes.subarray(12, 16).toString("ascii") !== "IHDR") return null;
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  return width > 0 && height > 0 ? { width, height } : null;
}

function mimeForExtension(ext: string): string | null {
  switch (ext) {
    case ".svg":
      return "image/svg+xml";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".ico":
      return "image/x-icon";
    default:
      return null;
  }
}

function toDataUrl(mime: string, bytes: Buffer): string {
  return `data:${mime};base64,${bytes.toString("base64")}`;
}

/** Extract the best embedded PNG chunk from a macOS `.icns` container. */
export function extractIcnsPng(bytes: Buffer, maxDataUrlBytes: number): Buffer | null {
  if (bytes.byteLength < 8 || bytes.subarray(0, 4).toString("ascii") !== "icns") return null;
  const declared = bytes.readUInt32BE(4);
  if (declared < 8) return null;

  const end = Math.min(bytes.byteLength, declared);
  const chunks = new Map<string, Buffer>();
  let offset = 8;
  while (offset + 8 <= end) {
    const type = bytes.subarray(offset, offset + 4).toString("ascii");
    const length = bytes.readUInt32BE(offset + 4);
    if (length < 8 || offset + length > end) break;
    const payload = bytes.subarray(offset + 8, offset + length);
    const dims = pngDimensions(payload);
    if (
      dims &&
      dims.width <= MAX_RASTER_SIDE &&
      dims.height <= MAX_RASTER_SIDE &&
      !chunks.has(type)
    ) {
      chunks.set(type, payload);
    }
    offset += length;
  }
  if (chunks.size === 0) return null;

  const maxRawBytes = Math.floor(((maxDataUrlBytes - "data:image/png;base64,".length) * 3) / 4);
  const ordered = ICNS_ORDER.map((tag) => chunks.get(tag)).filter(
    (payload): payload is Buffer => payload !== undefined,
  );
  return (
    ordered.find((payload) => payload.byteLength <= maxRawBytes) ??
    ordered[0] ??
    chunks.values().next().value ??
    null
  );
}

async function fitImageBytes(ext: string, mime: string, bytes: Buffer): Promise<string | null> {
  const direct = toDataUrl(mime, bytes);
  if (isValidProjectIconDataUrl(direct)) return direct;
  if (!RASTERS.has(ext)) return null;

  if (mime === "image/png") {
    const dims = pngDimensions(bytes);
    if (!dims || dims.width > MAX_RASTER_SIDE || dims.height > MAX_RASTER_SIDE) return null;
  }

  const sharp = await loadSharp();
  if (!sharp) return null;

  // Preserve PNG/WebP transparency by shrinking dimensions down before failing.
  const sides = mime === "image/jpeg" ? [128, 96, 64] : [128, 96, 64, 48];
  for (const side of sides) {
    try {
      const pipeline = sharp(bytes, {
        limitInputPixels: MAX_RASTER_SIDE * MAX_RASTER_SIDE,
      }).resize({
        width: side,
        height: side,
        fit: "inside",
        withoutEnlargement: true,
      });
      const out =
        mime === "image/jpeg"
          ? await pipeline.jpeg({ quality: 85 }).toBuffer()
          : await pipeline.png({ compressionLevel: 9, palette: true }).toBuffer();
      const outMime = mime === "image/jpeg" ? "image/jpeg" : "image/png";
      const url = toDataUrl(outMime, out);
      if (isValidProjectIconDataUrl(url)) return url;
    } catch {
      return null;
    }
  }
  return null;
}

async function encodeImageFile(filePath: string): Promise<string | null> {
  const ext = extname(filePath).toLowerCase();
  const isIcns = ext === ".icns";
  const mime = isIcns ? "image/png" : mimeForExtension(ext);
  if (!mime) return null;

  let bytes: Buffer;
  try {
    const stats = statSync(filePath);
    const maxBytes = RASTERS.has(ext) || isIcns ? MAX_RASTER_BYTES : MAX_SVG_BYTES;
    if (!stats.isFile() || stats.size === 0 || stats.size > maxBytes) return null;
    bytes = readFileSync(filePath);
  } catch {
    return null;
  }

  if (isIcns) {
    const png = extractIcnsPng(bytes, MAX_PROJECT_ICON_DATA_URL_BYTES);
    if (!png) return null;
    return fitImageBytes(".png", "image/png", png);
  }

  return fitImageBytes(ext, mime, bytes);
}

/**
 * Resolve a project's icon to a portable `data:image/...;base64,...` URL
 * (<= 64 KiB) suitable for persisting in the host cache and sending to any
 * client (Electron, web/PWA, remote paired hosts, iOS, Android).
 *
 * Returns `null` when the project uses a Lucide glyph, explicitly opts out
 * (`icon: "none"`), or has no usable image file on disk.
 */
export async function resolveProjectIconDataUrl(
  location: ProjectLocation,
  spec: ProjectIconSpec | undefined,
): Promise<{ readonly dataUrl: string | null; readonly complete: boolean }> {
  if (spec?.kind === "lucide" || spec?.kind === "none") {
    return { dataUrl: null, complete: true };
  }

  let rootPath: string;
  try {
    rootPath = getProjectFsPath(location);
  } catch {
    return { dataUrl: null, complete: false };
  }
  if (!rootPath) return { dataUrl: null, complete: false };

  if (spec?.kind === "file") {
    const joined = resolveProjectIconPath(rootPath, spec.path);
    if (!joined) return { dataUrl: null, complete: true };
    const contained = resolveContainedFile(rootPath, joined);
    if (!contained) return { dataUrl: null, complete: true };
    const dataUrl = await encodeImageFile(contained);
    return { dataUrl, complete: true };
  }

  const scan = scanProjectIconCandidates(rootPath);
  if (!scan) return { dataUrl: null, complete: false };

  for (const candidate of scan.candidates) {
    const absTarget = resolveContainedFile(scan.root, join(scan.root, ...candidate.rel.split("/")));
    if (!absTarget) continue;

    if (candidate.kind === "appiconset" || candidate.kind === "windows") {
      const picked = pickDirectoryIconFile(scan.root, absTarget, candidate.kind === "windows");
      if (!picked) continue;
      const dataUrl = await encodeImageFile(picked);
      if (dataUrl) return { dataUrl, complete: scan.complete };
      continue;
    }

    const dataUrl = await encodeImageFile(absTarget);
    if (dataUrl) return { dataUrl, complete: scan.complete };
  }

  return { dataUrl: null, complete: scan.complete };
}
