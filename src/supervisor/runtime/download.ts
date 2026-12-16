/**
 * Native, bounded download primitives shared by the WSL and local runtime
 * resolvers. Rust owns network I/O and atomic publication; TypeScript owns
 * progress callbacks and the helper lifecycle.
 */

import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { tryResolveHostdBinary } from "@/shared/native/hostdBinary";
import { z } from "zod";

const MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024;
const MAX_EVENT_OUTPUT_BYTES = 4 * 1024 * 1024;
const DOWNLOAD_HELPER_TIMEOUT_MS = 30 * 60_000;

export interface DownloadProgressEvent {
  bytesReceived: number;
  bytesTotal: number;
}

export type DownloadProgressListener = (event: DownloadProgressEvent) => void;

export interface DownloadToFileOptions {
  onProgress?: DownloadProgressListener;
  /** AbortSignal honored by terminating and joining the native downloader. */
  signal?: AbortSignal;
  /** Maximum number of response bytes. Defaults to 1 GiB. */
  maxBytes?: number;
  /** Verify this digest before the native helper publishes the destination. */
  sha256?: string;
  /** Called once, after the response completes and before checksum validation. */
  onVerifyStart?: () => void;
}

const safeByteCount = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const downloadEventSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("progress"),
      bytesReceived: safeByteCount,
      bytesTotal: safeByteCount,
    })
    .strict(),
  z.object({ kind: z.literal("verify-start") }).strict(),
  z
    .object({
      kind: z.literal("done"),
      bytesReceived: safeByteCount.min(1),
      sha256: z.string().regex(/^[0-9a-f]{64}$/iu),
    })
    .strict(),
  z
    .object({
      kind: z.literal("error"),
      code: z.string().min(1),
      status: z.number().int().min(100).max(599).nullish(),
      actualSha256: z
        .string()
        .regex(/^[0-9a-f]{64}$/iu)
        .optional(),
    })
    .strict(),
]);
type DownloadEvent = z.infer<typeof downloadEventSchema>;

function abortError(): Error {
  return new DOMException("The operation was aborted.", "AbortError");
}

function boundedDownloadSize(value: number | undefined): number {
  const maxBytes = value ?? MAX_DOWNLOAD_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_DOWNLOAD_BYTES) {
    throw new RangeError(`maxBytes must be an integer between 1 and ${MAX_DOWNLOAD_BYTES}`);
  }
  return maxBytes;
}

function validateDigest(value: string | undefined): void {
  if (value !== undefined && !/^[0-9a-f]{64}$/iu.test(value)) {
    throw new Error("Invalid expected SHA256 digest.");
  }
}

function downloadEnvironment(url: string): Record<string, string> {
  const environment: Record<string, string> = {};
  const extraRoots = process.env.NODE_EXTRA_CA_CERTS;
  if (extraRoots) environment.NODE_EXTRA_CA_CERTS = extraRoots;
  const proxyEnabled =
    process.env.NODE_USE_ENV_PROXY === "1" ||
    process.execArgv.includes("--use-env-proxy") ||
    /(?:^|\s)--use-env-proxy(?:\s|$)/u.test(process.env.NODE_OPTIONS ?? "");
  if (!proxyEnabled) return environment;
  environment.NODE_USE_ENV_PROXY = "1";
  let proxyNames: readonly string[];
  try {
    proxyNames =
      new URL(url).protocol === "https:"
        ? ["HTTPS_PROXY", "https_proxy"]
        : ["HTTP_PROXY", "http_proxy"];
  } catch {
    return environment;
  }
  for (const name of proxyNames) {
    const value = process.env[name];
    if (value) {
      environment[name] = value;
      break;
    }
  }
  const noProxy = process.env.NO_PROXY || process.env.no_proxy;
  if (noProxy) environment[process.env.NO_PROXY ? "NO_PROXY" : "no_proxy"] = noProxy;
  return environment;
}

