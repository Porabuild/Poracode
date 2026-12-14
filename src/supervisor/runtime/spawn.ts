import {
  startOneShotTransport,
  type ProviderTransportProcess,
} from "@/shared/native/providerTransportClient";
import { stopProviderTransport } from "@/shared/native/stopProviderTransport";

export interface SpawnAndAwaitExitOptions {
  /** Hard deadline for the child; timeout settles only after native termination is confirmed. */
  timeoutMs?: number;
  /** Caller cancellation; behaves like the timeout for process termination. */
  signal?: AbortSignal;
  /** Human-readable label for error messages (defaults to the command). */
  label?: string;
  /** Optional output consumer used by runtime availability probes. */
  onStdout?: (chunk: Buffer) => void;
}

/** Retain only the diagnostic tail, including chatty login-shell probe failures. */
const STDERR_MAX_CHARS = 64 * 1024;

/**
 * Run a one-shot process through hostd. Native owns process-tree termination;
 * this adapter preserves stderr diagnostics and waits for confirmed helper exit
 * after timeout or cancellation before releasing resources to the caller.
 */
export function spawnAndAwaitExit(
  command: string,
  args: readonly string[],
  options?: SpawnAndAwaitExitOptions,
): Promise<void> {
  const label = options?.label ?? command;
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string") env[key] = value;
  }

  let child: ProviderTransportProcess;
  let ready: Promise<void>;
  try {
    ({ child, ready } = startOneShotTransport({ command, args, env }));
  } catch (error) {
    return Promise.reject(error);
  }

  return new Promise<void>((resolve, reject) => {
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopping: Promise<void> | undefined;

    const clearDeadline = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      options?.signal?.removeEventListener("abort", onAbort);
    };
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearDeadline();
      if (error) reject(error);
      else resolve();
    };
    const deadlineError = (): Error => {
      if (timedOut) {
        return new Error(`${label} timed out after ${options?.timeoutMs}ms: ${stderr.trim()}`);
      }
      const reason = options?.signal?.reason;
      return reason instanceof Error ? reason : new Error(`${label} aborted`);
    };
    const unconfirmedExitError = (cause: unknown): Error => {
      const detail = stderr.trim() ? `: ${stderr.trim()}` : "";
      const trigger = timedOut ? `timed out after ${options?.timeoutMs}ms` : "was aborted";
      const pid = child.providerPid ?? child.pid ?? "unknown";
      const error = new Error(
        `${label} ${trigger} and could not be confirmed exited after SIGKILL; ` +
          `process ${pid} may still be running${detail}`,
      );
      if (cause instanceof Error) error.cause = cause;
      return error;
    };
    const stop = (): void => {
      stopping ??= stopProviderTransport(child);
      void stopping.then(
        () => {
          if (timedOut || aborted) finish(deadlineError());
        },
        (error: unknown) => finish(unconfirmedExitError(error)),
      );
    };
    const onAbort = (): void => {
      aborted = true;
      stop();
    };

    child.messages.on("data", (message: unknown) => {
      if (!message || typeof message !== "object") return;
      const output = message as { kind?: unknown; stream?: unknown; data?: unknown };
      if (
        output.kind !== "terminalOutput" ||
        (output.stream !== "stdout" && output.stream !== "stderr") ||
        typeof output.data !== "string"
      ) {
        return;
      }
      const chunk = Buffer.from(output.data, "base64");
      if (output.stream === "stdout") {
        options?.onStdout?.(chunk);
      } else {
        stderr = (stderr + chunk.toString()).slice(-STDERR_MAX_CHARS);
      }
    });
    child.once("error", (error: Error) => {
      if (timedOut || aborted) stop();
      else finish(error);
    });
    child.once("close", (code: number | null) => {
      if (timedOut || aborted) {
        finish(deadlineError());
      } else if (code === 0) {
        finish();
      } else {
        finish(new Error(`${label} exited ${code}: ${stderr.trim()}`));
      }
    });
    void ready.catch((error: unknown) => {
      if (timedOut || aborted) {
        stop();
      } else {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    });

    options?.signal?.addEventListener("abort", onAbort, { once: true });
    if (options?.timeoutMs) {
      timer = setTimeout(() => {
        timedOut = true;
        stop();
      }, options.timeoutMs);
      timer.unref?.();
    }
    if (options?.signal?.aborted) onAbort();
  });
}

/** Shared legacy error contract: keep resources owned when child exit remains unproved. */
export function exitCouldNotBeConfirmed(error: unknown): error is Error {
  return error instanceof Error && error.message.includes("could not be confirmed exited");
}
