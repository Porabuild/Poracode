import { spawn } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { isAnimatedPng } from "@/shared/imageDimensions";
import { tryResolveHostdBinary } from "@/shared/native/hostdBinary";

// Each thumbnail decodes a full image in the native helper; a thread opening
// with many screenshots must not saturate disk/CPU.
const THUMB_CONCURRENCY = 2;
const THUMB_INPUT_BYTE_LIMIT = 64 * 1024 * 1024;
const MAX_TARGET_PX = 4096;
const THUMB_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const THUMB_CACHE_MAX_ENTRIES = 128;

interface CachedThumb {
  readonly mtimeMs: number;
  readonly size: number;
  readonly buffer: Buffer;
}

const thumbCache = new Map<string, CachedThumb>();
let thumbCacheBytes = 0;

function thumbCacheKey(filePath: string, px: number): string {
  return `${filePath}\0${px}`;
}

function getCachedThumb(
  filePath: string,
  px: number,
  mtimeMs: number,
  size: number,
): Buffer | null {
  const key = thumbCacheKey(filePath, px);
  const hit = thumbCache.get(key);
  if (!hit) return null;
  if (hit.mtimeMs !== mtimeMs || hit.size !== size) {
    thumbCacheBytes -= hit.buffer.byteLength;
    thumbCache.delete(key);
    return null;
  }
  thumbCache.delete(key);
  thumbCache.set(key, hit);
  return hit.buffer;
}

function setCachedThumb(
  filePath: string,
  px: number,
  mtimeMs: number,
  size: number,
  buffer: Buffer,
) {
  if (buffer.byteLength > THUMB_CACHE_MAX_BYTES) return;
  const key = thumbCacheKey(filePath, px);
  const existing = thumbCache.get(key);
  if (existing) {
    thumbCacheBytes -= existing.buffer.byteLength;
    thumbCache.delete(key);
  }
  while (
    thumbCache.size > 0 &&
    (thumbCache.size >= THUMB_CACHE_MAX_ENTRIES ||
      thumbCacheBytes + buffer.byteLength > THUMB_CACHE_MAX_BYTES)
  ) {
    const oldest = thumbCache.entries().next().value;
    if (!oldest) break;
    thumbCacheBytes -= oldest[1].buffer.byteLength;
    thumbCache.delete(oldest[0]);
  }
  thumbCache.set(key, { mtimeMs, size, buffer });
  thumbCacheBytes += buffer.byteLength;
}

let running = 0;
const waiting: Array<() => void> = [];

async function withThumbSlot<T>(
  signal: AbortSignal | undefined,
  work: () => Promise<T>,
): Promise<T> {
  if (signal?.aborted) throw new Error("aborted");
  if (running < THUMB_CONCURRENCY) {
    running += 1;
  } else {
    await new Promise<void>((resolve, reject) => {
      const start = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => {
        const idx = waiting.indexOf(start);
        if (idx >= 0) waiting.splice(idx, 1);
        reject(new Error("aborted"));
      };
      waiting.push(start);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
  try {
    return await work();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running -= 1;
  }
}

function renderThumbWithHostd(
  binaryPath: string,
  data: Buffer,
  px: number,
  signal?: AbortSignal,
): Promise<Buffer | null> {
  if (signal?.aborted) return Promise.resolve(null);
  return new Promise<Buffer | null>((resolve) => {
    const child = spawn(binaryPath, ["--local-image-thumb-v1", "--px", String(px)], {
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    });
    const stdoutChunks: Buffer[] = [];
    let settled = false;

    const finish = (result: Buffer | null) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };

    const onAbort = () => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Process may have already exited.
      }
      finish(null);
    };

    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });
    child.stdout.on("error", () => finish(null));
    child.stdin.on("error", () => {
      // Child may exit early on invalid/oversized input; close/error settles.
    });
    child.on("error", () => finish(null));
    child.on("close", (code) => {
      if (signal?.aborted || code !== 0 || stdoutChunks.length === 0) {
        finish(null);
        return;
      }
      const out = Buffer.concat(stdoutChunks);
      finish(out.byteLength > 0 ? out : null);
    });

    child.stdin.end(data);
  });
}

/**
 * Cover-sized PNG thumbnail of a local image: the shorter side lands on `px`,
 * so an `object-fit: cover` tile of that size never upsamples. Caches by
 * `(filePath, px, mtimeMs, size)` and supports `AbortSignal` cancellation for
 * queued tasks. Returns null for vectors, animations, oversized inputs, and
 * anything `poracode-hostd` cannot decode, so the caller serves the original
 * file instead.
 */
export async function createLocalImageThumb(
  filePath: string,
  px: number,
  signal?: AbortSignal,
): Promise<Buffer | null> {
  if (signal?.aborted) return null;
  if (!Number.isInteger(px) || px < 1 || px > MAX_TARGET_PX) return null;
  let info;
  try {
    info = await stat(filePath);
  } catch {
    return null;
  }
  if (info.size <= 0 || info.size > THUMB_INPUT_BYTE_LIMIT) return null;
  const cached = getCachedThumb(filePath, px, info.mtimeMs, info.size);
  if (cached) return cached;

  try {
    return await withThumbSlot(signal, async () => {
      if (signal?.aborted) return null;
      const recheck = getCachedThumb(filePath, px, info.mtimeMs, info.size);
      if (recheck) return recheck;
      const binaryPath = tryResolveHostdBinary();
      if (!binaryPath) return null;
      // Read into memory before spawning: a path-opened input in a child
      // could otherwise linger on Windows, blocking attachment deletion.
      const data = await readFile(filePath);
      if (signal?.aborted) return null;
      if (data.byteLength === 0 || data.byteLength > THUMB_INPUT_BYTE_LIMIT) return null;
      if (isAnimatedPng(data)) return null;
      const out = await renderThumbWithHostd(binaryPath, data, px, signal);
      if (!out || signal?.aborted) return null;
      setCachedThumb(filePath, px, info.mtimeMs, info.size, out);
      return out;
    });
  } catch {
    return null;
  }
}
