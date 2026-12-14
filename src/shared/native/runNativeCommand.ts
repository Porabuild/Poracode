import { startOneShotTransport } from "@/shared/native/providerTransportClient";
import { stopProviderTransport } from "@/shared/native/stopProviderTransport";

export interface NativeCommandOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeout?: number;
  maxBuffer?: number;
  input?: string;
  signal?: AbortSignal;
  /** Reject cancellation if the native process owner cannot confirm termination. */
  requireStopConfirmation?: boolean;
}

/** Keep arguments, environment and output out of diagnostic messages. */
export class NativeCommandError extends Error {
  constructor(
    readonly code: number | string,
    readonly stdout: string,
    readonly stderr: string,
  ) {
    super("Native command failed (" + code + ").");
  }
}

/** Capture UTF-8 output with a per-stream byte budget. The native owner reaps the process tree. */
export async function runNativeCommand(
  command: string,
  args: readonly string[],
  options?: NativeCommandOptions,
): Promise<{ stdout: string; stderr: string }> {
  const result = await captureNativeCommand(command, args, options);
  return { stdout: result.stdout.toString("utf8"), stderr: result.stderr.toString("utf8") };
}

/** Capture binary output without UTF-8 conversion, with the same lifecycle and limits. */
export function runNativeCommandBytes(
  command: string,
  args: readonly string[],
  options?: NativeCommandOptions,
): Promise<{ stdout: Buffer; stderr: Buffer }> {
  return captureNativeCommand(command, args, options);
}

async function captureNativeCommand(
  command: string,
  args: readonly string[],
  options?: NativeCommandOptions,
): Promise<{ stdout: Buffer; stderr: Buffer }> {
  if (options?.signal?.aborted) {
    throw new NativeCommandError("ABORT_ERR", "", "");
  }
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(options?.env ?? process.env)) {
    if (typeof value === "string") env[key] = value;
  }
  const { child, ready } = startOneShotTransport({
    command,
    args,
    ...(options?.cwd ? { cwd: options.cwd } : {}),
    env,
  });

  return new Promise((resolve, reject) => {
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let stopping: Promise<void> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (code: number | string, stop = false) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      options?.signal?.removeEventListener("abort", onAbort);
      const complete = () => {
        const stdoutBuffer = Buffer.concat(stdout);
        const stderrBuffer = Buffer.concat(stderr);
        if (code === 0) resolve({ stdout: stdoutBuffer, stderr: stderrBuffer });
        else
          reject(
            new NativeCommandError(
              code,
              stdoutBuffer.toString("utf8"),
              stderrBuffer.toString("utf8"),
            ),
          );
      };
      if (stop) {
        stopping ??= stopProviderTransport(child);
        void stopping.then(complete, () => {
          if (options?.requireStopConfirmation) {
            reject(new NativeCommandError("STOP_UNCONFIRMED", "", ""));
          } else {
            complete();
          }
        });
      } else {
        complete();
      }
    };
    const onAbort = () => finish("ABORT_ERR", true);
    const onOutput = (message: unknown) => {
      if (settled) return;
      if (!message || typeof message !== "object") return;
      const output = message as { kind?: unknown; stream?: unknown; data?: unknown };
      if (
        output.kind !== "terminalOutput" ||
        (output.stream !== "stdout" && output.stream !== "stderr") ||
        typeof output.data !== "string"
      ) {
        return;
      }
      const stream = output.stream;
      const bytes = Buffer.from(output.data, "base64");
      if (stream === "stdout") {
        stdoutBytes += bytes.length;
        if (stdoutBytes > (options?.maxBuffer ?? 1024 * 1024)) {
          finish("ERR_CHILD_PROCESS_STDIO_MAXBUFFER", true);
          return;
        }
        stdout.push(bytes);
      } else {
        stderrBytes += bytes.length;
        if (stderrBytes > (options?.maxBuffer ?? 1024 * 1024)) {
          finish("ERR_CHILD_PROCESS_STDIO_MAXBUFFER", true);
          return;
        }
        stderr.push(bytes);
      }
    };

    child.messages.on("data", onOutput);
    const onFailure = (error: unknown) => {
      const code = (error as { nativeLaunchCode?: unknown } | null)?.nativeLaunchCode;
      finish(code === "ENOENT" || code === "EACCES" ? code : "EIO");
    };
    child.once("error", onFailure);
    child.once("close", (code) => finish(code ?? "EIO"));
    options?.signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => finish("ETIMEDOUT", true), options?.timeout ?? 30_000);
    timer.unref?.();

    void ready.then(() => {
      if (settled) return;
      child.stdin.end(options?.input);
    }, onFailure);
    if (options?.signal?.aborted) onAbort();
  });
}