function parseEvent(line: string): DownloadEvent {
  return downloadEventSchema.parse(JSON.parse(line));
}

function helperError(event: Extract<DownloadEvent, { kind: "error" }>): Error {
  const error =
    event.code === "http-error" && event.status != null
      ? new Error(`HTTP ${event.status} fetching runtime download.`)
      : event.code === "empty-body"
        ? new Error("empty response body for runtime download.")
        : event.code === "sha256-mismatch"
          ? new Error("SHA256 mismatch for runtime download.")
          : event.code === "too-large"
            ? new Error("Source response is too large.")
            : new Error("Runtime download failed.");
  Object.assign(error, { code: event.code });
  return error;
}

async function runNativeDownload(input: {
  binary: string;
  url: string;
  destPath: string;
  tempPath: string;
  maxBytes: number;
  sha256?: string;
  onProgress?: DownloadProgressListener;
  onVerifyStart?: () => void;
  signal?: AbortSignal;
}): Promise<void> {
  if (input.signal?.aborted) throw abortError();
  let child: ChildProcess;
  try {
    child = spawn(input.binary, ["--runtime-download-stdio"], {
      cwd: process.cwd(),
      env: downloadEnvironment(input.url),
      stdio: ["pipe", "pipe", "ignore"],
      shell: false,
      windowsHide: true,
    });
  } catch {
    throw new Error("Could not start the native runtime downloader.");
  }
  const stdin = child.stdin;
  const stdout = child.stdout;
  if (!stdin || !stdout) throw new Error("Native runtime downloader pipes unavailable.");

  await new Promise<void>((resolvePromise, rejectPromise) => {
    let closed = false;
    let stopping: Error | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let outputBytes = 0;
    let lineBuffer = "";
    let response: Extract<DownloadEvent, { kind: "done" }> | undefined;
    let remoteError: Extract<DownloadEvent, { kind: "error" }> | undefined;
    let lastBytesReceived = 0;
    let lastBytesTotal = 0;
    let timeout: ReturnType<typeof setTimeout> | undefined;

    const cleanupListeners = () => {
      if (timeout) clearTimeout(timeout);
      input.signal?.removeEventListener("abort", onAbort);
      stdout.off("data", onOutput);
      stdout.off("error", onStreamError);
      stdin.off("error", onStdinError);
      child.off("error", onChildError);
      child.off("close", onClose);
    };
    // Keep stream error listeners installed until close. Errors from a
    // pipe interrupted during termination must not escape into the supervisor.
    const stopThenFinish = (error: Error) => {
      if (stopping) return;
      stopping = error;
      if (closed || child.exitCode !== null || child.signalCode !== null) return;
      killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }, 2_000);
      killTimer.unref?.();
      child.kill("SIGTERM");
    };
    const onAbort = () => stopThenFinish(abortError());
    const onStreamError = () => stopThenFinish(new Error("Native runtime download stream failed."));
    const onStdinError = () => stopThenFinish(new Error("Native runtime downloader input failed."));
    const onChildError = () => stopThenFinish(new Error("Native runtime downloader failed."));
    const processLine = (line: string) => {
      if (!line || stopping) return;
      if (response || remoteError) {
        stopThenFinish(new Error("Unexpected event after native download completion."));
        return;
      }
      let event: DownloadEvent;
      try {
        event = parseEvent(line);
      } catch {
        stopThenFinish(new Error("Invalid native runtime download response."));
        return;
      }
      if (event.kind === "progress") {
        const received = event.bytesReceived;
        if (received < lastBytesReceived || received > input.maxBytes) {
          stopThenFinish(new Error("Invalid native runtime download progress."));
          return;
        }
        lastBytesReceived = received;
        lastBytesTotal = event.bytesTotal;
        try {
          input.onProgress?.({ bytesReceived: received, bytesTotal: lastBytesTotal });
        } catch {
          stopThenFinish(new Error("Download progress callback failed."));
        }
      } else if (event.kind === "done") {
        if (event.bytesReceived > input.maxBytes || event.bytesReceived < lastBytesReceived) {
          stopThenFinish(new Error("Invalid native runtime download completion."));
          return;
        }
        response = event;
      } else if (event.kind === "verify-start") {
        try {
          input.onVerifyStart?.();
        } catch {
          stopThenFinish(new Error("Download verification callback failed."));
        }
      } else {
        remoteError = event;
      }
    };
    const onOutput = (chunk: Buffer | string) => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      outputBytes += bytes.length;
      if (outputBytes > MAX_EVENT_OUTPUT_BYTES) {
        stopThenFinish(new Error("Native runtime download output exceeded its limit."));
        return;
      }
      lineBuffer += bytes.toString("utf8");
      for (;;) {
        const end = lineBuffer.indexOf("\n");
        if (end < 0) break;
        const line = lineBuffer.slice(0, end).replace(/\r$/u, "");
        lineBuffer = lineBuffer.slice(end + 1);
        processLine(line);
        if (stopping) return;
      }
    };
    const onClose = (code: number | null) => {
      closed = true;
      if (lineBuffer.trim()) processLine(lineBuffer.trim());
      cleanupListeners();
      if (killTimer) clearTimeout(killTimer);
      if (stopping) rejectPromise(stopping);
      else if (remoteError) rejectPromise(helperError(remoteError));
      else if (
        code !== 0 ||
        !response ||
        response.bytesReceived !== lastBytesReceived ||
        (input.sha256 && input.sha256.toLowerCase() !== response.sha256.toLowerCase())
      ) {
        rejectPromise(new Error("Native runtime downloader exited without a valid result."));
      } else resolvePromise();
    };

    stdout.on("data", onOutput);
    stdout.once("error", onStreamError);
    stdin.once("error", onStdinError);
    child.once("error", onChildError);
    child.once("close", onClose);
    input.signal?.addEventListener("abort", onAbort, { once: true });
    timeout = setTimeout(
      () => stopThenFinish(new Error("Runtime download timed out.")),
      DOWNLOAD_HELPER_TIMEOUT_MS,
    );
    timeout.unref?.();
    const request = {
      url: input.url,
      destPath: input.destPath,
      tempPath: input.tempPath,
      maxBytes: input.maxBytes,
      ...(input.sha256 ? { sha256: input.sha256 } : {}),
    };
    stdin.end(`${JSON.stringify(request)}\n`);
    if (input.signal?.aborted) onAbort();
  });
}

