import { spawnSync } from "node:child_process";
import { tryResolveHostdBinary } from "./hostdBinary";

const FRAME_HEADER_BYTES = 5;
const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_TIMEOUT_MS = 24 * 60 * 60 * 1_000;

export interface NativeCommandSyncOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeout?: number;
  maxBuffer?: number;
}

export interface NativeCommandSyncResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

function frame(value: unknown): Buffer {
  const payload = Buffer.from(JSON.stringify(value), "utf8");
  if (payload.length > MAX_FRAME_BYTES) throw new Error("Native command request is too large.");
  const result = Buffer.allocUnsafe(FRAME_HEADER_BYTES + payload.length);
  result.writeUInt32BE(payload.length, 0);
  result[4] = 1;
  payload.copy(result, FRAME_HEADER_BYTES);
  return result;
}

function request(
  command: string,
  args: readonly string[],
  options: NativeCommandSyncOptions,
): Buffer {
  const timeoutMs = options.timeout ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS)
    throw new Error("Native command timeout is outside the supported range.");
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(options.env ?? process.env)) {
    if (typeof value === "string") env[key] = value;
  }
  return Buffer.concat([
    frame({ kind: "hello", protocolVersion: 1, role: "host" }),
    frame({
      kind: "start",
      provider: "one-shot",
      command,
      args,
      cwd: options.cwd ?? process.cwd(),
      env,
      gracefulStdinEof: true,
      timeoutMs,
    }),
    frame({ kind: "stdinEnd" }),
  ]);
}

function decodeFrames(data: Buffer, allowIncompleteTail = false): Record<string, unknown>[] {
  const messages: Record<string, unknown>[] = [];
  let offset = 0;
  while (offset < data.length) {
    if (data.length - offset < FRAME_HEADER_BYTES) {
      if (allowIncompleteTail) break;
      throw new Error("Truncated native command frame.");
    }
    const size = data.readUInt32BE(offset);
    if (size > MAX_FRAME_BYTES || data[offset + 4] !== 1)
      throw new Error("Invalid native command frame.");
    offset += FRAME_HEADER_BYTES;
    if (data.length - offset < size) {
      if (allowIncompleteTail) break;
      throw new Error("Truncated native command frame.");
    }
    const parsed: unknown = JSON.parse(data.toString("utf8", offset, offset + size));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
      messages.push(parsed as Record<string, unknown>);
    offset += size;
  }
  return messages;
}

/** Synchronous counterpart for legacy synchronous executable discovery paths. */
export function runNativeCommandSync(
  command: string,
  args: readonly string[],
  options: NativeCommandSyncOptions = {},
): NativeCommandSyncResult {
  const hostd = tryResolveHostdBinary();
  if (!hostd)
    return { status: null, stdout: "", stderr: "", error: new Error("Missing native hostd.") };
  let input: Buffer;
  try {
    input = request(command, args, options);
  } catch (error) {
    return {
      status: null,
      stdout: "",
      stderr: "",
      error: error instanceof Error ? error : new Error(String(error)),
    };
  }
  const result = spawnSync(hostd, ["--one-shot-transport"], {
    input,
    encoding: "buffer",
    shell: false,
    windowsHide: true,
    // Leave the native owner time to terminate/reap the child after its deadline.
    timeout: (options.timeout ?? DEFAULT_TIMEOUT_MS) + 4_000,
    maxBuffer: options.maxBuffer ?? 1024 * 1024,
  });
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  let status: number | null = result.error ? null : result.status;
  let nativeErrorCode: unknown;
  let sawExit = false;
  try {
    for (const message of decodeFrames(
      Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.alloc(0),
      Boolean(result.error),
    )) {
      switch (message.kind) {
        case "terminalOutput": {
          const data =
            typeof message.data === "string"
              ? Buffer.from(message.data, "base64")
              : Buffer.alloc(0);
          if (message.stream === "stdout") stdout.push(data);
          else if (message.stream === "stderr") stderr.push(data);
          break;
        }
        case "exit":
          sawExit = true;
          if (typeof message.code === "number") status = message.code;
          else if (message.signal) status = 1;
          break;
        case "error":
          nativeErrorCode = message.code;
          if (typeof message.message === "string") stderr.push(Buffer.from(message.message));
          if (
            message.code === "ENOENT" ||
            message.code === "EACCES" ||
            message.code === "ETIMEDOUT"
          )
            status = null;
          else if (status === null) status = 1;
          break;
      }
    }
  } catch (error) {
    return {
      status: null,
      stdout: Buffer.concat(stdout).toString("utf8"),
      stderr: Buffer.concat(stderr).toString("utf8"),
      error: error instanceof Error ? error : new Error(String(error)),
    };
  }
  if (result.error) {
    return { status, stdout: "", stderr: "", error: result.error };
  }
  if (nativeErrorCode === "ETIMEDOUT") {
    const timeoutMessage = Buffer.concat(stderr).toString("utf8");
    return {
      status: null,
      stdout: Buffer.concat(stdout).toString("utf8"),
      stderr: timeoutMessage,
      error: Object.assign(new Error("Native command timed out."), { code: "ETIMEDOUT" }),
    };
  }
  if (nativeErrorCode === "ENOENT" || nativeErrorCode === "EACCES") {
    const error = Object.assign(
      new Error(
        nativeErrorCode === "ENOENT"
          ? "Command executable was not found."
          : "Command executable could not be started.",
      ),
      { code: nativeErrorCode },
    );
    return {
      status: null,
      stdout: Buffer.concat(stdout).toString("utf8"),
      stderr: Buffer.concat(stderr).toString("utf8"),
      error,
    };
  }
  if (!sawExit) {
    return {
      status: null,
      stdout: Buffer.concat(stdout).toString("utf8"),
      stderr: Buffer.concat(stderr).toString("utf8"),
      error: Object.assign(new Error("Native command transport closed before reporting exit."), {
        code: "EIO",
      }),
    };
  }
  return {
    status,
    stdout: Buffer.concat(stdout).toString("utf8"),
    stderr: Buffer.concat(stderr).toString("utf8"),
  };
}
