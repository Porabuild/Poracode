import { bindNativeStorage } from "@/host/db/nativeStorage";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, resolve } from "node:path";
import { RemoteHttpError } from "../auth";
import { writeHardenedImageResponse } from "./httpResponses";
import { resolveCardVariant } from "./imageCardVariant";

/** Served image payloads are capped so a paired device can't pull huge files. */
const MAX_LOCAL_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_NATIVE_READ_CHUNK_BYTES = 2 * 1024 * 1024;

/**
 * The remote image endpoint trades the `poracode-local` scheme's renderer
 * sandbox for a token-gated image read, so it serves image-ish extensions only
 * — unlike the in-app protocol handler, it must never fall back to arbitrary
 * files. Content-Types are keyed by this same set.
 */
const LOCAL_IMAGE_CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function throwNativeImageError(value: unknown): void {
  if (!isRecord(value) || !isRecord(value.error)) return;
  const { code, status, message } = value.error;
  if (typeof code !== "string" || typeof status !== "number" || typeof message !== "string") return;
  throw new RemoteHttpError(code, message, status);
}

async function readNativeImage(
  owner: ReturnType<typeof bindNativeStorage>,
  readId: string,
  expectedBytes: number,
  req?: IncomingMessage,
  res?: ServerResponse,
): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let offset = 0;
  while (offset < expectedBytes) {
    if (req?.aborted || res?.destroyed) return null;
    const response: unknown = await owner.request("host.localImage.read", { readId, offset });
    if (req?.aborted || res?.destroyed) return null;
    throwNativeImageError(response);
    if (
      !isRecord(response) ||
      response.totalBytes !== expectedBytes ||
      typeof response.dataBase64 !== "string"
    ) {
      throw new RemoteHttpError("image_read_failed", "The image file could not be read.", 500);
    }
    const encoded = response.dataBase64;
    const chunk = Buffer.from(encoded, "base64");
    if (
      chunk.length === 0 ||
      chunk.length > MAX_NATIVE_READ_CHUNK_BYTES ||
      chunk.toString("base64") !== encoded ||
      offset + chunk.byteLength > expectedBytes
    ) {
      throw new RemoteHttpError("image_read_failed", "The image file could not be read.", 500);
    }
    chunks.push(chunk);
    offset += chunk.byteLength;
  }
  return Buffer.concat(chunks, expectedBytes);
}

/**
 * Serves a local image file to a paired remote client (`GET /api/files/image`).
 * Mirrors the desktop `poracode-local` protocol handler's native-path
 * semantics (a plain absolute native path, no WSL handling — see
 * `attachments/localFiles.ts`).
 */
export async function writeLocalImageFile(
  res: ServerResponse,
  rawPath: string | null,
  variant?: string | null,
  req?: IncomingMessage,
): Promise<void> {
  if (!rawPath || rawPath.trim().length === 0 || rawPath.includes("\0")) {
    throw new RemoteHttpError("invalid_path", "An absolute image path is required.", 400);
  }
  if (!/^[A-Za-z]:[\\/]/.test(rawPath) && !rawPath.startsWith("/")) {
    throw new RemoteHttpError("invalid_path", "The image path must be absolute.", 400);
  }
  const contentType = LOCAL_IMAGE_CONTENT_TYPES[extname(rawPath).toLowerCase()];
  if (!contentType) {
    throw new RemoteHttpError("unsupported_media_type", "Only image files can be served.", 415);
  }
  const filePath = resolve(rawPath);
  if (req?.aborted || res.destroyed) return;
  const owner = bindNativeStorage();
  const opened: unknown = await owner.request("host.localImage.open", { path: filePath });
  throwNativeImageError(opened);
  if (
    !isRecord(opened) ||
    typeof opened.readId !== "string" ||
    opened.readId.length === 0 ||
    opened.mime !== contentType ||
    typeof opened.size !== "number" ||
    !Number.isSafeInteger(opened.size) ||
    opened.size < 0 ||
    opened.size > MAX_LOCAL_IMAGE_BYTES
  ) {
    if (isRecord(opened) && typeof opened.readId === "string") {
      await owner
        .request("host.localImage.close", { readId: opened.readId })
        .catch(() => undefined);
    }
    throw new RemoteHttpError("image_read_failed", "The image file could not be read.", 500);
  }
  let data: Buffer | null;
  try {
    data = await readNativeImage(owner, opened.readId, opened.size, req, res);
  } finally {
    await owner.request("host.localImage.close", { readId: opened.readId }).catch(() => undefined);
  }
  if (!data || req?.aborted || res.destroyed) return;
  // `?variant=card` serves the downscaled display variant when this host
  // has a variant generator; unknown variants (and hosts without one)
  // serve the full bytes, so older clients/hosts are unaffected.
  const served = variant === "card" ? await resolveCardVariant({ mime: contentType, data }) : null;
  // Gate 6 item 4.4 (S4): the requested path is client-origin content served
  // from the client's own origin — the response carries the hardened image
  // header set (CSP sandbox, nosniff, fixed-filename disposition; SVG as
  // attachment) instead of bare image bytes.
  if (req?.aborted || res.destroyed) return;
  writeHardenedImageResponse(res, {
    ...(req ? { req } : {}),
    contentType: served?.mime ?? contentType,
    data: served?.data ?? data,
    cacheControl: "private, max-age=300",
  });
}
