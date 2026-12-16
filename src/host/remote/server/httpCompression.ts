import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { requestNativeHttpCompression, type NativeHttpEncoding } from "../httpCompressionDirective";

/**
 * Content encoding + conditional GET for the remote JSON API.
 *
 * Remote snapshot/history responses are the largest thing this server sends over
 * HTTP and were previously written as raw `JSON.stringify` with no `ETag`, so a
 * phone re-fetched the entire shell snapshot on every status-affecting event
 * even when nothing in it had changed.
 *
 * The native HTTP owner handles negotiated compression. The `ETag` is a content
 * hash prefixed with a per-process boot id, never the
 *   snapshot's `snapshotSeq`. `snapshotSeq` is in-memory and restarts at 0 while
 *   bearer sessions persist across restarts, so a client holding `"500"` from a
 *   previous boot could be handed a false `304` once the new stream's sequence
 *   climbed back to 500 with different content. A hash also gets a higher hit
 *   rate, because the sequence bumps on every broadcast event whether or not the
 *   shell snapshot's own content moved.
 */

/** Below this, framing overhead and CPU outweigh the saving. */
const MIN_COMPRESS_BYTES = 1024;
/** Native compression buffers one bounded JSON reply at a time. */
const MAX_NATIVE_COMPRESSION_BYTES = 32 * 1024 * 1024;

/** Distinguishes ETags minted by different runs of this process. */
const BOOT_ID = randomUUID().slice(0, 8);

function parseAcceptedEncoding(req: IncomingMessage): NativeHttpEncoding | null {
  const header = req.headers["accept-encoding"];
  const value = Array.isArray(header) ? header.join(",") : (header ?? "");
  const qualities = new Map<string, number>();
  for (const entry of value.split(",")) {
    const [rawName, ...parameters] = entry.trim().split(";");
    const name = rawName?.trim().toLowerCase();
    if (!name || qualities.has(name)) continue;
    const qParameter = parameters.find((parameter) => /^\s*q\s*=/i.test(parameter));
    if (!qParameter) {
      qualities.set(name, 1);
      continue;
    }
    const rawQ = qParameter.split("=", 2)[1]?.trim();
    const validQ = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/u.test(rawQ ?? "");
    qualities.set(name, validQ ? Number(rawQ) : 0);
  }
  const wildcard = qualities.get("*") ?? 0;
  const brotli = qualities.get("br") ?? wildcard;
  const gzip = qualities.get("gzip") ?? wildcard;
  if (brotli > 0 && brotli >= gzip) return "br";
  if (gzip > 0) return "gzip";
  return null;
}

export function acceptsGzip(req: IncomingMessage): boolean {
  return parseAcceptedEncoding(req) === "gzip";
}

export function computeEtag(body: string | Uint8Array): string {
  const hash = createHash("sha1").update(body).digest("base64url").slice(0, 22);
  return `"${BOOT_ID}-${hash}"`;
}

/** RFC-compliant enough for our own client: exact match, or `*`. */
export function etagMatches(req: IncomingMessage, etag: string): boolean {
  const header = req.headers["if-none-match"];
  if (!header) return false;
  const value = Array.isArray(header) ? header.join(",") : header;
  if (value.trim() === "*") return true;
  return value
    .split(",")
    .map((candidate) => candidate.trim())
    .some((candidate) => candidate === etag || candidate === `W/${etag}`);
}

async function writeMaybeCompressedBody(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  body: string,
): Promise<void> {
  if (res.destroyed || res.writableEnded) return;
  const rawBytes = Buffer.byteLength(body, "utf8");
  const encoding = parseAcceptedEncoding(req);
  res.statusCode = status;
  // Keep the source size in the private reply metadata. Rust replaces this
  // value on the wire with the encoded body size after native compression.
  res.setHeader("Content-Length", String(rawBytes));
  if (encoding && rawBytes >= MIN_COMPRESS_BYTES && rawBytes <= MAX_NATIVE_COMPRESSION_BYTES) {
    requestNativeHttpCompression(res, encoding);
  }
  // Without the native response capability, send identity. There is no JS
  // zlib fallback; private fixtures exercise this identity path.
  res.end(body);
}

/**
 * Writes a JSON body with native negotiated compression above `MIN_COMPRESS_BYTES`
 * (without ETag/304 semantics, suitable for POST RPC responses such as
 * `/api/git/call` diffs, file reads, tree listings, and PR batches).
 */
export async function writeCompressedJson(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  body: string,
): Promise<void> {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.appendHeader("Vary", "Accept-Encoding");
  await writeMaybeCompressedBody(req, res, status, body);
}

/**
 * Writes a JSON body with `ETag`, native negotiated compression, and a `304` short-circuit.
 *
 * Callers pass the already-serialized body so the ETag is computed over exactly
 * the bytes that would be sent.
 */
export async function writeNegotiatedJson(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  body: string,
): Promise<void> {
  const etag = computeEtag(body);
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  // Responses are per-session private and must be revalidated, never reused
  // blind: `no-cache` still permits the conditional request that yields the 304.
  res.setHeader("Cache-Control", "private, no-cache");
  res.setHeader("ETag", etag);
  // Cached bodies belong to the negotiated encoding and bearer credential.
  res.appendHeader("Vary", "Accept-Encoding, Authorization");

  if (status === 200 && etagMatches(req, etag)) {
    res.statusCode = 304;
    res.end();
    return;
  }

  await writeMaybeCompressedBody(req, res, status, body);
}
