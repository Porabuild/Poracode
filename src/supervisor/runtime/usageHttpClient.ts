import type { HttpClient, HttpRequest, HttpResponse } from "@poracode/agents-usage";
import { spawn } from "node:child_process";
import { tryResolveHostdBinary } from "@/shared/native/hostdBinary";

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TIMEOUT_MS = 120_000;
const MAX_REQUEST_BODY_BYTES = 2 * 1024 * 1024;
const MAX_REQUEST_FRAME_BYTES = 3 * 1024 * 1024;
const MAX_RESPONSE_BODY_BYTES = 32 * 1024 * 1024;
const MAX_RESPONSE_FRAME_BYTES = 44 * 1024 * 1024;

interface NativeUsageSuccess {
  status: number;
  headers: Record<string, string>;
  bodyBase64: string;
  setCookies?: string[];
}

function timeoutMs(value: number | undefined): number {
  const timeout = value ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > MAX_TIMEOUT_MS) {
    throw new RangeError(`timeoutMs must be between 1 and ${MAX_TIMEOUT_MS}`);
  }
  return timeout;
}

function usageEnvironment(url: string): Record<string, string> {
  const env: Record<string, string> = {};
  if (process.env.NODE_EXTRA_CA_CERTS) env.NODE_EXTRA_CA_CERTS = process.env.NODE_EXTRA_CA_CERTS;
  const proxyEnabled =
    process.env.NODE_USE_ENV_PROXY === "1" ||
    process.execArgv.includes("--use-env-proxy") ||
    /(?:^|\s)--use-env-proxy(?:\s|$)/u.test(process.env.NODE_OPTIONS ?? "");
  if (!proxyEnabled) return env;
  env.NODE_USE_ENV_PROXY = "1";
  let protocol: string;
  try {
    protocol = new URL(url).protocol;
  } catch {
    return env;
  }
  const proxyNames =
    protocol === "https:" ? ["HTTPS_PROXY", "https_proxy"] : ["HTTP_PROXY", "http_proxy"];
  for (const name of proxyNames) {
    const value = process.env[name];
    if (value) {
      env[name] = value;
      break;
    }
  }
  const noProxy = process.env.NO_PROXY || process.env.no_proxy;
  if (noProxy) env[process.env.NO_PROXY ? "NO_PROXY" : "no_proxy"] = noProxy;
  return env;
}

function makeRequestFrame(req: HttpRequest, maxResponseBytes: number): string {
  if (req.body !== undefined && req.bodyBytes !== undefined) {
    throw new TypeError("Usage HTTP request cannot provide both body and bodyBytes.");
  }
  const bodyBytes =
    req.bodyBytes === undefined
      ? req.body === undefined
        ? undefined
        : Buffer.from(req.body, "utf8")
      : Buffer.from(req.bodyBytes);
  if (bodyBytes && bodyBytes.byteLength > MAX_REQUEST_BODY_BYTES) {
    throw new RangeError("Usage HTTP request body exceeds its limit.");
  }
  const request = {
    url: req.url,
    ...(req.method ? { method: req.method } : {}),
    ...(req.headers ? { headers: req.headers } : {}),
    ...(req.body !== undefined ? { body: req.body } : {}),
    ...(bodyBytes !== undefined && req.body === undefined
      ? { bodyBase64: bodyBytes.toString("base64") }
      : {}),
    timeoutMs: timeoutMs(req.timeoutMs),
    maxResponseBytes,
    ...(req.redirect ? { redirect: req.redirect } : {}),
  };
  const frame = `${JSON.stringify(request)}\n`;
  if (Buffer.byteLength(frame) > MAX_REQUEST_FRAME_BYTES) {
    throw new RangeError("Usage HTTP request exceeds its frame limit.");
  }
  return frame;
}

function safeResponse(value: unknown, maxResponseBytes: number): NativeUsageSuccess {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Native usage HTTP returned an invalid response.");
  }
  const record = value as Record<string, unknown>;
  if (typeof record.error === "string") {
    const error = new Error("Native usage HTTP request failed.");
    Object.assign(error, {
      code: /^[a-z0-9-]{1,64}$/u.test(record.error) ? record.error : "native-error",
    });
    throw error;
  }
  if (
    !Number.isInteger(record.status) ||
    (record.status as number) < 100 ||
    (record.status as number) > 599 ||
    !record.headers ||
    typeof record.headers !== "object" ||
    Array.isArray(record.headers) ||
    typeof record.bodyBase64 !== "string" ||
    record.bodyBase64.length > Math.ceil(maxResponseBytes / 3) * 4 ||
    record.bodyBase64.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]*={0,2}$/u.test(record.bodyBase64) ||
    Object.keys(record.headers).length > 256 ||
    (record.setCookies !== undefined &&
      (!Array.isArray(record.setCookies) ||
        !record.setCookies.every((cookie) => typeof cookie === "string")))
  ) {
    throw new Error("Native usage HTTP returned an invalid response.");
  }
  const headers: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [key, headerValue] of Object.entries(record.headers)) {
    if (typeof headerValue !== "string") {
      throw new Error("Native usage HTTP returned invalid headers.");
    }
    headers[key.toLowerCase()] = headerValue;
  }
  return {
    status: record.status as number,
    headers,
    bodyBase64: record.bodyBase64,
    ...(record.setCookies ? { setCookies: record.setCookies as string[] } : {}),
  };
}

