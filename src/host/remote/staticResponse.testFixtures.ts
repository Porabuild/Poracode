import { createReadStream } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Readable } from "node:stream";
import { finished } from "node:stream/promises";
import { createGzip } from "node:zlib";
import { parseByteRange, pipeOwnedFileResponse } from "./fileResponseStream";
import { acceptsGzip } from "./server/httpCompression";
import { readLocalClientHtml, type LocalClientHtml } from "./localClientHtml.testFixtures";

const STATIC_GZIP_MIN_BYTES = 1024;

/** The Node static-response fixture emulates the native static compression path. */
async function pipeFixtureGzipResponse(
  stream: Readable,
  res: ServerResponse,
  prefix?: Uint8Array,
): Promise<void> {
  const compressor = createGzip({ level: 6 });
  const onResponseClose = () => {
    if (!res.writableEnded) {
      stream.destroy();
      compressor.destroy();
    }
  };
  const onError = () => {
    stream.destroy();
    compressor.destroy();
    if (res.headersSent) res.destroy();
    else if (!res.destroyed && !res.writableEnded) {
      res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
      res.end("Internal Server Error");
    }
  };
  res.on("close", onResponseClose);
  stream.on("error", onError);
  compressor.on("error", onError);
  if (!stream.destroyed && !res.destroyed && !res.writableEnded) {
    compressor.pipe(res);
    if (prefix?.length) compressor.write(prefix);
    stream.pipe(compressor);
  }
  await Promise.allSettled([
    finished(stream, { error: false, cleanup: true }),
    finished(compressor, { error: false, cleanup: true }),
    finished(res, { readable: false, cleanup: true }),
  ]);
  res.off("close", onResponseClose);
  stream.off("error", onError);
  compressor.off("error", onError);
}

export interface ManagedStaticAsset {
  readonly relativePath: string;
  readonly resolvedPath: string;
  readonly size: number;
  readonly contentType: string;
  readonly cacheControl: string;
  readonly compressible: boolean;
}
/** Keep the ingress lease until the response finishes or its reader closes. */
export async function serveManagedStaticAsset(
  req: IncomingMessage,
  res: ServerResponse,
  asset: ManagedStaticAsset,
): Promise<boolean> {
  if (!asset || !isManagedStaticAsset(asset)) return false;
  const relativePath = asset.relativePath;
  if (res.destroyed || res.writableEnded) return true;
  const localHtml =
    relativePath === "index.html"
      ? await readLocalClientHtml(
          asset.resolvedPath,
          asset.size,
          () => res.destroyed || res.writableEnded,
        )
      : null;
  if (res.destroyed || res.writableEnded) return true;
  await writeStaticFile(req, res, asset.resolvedPath, asset.size, relativePath, localHtml, asset);
  return true;
}

function isManagedStaticAsset(asset: ManagedStaticAsset): boolean {
  return (
    typeof asset.relativePath === "string" &&
    asset.relativePath.length > 0 &&
    typeof asset.resolvedPath === "string" &&
    asset.resolvedPath.length > 0 &&
    Number.isSafeInteger(asset.size) &&
    asset.size >= 0 &&
    typeof asset.contentType === "string" &&
    typeof asset.cacheControl === "string" &&
    typeof asset.compressible === "boolean"
  );
}

async function writeStaticFile(
  req: IncomingMessage,
  res: ServerResponse,
  filePath: string,
  size: number,
  relativePath: string,
  localHtml: LocalClientHtml | null,
  managedAsset: ManagedStaticAsset,
): Promise<void> {
  // Ranges and HEAD describe the same HTTP representation, including its
  // bounded rewritten head. The remainder remains an owned file stream.
  const sourceSize = size;
  if (localHtml) size += localHtml.prefix.length - localHtml.sourcePrefixBytes;
  const cacheControl = managedAsset.cacheControl;
  const range = req.method === "GET" ? parseByteRange(req.headers.range, size) : null;
  if (range === "unsatisfiable") {
    res.writeHead(416, {
      "cache-control": cacheControl,
      "content-length": "0",
      "content-range": `bytes */${size}`,
    });
    res.end();
    return;
  }
  const start = range ? range.start : 0;
  const end = range ? range.end : size - 1;
  const shouldGzip =
    req.method === "GET" &&
    !range &&
    size >= STATIC_GZIP_MIN_BYTES &&
    managedAsset.compressible &&
    acceptsGzip(req);
  res.writeHead(range ? 206 : 200, {
    "content-type": managedAsset.contentType,
    "cache-control": cacheControl,
    "accept-ranges": "bytes",
    "x-content-type-options": "nosniff",
    ...(managedAsset.compressible ? { vary: "Accept-Encoding" } : {}),
    ...(shouldGzip
      ? { "content-encoding": "gzip" }
      : { "content-length": String(size === 0 ? 0 : end - start + 1) }),
    ...(range ? { "content-range": `bytes ${start}-${end}/${size}` } : {}),
  });
  if (req.method === "HEAD" || size === 0) {
    res.end();
    return;
  }
  const prefix = localHtml?.prefix;
  const prefixBytes = prefix?.length ?? 0;
  const sourcePrefixBytes = localHtml?.sourcePrefixBytes ?? 0;
  const prefixPart = prefix?.subarray(start, Math.min(end + 1, prefixBytes));
  if (end < prefixBytes || sourceSize === sourcePrefixBytes) {
    if (shouldGzip) {
      const { gzip } = await import("node:zlib");
      const compressed = await new Promise<Buffer>((resolve, reject) => {
        gzip(prefixPart ?? Buffer.alloc(0), { level: 6 }, (err, out) =>
          err ? reject(err) : resolve(out),
        );
      });
      if (!res.destroyed && !res.writableEnded) res.end(compressed);
    } else {
      res.end(prefixPart);
    }
    await Promise.allSettled([finished(res, { readable: false, cleanup: true })]);
    return;
  }
  // The read stream owns its descriptor and releases it on end, error, or
  // destroy, so neither a dropped client nor a failed read can retain an fd.
  const stream = createReadStream(
    filePath,
    localHtml
      ? {
          start: sourcePrefixBytes + Math.max(0, start - prefixBytes),
          end: sourcePrefixBytes + end - prefixBytes,
        }
      : range
        ? { start, end }
        : {},
  );
  if (shouldGzip) await pipeFixtureGzipResponse(stream, res, prefixPart);
  else await pipeOwnedFileResponse(stream, res, prefixPart);
}
