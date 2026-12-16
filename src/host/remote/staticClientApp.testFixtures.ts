import type { IncomingMessage, ServerResponse } from "node:http";
import { open, lstat, realpath, stat } from "node:fs/promises";
import { extname, join, normalize, sep } from "node:path";
import { serveManagedStaticAsset, type ManagedStaticAsset } from "./staticResponse.testFixtures";
import {
  bundledWebClientAssetPath,
  bundledWebClientDocumentPath,
  bundledWebClientCacheControl,
  bundledWebClientContentType,
  hasUnsafeWindowsPathSegment,
} from "./bundledWebClient.testFixtures";

const UNFINALIZED_WORKER_TOKEN = "__PORACODE_BUILD_VERSION__";
const WORKER_SCAN_CHUNK_BYTES = 64 * 1024;
const COMPRESSIBLE_STATIC_EXTENSIONS = new Set([
  ".js",
  ".css",
  ".html",
  ".json",
  ".svg",
  ".txt",
  ".webmanifest",
]);

export { isLegacyClientPath } from "./bundledWebClient.testFixtures";
export const builtClientHtmlFile = bundledWebClientDocumentPath;
export const isBuiltClientAssetPath = (path: string) => bundledWebClientAssetPath(path) !== null;
export type ManagedStaticResolver = (
  params: Record<string, unknown>,
) => Promise<ManagedStaticAsset | null>;

export async function tryServeBuiltClientApp(
  pathname: string,
  req: IncomingMessage,
  res: ServerResponse,
  root: string,
  managedResolve: ManagedStaticResolver,
): Promise<boolean> {
  const resolvedRoot = root;
  const asset = await managedResolve({
    webRoot: resolvedRoot,
    pathname,
    method: req.method ?? "GET",
  });
  return asset ? serveManagedStaticAsset(req, res, asset) : false;
}
export const fixtureStaticResolver: ManagedStaticResolver = async (params) => {
  const root = typeof params.webRoot === "string" ? params.webRoot : "";
  const pathname = typeof params.pathname === "string" ? params.pathname : "";
  const method = typeof params.method === "string" ? params.method : "";
  if (method !== "GET" && method !== "HEAD") return null;
  const relativePath =
    pathname === "/" || pathname === "/index.html"
      ? "index.html"
      : bundledWebClientAssetPath(pathname);
  if (!relativePath || hasUnsafeWindowsPathSegment(relativePath)) return null;
  const rootReal = await realDirectory(root);
  if (!rootReal) return null;
  const candidate = normalize(join(root, relativePath));
  if (!isContained(root, candidate)) return null;
  const entry = await lstat(candidate).catch(() => null);
  if (!entry?.isFile()) return null;
  const resolvedPath = await realpath(candidate).catch(() => null);
  if (!resolvedPath || !isContained(rootReal, resolvedPath)) return null;
  const metadata = await stat(resolvedPath).catch(() => null);
  if (!metadata?.isFile()) return null;
  if (
    relativePath === "service-worker.js" &&
    !(await workerIsFinalized(resolvedPath, metadata.size))
  )
    return null;
  return {
    relativePath,
    resolvedPath,
    size: metadata.size,
    contentType: bundledWebClientContentType(relativePath),
    cacheControl: bundledWebClientCacheControl(relativePath),
    compressible: COMPRESSIBLE_STATIC_EXTENSIONS.has(extname(relativePath).toLowerCase()),
  } satisfies ManagedStaticAsset;
};

async function realDirectory(path: string): Promise<string | null> {
  try {
    const real = await realpath(path);
    return (await stat(real)).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

function isContained(root: string, candidate: string): boolean {
  const normalizedRoot = normalize(root);
  const prefix = normalizedRoot.endsWith(sep) ? normalizedRoot : `${normalizedRoot}${sep}`;
  return candidate === normalizedRoot || candidate.startsWith(prefix);
}

async function workerIsFinalized(filePath: string, size: number): Promise<boolean> {
  const handle = await open(filePath, "r").catch(() => null);
  if (!handle) return false;
  try {
    const token = Buffer.from(UNFINALIZED_WORKER_TOKEN, "utf8");
    const overlap = token.length - 1;
    const window = Buffer.allocUnsafe(WORKER_SCAN_CHUNK_BYTES + overlap);
    let carried = 0;
    let position = 0;
    while (position < size) {
      const length = Math.min(WORKER_SCAN_CHUNK_BYTES, size - position);
      const { bytesRead } = await handle.read(window, carried, length, position);
      if (bytesRead <= 0) return false;
      const scanned = window.subarray(0, carried + bytesRead);
      if (scanned.includes(token)) return false;
      carried = Math.min(overlap, scanned.length);
      scanned.copy(window, 0, scanned.length - carried);
      position += bytesRead;
    }
    return true;
  } catch {
    return false;
  } finally {
    await handle.close().catch(() => {});
  }
}