function nativeUsageRequest(
  binary: string,
  req: HttpRequest,
  maxResponseBytes: number,
  signal?: AbortSignal,
): Promise<HttpResponse> {
  if (signal?.aborted)
    return Promise.reject(new DOMException("The operation was aborted.", "AbortError"));
  const frame = makeRequestFrame(req, maxResponseBytes);
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(binary, ["--usage-http-stdio"], {
      env: usageEnvironment(req.url),
      stdio: ["pipe", "pipe", "ignore"],
      shell: false,
      windowsHide: true,
    });
  } catch {
    throw new Error("Native usage HTTP helper could not start.");
  }
  const stdin = child.stdin;
  const stdout = child.stdout;
  if (!stdin || !stdout) {
    child.kill("SIGKILL");
    throw new Error("Native usage HTTP pipes are unavailable.");
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let outputBytes = 0;
    const output: Buffer[] = [];
    let forceTimer: ReturnType<typeof setTimeout> | undefined;
    const timeout = setTimeout(
      () => stop(new DOMException("The operation was aborted.", "AbortError")),
      timeoutMs(req.timeoutMs),
    );

    const cleanup = () => {
      clearTimeout(timeout);
      if (forceTimer) clearTimeout(forceTimer);
      signal?.removeEventListener("abort", onAbort);
      stdout.removeListener("data", onData);
      stdout.removeListener("error", onError);
      stdin.removeListener("error", onError);
      child.removeListener("error", onError);
      child.removeListener("close", onClose);
    };
    const finish = (error?: Error, response?: HttpResponse) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else if (response) resolve(response);
      else reject(new Error("Native usage HTTP returned no response."));
    };
    const stop = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      const close = () => {
        if (forceTimer) clearTimeout(forceTimer);
        reject(error);
      };
      if (child.exitCode !== null || child.signalCode !== null) {
        close();
        return;
      }
      child.once("close", close);
      child.kill("SIGTERM");
      forceTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }, 2_000);
      forceTimer.unref?.();
    };
    const onAbort = () => stop(new DOMException("The operation was aborted.", "AbortError"));
    const onError = () => stop(new Error("Native usage HTTP helper failed."));
    const onData = (chunk: Buffer | string) => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      outputBytes += bytes.byteLength;
      if (outputBytes > MAX_RESPONSE_FRAME_BYTES) {
        stop(new Error("Native usage HTTP response exceeded its frame limit."));
        return;
      }
      output.push(bytes);
    };
    const onClose = (code: number | null) => {
      if (settled) return;
      if (code !== 0) {
        finish(new Error("Native usage HTTP helper exited without a response."));
        return;
      }
      try {
        const raw = Buffer.concat(output);
        const parsed = safeResponse(JSON.parse(raw.toString("utf8").trim()), maxResponseBytes);
        const bodyBytes = Buffer.from(parsed.bodyBase64, "base64");
        if (
          bodyBytes.byteLength > maxResponseBytes ||
          bodyBytes.toString("base64") !== parsed.bodyBase64
        ) {
          finish(new Error("Native usage HTTP response exceeded its body limit."));
          return;
        }
        const response: HttpResponse = {
          status: parsed.status,
          headers: parsed.headers,
          body: bodyBytes.toString("utf8"),
          bodyBytes,
          ...(parsed.setCookies?.length ? { setCookies: parsed.setCookies } : {}),
        };
        finish(undefined, response);
      } catch (error) {
        finish(error instanceof Error ? error : new Error("Invalid native usage HTTP response."));
      }
    };

    stdout.on("data", onData);
    stdout.once("error", onError);
    stdin.once("error", onError);
    child.once("error", onError);
    child.once("close", onClose);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
      return;
    }
    stdin.end(frame);
  });
}

/** Production HTTP client. Rust owns TLS, redirects, bounded I/O, retry, and cookies. */
export function createNativeUsageHttpClient(options?: { maxResponseBytes?: number }): HttpClient & {
  requestWithSignal(req: HttpRequest, signal?: AbortSignal): Promise<HttpResponse>;
} {
  const maxResponseBytes = options?.maxResponseBytes ?? MAX_RESPONSE_BODY_BYTES;
  if (
    !Number.isSafeInteger(maxResponseBytes) ||
    maxResponseBytes < 1 ||
    maxResponseBytes > MAX_RESPONSE_BODY_BYTES
  ) {
    throw new RangeError(`maxResponseBytes must be between 1 and ${MAX_RESPONSE_BODY_BYTES}`);
  }
  const requestWithSignal = async (
    req: HttpRequest,
    signal?: AbortSignal,
  ): Promise<HttpResponse> => {
    const binary = tryResolveHostdBinary();
    if (!binary) throw new Error("poracode-hostd is required for usage HTTP requests.");
    return nativeUsageRequest(binary, req, maxResponseBytes, signal);
  };
  return {
    request: requestWithSignal,
    requestWithSignal,
  };
}