/**
 * Stream `url` to `destPath`, emit native progress events, and atomically
 * publish the file only after the response and optional checksum validate.
 */
export async function downloadToFile(
  url: string,
  destPath: string,
  options?: DownloadToFileOptions,
): Promise<void> {
  const maxBytes = boundedDownloadSize(options?.maxBytes);
  validateDigest(options?.sha256);
  if (!isAbsolute(destPath)) throw new Error("Download destination must be an absolute path.");
  const resolvedPath = resolve(destPath);
  if (options?.signal?.aborted) throw abortError();
  const binary = tryResolveHostdBinary();
  if (!binary) throw new Error("poracode-hostd is required for runtime downloads.");
  mkdirSync(dirname(resolvedPath), { recursive: true });
  const tempPath = resolve(dirname(resolvedPath), `.poracode-download-${randomUUID()}.tmp`);
  try {
    await runNativeDownload({
      binary,
      url,
      destPath: resolvedPath,
      tempPath,
      maxBytes,
      ...(options?.sha256 ? { sha256: options.sha256 } : {}),
      ...(options?.onProgress ? { onProgress: options.onProgress } : {}),
      ...(options?.onVerifyStart ? { onVerifyStart: options.onVerifyStart } : {}),
      ...(options?.signal ? { signal: options.signal } : {}),
    });
  } finally {
    await rm(tempPath, { force: true }).catch(() => undefined);
  }
}
