import { randomBytes, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import {
  isLocalFileUrl,
  MAX_CLIENT_DRAFT_ASSET_BYTES,
  MAX_CLIENT_DRAFT_ATTACHMENT_BYTES,
  readClientDraftImportToken,
} from "@/shared/clientDraftAssets";
import { IPC_WINDOW_CHANNELS } from "@/shared/ipc";
import { mkdir, readFile, writeFile, open } from "node:fs/promises";
import { join, normalize, resolve } from "node:path";
import { app, ipcMain, net, protocol } from "electron";
import type { ProjectLocation } from "@/shared/contracts";
import type { PoracodePaths } from "@/shared/poracodePaths";
import { readLocalImageThumbPx } from "@/shared/localImageThumb";
import { resolveLocalFileUrlPath } from "@/shared/promptContent";
import { getProjectFsPath } from "@/shared/wsl";
import {
  getThreadAttachmentDir,
  sanitizeAttachmentPathPart,
} from "@/shared/host/attachments/attachmentStorage";
import { createLocalImageThumb } from "./localImageThumb";

async function writeUniqueAttachmentFile(
  directory: string,
  stem: string,
  extension: string,
  data: Uint8Array | string,
): Promise<string> {
  for (let attempt = 1; ; attempt += 1) {
    const suffix = attempt === 1 ? "" : ` (${attempt})`;
    const filePath = join(directory, `${stem}${suffix}${extension}`);
    try {
      await writeFile(filePath, data, { flag: "wx" });
      return filePath;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}

/**
 * Orders every operation that touches one thread's attachment directory.
 *
 * Saves are async, so two writes racing into the same directory could otherwise
 * interleave their `mkdir`/`writeFile` turns and both claim the same target
 * name. Chaining each operation onto the previous one for the same resolved
 * directory serializes them. Operations on different thread directories never
 * wait on each other, and entries are dropped once their tail settles,
 * including after a failure (a rejection propagates to its own caller without
 * poisoning the chain). Directory deletion is not part of this queue: the
 * backend composition's reclaimer owns removal of a deleted thread's directory
 * from the committed DB seam, and a detached directory can only be resurrected
 * as an ordinary backlog orphan, never clobbering a live thread's files.
 */
const threadDirectoryTails = new Map<string, Promise<void>>();

async function withThreadDirectoryOrder<T>(
  directory: string,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = threadDirectoryTails.get(directory) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((finish) => {
    release = finish;
  });
  const tail = previous.catch(() => undefined).then(() => current);
  threadDirectoryTails.set(directory, tail);
  await previous.catch(() => undefined);
  try {
    return await operation();
  } finally {
    release();
    if (threadDirectoryTails.get(directory) === tail) {
      threadDirectoryTails.delete(directory);
    }
  }
}

export async function saveClipboardImageFile(
  paths: PoracodePaths,
  payload: { threadId: string; data: Uint8Array; extension: string },
): Promise<string> {
  const threadDir = getThreadAttachmentDir(paths, payload.threadId);
  return withThreadDirectoryOrder(threadDir, async () => {
    await mkdir(threadDir, { recursive: true });
    const namePrefix = sanitizeAttachmentPathPart(payload.threadId).slice(0, 8);
    const stem = `${namePrefix}-${Date.now()}`;
    return writeUniqueAttachmentFile(
      threadDir,
      stem,
      `.${payload.extension || "png"}`,
      payload.data,
    );
  });
}

/** Write raw image bytes to a user-chosen absolute path (download "Save as…"). */
export async function writeImageFile(filePath: string, data: Uint8Array): Promise<void> {
  await writeFile(filePath, data);
}

const DRAFT_SIZE_LIMIT_ERROR = "Client draft attachment exceeds the upload size limit.";

/** Read image bytes addressed by the desktop-only local-file protocol. */
export async function readLocalImageFile(url: string): Promise<Uint8Array> {
  if (!isLocalFileUrl(url)) {
    throw new Error("Unsupported local image URL");
  }
  const filePath = resolveLocalFileUrlPath(url);
  if (filePath.includes("\0")) {
    throw new Error("Invalid local image path");
  }
  return readFile(resolve(filePath));
}

/** Bounded native import for a client draft; old image reads keep their API. */
export async function readClientDraftFile(url: string): Promise<Uint8Array> {
  if (!isLocalFileUrl(url)) throw new Error("Unsupported local file URL");
  const path = resolveLocalFileUrlPath(url);
  if (path.includes("\0")) throw new Error("Invalid local file path");
  const file = await open(resolve(path), constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > MAX_CLIENT_DRAFT_ASSET_BYTES)
      throw new Error(DRAFT_SIZE_LIMIT_ERROR);
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const buffer = new Uint8Array(Math.min(64 * 1024, MAX_CLIENT_DRAFT_ASSET_BYTES + 1 - total));
      const { bytesRead } = await file.read(buffer);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_CLIENT_DRAFT_ASSET_BYTES) throw new Error(DRAFT_SIZE_LIMIT_ERROR);
      chunks.push(buffer.subarray(0, bytesRead));
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return bytes;
  } finally {
    await file.close();
  }
}

/**
 * Persist a provider-handoff summary under the thread's attachment directory.
 *
 * The filename carries a timestamp because a thread can now switch provider in
 * place more than once: a fixed name would let a later handoff rewrite the file
 * an earlier user message still points at, so scrolling back would show context
 * that was never actually sent. Old summaries are removed with the rest of the
 * thread's attachments when the thread is deleted.
 */
export async function saveHandoffContextFile(
  paths: PoracodePaths,
  payload: { threadId: string; content: string },
): Promise<string> {
  const threadDir = getThreadAttachmentDir(paths, payload.threadId);
  return withThreadDirectoryOrder(threadDir, async () => {
    await mkdir(threadDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    return writeUniqueAttachmentFile(threadDir, `handoff-context-${stamp}`, ".md", payload.content);
  });
}

export function resolveProjectFsPath(payload: {
  projectLocation: ProjectLocation;
  path?: string;
}): string {
  const rootPath = getProjectFsPath(payload.projectLocation);
  if (!payload.path) {
    return rootPath;
  }
  const resolved = normalize(join(rootPath, ...payload.path.split("/").filter(Boolean)));
  const normalizedRoot = normalize(rootPath);
  const sep = process.platform === "win32" ? "\\" : "/";
  const rootPrefix = normalizedRoot.endsWith(sep) ? normalizedRoot : normalizedRoot + sep;
  if (resolved !== normalizedRoot && !resolved.startsWith(rootPrefix)) {
    throw new Error("Path escapes the project root");
  }
  return resolved;
}

const LOCAL_FILE_PROTOCOL_SCHEMES = ["poracode-local", "lightcode-local"] as const;

export const LOCAL_FILE_PRIVILEGED_SCHEMES: Electron.CustomScheme[] =
  LOCAL_FILE_PROTOCOL_SCHEMES.map((scheme) => ({
    scheme,
    // `standard: true` is required so Chromium can load cached ACP registry
    // icons in CSS `mask-image` (ProviderIcon external glyphs). With
    // `standard: false` the scheme behaves like `file://` and mask sources
    // fail cross-origin from the renderer document.
    privileges: {
      standard: true,
      secure: true,
      corsEnabled: true,
      supportFetchAPI: true,
      stream: true,
    },
  }));

const CLIENT_DRAFT_STREAM_CHUNK_BYTES = 256 * 1024;
const LOOPBACK_ORIGIN_RE = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i;
const OPEN_ERROR_RESPONSES: Record<string, readonly [number, string]> = {
  ENOENT: [404, "File not found."],
  EISDIR: [400, "Not a regular file."],
  EACCES: [403, "Permission denied."],
  EPERM: [403, "Permission denied."],
};

function isValidDraftImportToken(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.byteLength === b.byteLength && timingSafeEqual(a, b);
}

function resolveDraftImportCorsOrigin(
  origin: string | null | undefined,
  isPackaged: boolean = app?.isPackaged === true,
): string | null {
  if (!origin || origin === "null") return "*";
  return !isPackaged && LOOPBACK_ORIGIN_RE.test(origin) ? origin : null;
}

function draftImportHeaders(
  corsOrigin: string,
  extra?: Record<string, string>,
): Record<string, string> {
  return {
    "access-control-allow-origin": corsOrigin,
    "cache-control": "no-store",
    ...extra,
  };
}

function draftImportError(status: number, message: string, corsOrigin: string | null): Response {
  return new Response(message, {
    status,
    ...(corsOrigin ? { headers: draftImportHeaders(corsOrigin) } : {}),
  });
}

function abortError(signal: AbortSignal | undefined): unknown {
  return signal?.reason ?? new DOMException("Aborted.", "AbortError");
}

/**
 * Bounded streaming reader for desktop client-draft file imports over the
 * `poracode-local://` protocol. Enforces the chunked-attachment ceiling (2 GiB)
 * while streaming in fixed chunks so large files never buffer in RAM or cross
 * single-message Electron IPC.
 */
export async function readClientDraftFileResponse(
  filePath: string,
  options: {
    readonly signal?: AbortSignal;
    readonly origin?: string | null;
    readonly maxBytes?: number;
    readonly isPackaged?: boolean;
  } = {},
): Promise<Response> {
  const corsOrigin = resolveDraftImportCorsOrigin(options.origin, options.isPackaged);
  if (corsOrigin === null) {
    return draftImportError(403, "Forbidden origin.", null);
  }
  const { signal, maxBytes = MAX_CLIENT_DRAFT_ATTACHMENT_BYTES } = options;
  if (signal?.aborted) {
    return draftImportError(499, "Aborted.", corsOrigin);
  }
  let file: Awaited<ReturnType<typeof open>>;
  try {
    file = await open(resolve(filePath), constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const mapped = code ? OPEN_ERROR_RESPONSES[code] : undefined;
    return mapped
      ? draftImportError(mapped[0], mapped[1], corsOrigin)
      : draftImportError(500, "Failed to open file.", corsOrigin);
  }

  let closePromise: Promise<void> | undefined;
  const closeFile = () => (closePromise ??= file.close().catch(() => undefined));

  let info: Awaited<ReturnType<typeof file.stat>>;
  try {
    info = await file.stat();
  } catch {
    await closeFile();
    return draftImportError(500, "Failed to stat file.", corsOrigin);
  }

  if (signal?.aborted) {
    await closeFile();
    return draftImportError(499, "Aborted.", corsOrigin);
  }
  if (!info.isFile()) {
    await closeFile();
    return draftImportError(400, "Not a regular file.", corsOrigin);
  }
  if (info.size > maxBytes) {
    await closeFile();
    return draftImportError(413, DRAFT_SIZE_LIMIT_ERROR, corsOrigin);
  }

  let total = 0;
  let settled = false;
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  const onAbort = () => {
    void failStream(abortError(signal));
  };
  const finish = () => {
    signal?.removeEventListener("abort", onAbort);
    return closeFile();
  };
  const failStream = async (error: unknown) => {
    if (settled) return;
    settled = true;
    await finish();
    try {
      streamController?.error(error);
    } catch {
      /* controller already closed or errored */
    }
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
      if (signal?.aborted) {
        void failStream(abortError(signal));
      }
    },
    async pull(controller) {
      if (settled) return;
      if (signal?.aborted) {
        await failStream(abortError(signal));
        return;
      }
      const remaining = maxBytes + 1 - total;
      const buffer = new Uint8Array(Math.min(CLIENT_DRAFT_STREAM_CHUNK_BYTES, remaining));
      try {
        const { bytesRead } = await file.read(buffer);
        if (settled || signal?.aborted) {
          await failStream(abortError(signal));
          return;
        }
        if (bytesRead === 0) {
          settled = true;
          await finish();
          controller.close();
          return;
        }
        total += bytesRead;
        if (total > maxBytes) {
          await failStream(new Error(DRAFT_SIZE_LIMIT_ERROR));
          return;
        }
        controller.enqueue(
          bytesRead === buffer.byteLength ? buffer : buffer.subarray(0, bytesRead),
        );
      } catch (error) {
        await failStream(signal?.aborted ? abortError(signal) : error);
      }
    },
    async cancel() {
      settled = true;
      await finish();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: draftImportHeaders(corsOrigin, {
      "content-type": "application/octet-stream",
    }),
  });
}

export function installLocalFileProtocolHandler(): void {
  const draftImportToken = randomBytes(32).toString("hex");
  ipcMain?.removeHandler?.(IPC_WINDOW_CHANNELS.clientDraftImportToken);
  ipcMain?.handle?.(IPC_WINDOW_CHANNELS.clientDraftImportToken, () => draftImportToken);

  for (const scheme of LOCAL_FILE_PROTOCOL_SCHEMES) {
    protocol.handle(scheme, async (request) => {
      const { pathToFileURL } = require("node:url") as typeof import("node:url");
      const filePath = resolveLocalFileUrlPath(request.url);
      if (filePath.includes("\0")) {
        return new Response("invalid path", { status: 400 });
      }
      const normalized = resolve(filePath);
      const providedToken = readClientDraftImportToken(request.url);
      if (providedToken !== null) {
        if (!isValidDraftImportToken(providedToken, draftImportToken)) {
          return draftImportError(403, "Forbidden.", null);
        }
        if (request.method !== "GET") {
          const corsOrigin = resolveDraftImportCorsOrigin(request.headers.get("origin"));
          return draftImportError(405, "Method not allowed", corsOrigin);
        }
        return readClientDraftFileResponse(normalized, {
          signal: request.signal,
          origin: request.headers.get("origin"),
        });
      }
      const thumbPx = readLocalImageThumbPx(request.url);
      const thumb =
        thumbPx === null ? null : await createLocalImageThumb(normalized, thumbPx, request.signal);
      if (thumb) {
        return new Response(new Uint8Array(thumb), { headers: { "content-type": "image/png" } });
      }
      return net.fetch(pathToFileURL(normalized).href);
    });
  }
}
