import { StringDecoder } from "node:string_decoder";
import {
  startAcpTerminalTransport,
  type ProviderTransportProcess,
} from "@/shared/native/providerTransportClient";
import { stopProviderTransport } from "@/shared/native/stopProviderTransport";
import { ExpectedStructuredRuntimeError, type CommandSpec } from "../base";
import { classifyOpenCodeError } from "./opencodeErrors";

const URL_LINE_PREFIX = "server listening";
const URL_REGEX = /on\s+(https?:\/\/[^\s]+)/;
const PASSWORD_LINE_PREFIX = "server password";
const PASSWORD_REGEX = /^server password (\S+)$/;
const READY_TIMEOUT_MS = 15_000;

/** Environmental/provider readiness failure, distinct from runtime defects. */
export class OpenCodeReadinessTimeoutError extends ExpectedStructuredRuntimeError {
  override readonly name = "OpenCodeReadinessTimeoutError";
}

const activeServerChildren = new Set<ProviderTransportProcess>();
const stoppingServerChildren = new Map<ProviderTransportProcess, Promise<void>>();
let processExitCleanupRegistered = false;

export interface OpenCodeServerChildObserver {
  readonly exitCode: number | null;
  once(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): void;
  off(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): void;
}

export interface OpenCodeServerHandle {
  readonly child: OpenCodeServerChildObserver;
  readonly baseUrl: Promise<string>;
  /** Server-generated Basic password, announced on stdout after the URL. */
  readonly password: Promise<string>;
  /** Captured stdout/stderr buffer for error diagnostics. */
  readonly formatOutput: () => string;
  dispose(): Promise<void>;
}

interface PendingResolve {
  resolve(ready: { baseUrl: string; password: string }): void;
  reject(err: Error): void;
}

function stopOpenCodeServerChild(child: ProviderTransportProcess): Promise<void> {
  const existing = stoppingServerChildren.get(child);
  if (existing) return existing;
  const stopping = stopProviderTransport(child).finally(() => {
    stoppingServerChildren.delete(child);
  });
  stoppingServerChildren.set(child, stopping);
  return stopping;
}

/** Terminate only `opencode serve` children spawned through {@link spawnOpenCodeServer}. */
export function disposeSpawnedOpenCodeServerHandles(): void {
  for (const child of activeServerChildren) {
    void stopOpenCodeServerChild(child).catch(() => undefined);
  }
}

function registerProcessExitCleanup(): void {
  if (processExitCleanupRegistered) return;
  processExitCleanupRegistered = true;
  process.once("exit", () => disposeSpawnedOpenCodeServerHandles());
}

export function spawnOpenCodeServer(commandSpec: CommandSpec): OpenCodeServerHandle {
  registerProcessExitCleanup();
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string") env[key] = value;
  }
  Object.assign(env, commandSpec.env);
  const { child, ready } = startAcpTerminalTransport({
    command: commandSpec.command,
    args: commandSpec.args,
    ...(commandSpec.cwd ? { cwd: commandSpec.cwd } : {}),
    env,
  });
  activeServerChildren.add(child);

  let stdoutBuf = "";
  let stdoutAll = "";
  let stderrBuf = "";
  let baseUrl: string | undefined;
  let password: string | undefined;
  let pending: PendingResolve | undefined;
  const stdoutDecoder = new StringDecoder("utf8");
  const stderrDecoder = new StringDecoder("utf8");

  const readyPromise = new Promise<{ baseUrl: string; password: string }>((resolve, reject) => {
    pending = { resolve, reject };
  });

  // The two readiness promises come off the same deferred; a caller that only
  // awaits one must not turn the other into an unhandled rejection.
  const baseUrlPromise = readyPromise.then((ready) => ready.baseUrl);
  const passwordPromise = readyPromise.then((ready) => ready.password);
  baseUrlPromise.catch(() => undefined);
  passwordPromise.catch(() => undefined);

  const settleIfReady = () => {
    if (!baseUrl || !password) return;
    clearTimeout(readyTimeout);
    pending?.resolve({ baseUrl, password });
  };

  // Spawn-error and early-exit guards (mirrors OpenCode 1 sdkServer.ts).
  child.once("error", (err) => {
    pending?.reject(
      new Error(classifyOpenCodeError({ cause: err, operation: "spawn opencode serve" })),
    );
  });
  child.once("exit", (code, signal) => {
    if (!baseUrl || !password) {
      const detail = formatOutput();
      const exitMessage = `opencode serve exited before ready (code=${code} signal=${signal}).${detail}`;
      // Run the captured stdout/stderr through the classifier too — a binary
      // that bails out on macOS quarantine, ENOENT, or a missing libc usually
      // prints something useful before exit, and we want the user-facing
      // message to reflect that instead of a bare exit code.
      pending?.reject(
        new Error(
          classifyOpenCodeError({
            cause: new Error(`${exitMessage}\n${detail}`),
            operation: "opencode serve",
          }),
        ),
      );
    }
  });
  const readyTimeout = setTimeout(() => {
    if (!baseUrl || !password) {
      pending?.reject(
        new OpenCodeReadinessTimeoutError(
          classifyOpenCodeError({
            cause: new Error(
              `opencode serve did not emit its ready URL and password within ${READY_TIMEOUT_MS}ms`,
            ),
            operation: "opencode serve",
          }),
        ),
      );
    }
  }, READY_TIMEOUT_MS);
  // Don't keep the event loop alive on this timer.
  if (typeof readyTimeout.unref === "function") readyTimeout.unref();

  const consumeStdout = (chunk: string): void => {
    stdoutBuf += chunk;
    // Scan complete lines for the two ready markers: the bind URL first, then
    // the generated password the server prints right after it. A partial
    // trailing chunk stays buffered — matching on it could read a truncated
    // URL and strand every later request.
    const lines = stdoutBuf.split("\n");
    stdoutBuf = lines.pop() ?? "";
    for (const raw of lines) {
      const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      // Readiness credentials are transport state, never diagnostic output.
      if (!line.startsWith(PASSWORD_LINE_PREFIX)) {
        stdoutAll = (stdoutAll + line + "\n").slice(-32_000);
      }
      if (!baseUrl && line.startsWith(URL_LINE_PREFIX)) {
        const m = line.match(URL_REGEX);
        if (m && m[1]) baseUrl = m[1];
      }
      if (!password && line.startsWith(PASSWORD_LINE_PREFIX)) {
        const m = line.match(PASSWORD_REGEX);
        if (m && m[1]) password = m[1];
      }
    }
    // Discard oversized incomplete diagnostic lines without retaining a
    // possible password fragment as a new line.
    if (stdoutBuf.length > 64_000) stdoutBuf = stdoutBuf.slice(0, 64_000);
    settleIfReady();
  };
  const consumeStderr = (chunk: string): void => {
    // opencode emits structured `INFO ...` lines on stderr when run with
    // --print-logs; treat as diagnostic output, not errors.
    stderrBuf += chunk;
    // Keep the buffer bounded to avoid unbounded growth.
    if (stderrBuf.length > 64_000) {
      stderrBuf = stderrBuf.slice(-32_000);
    }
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
    const bytes = Buffer.from(output.data, "base64");
    if (output.stream === "stdout") consumeStdout(stdoutDecoder.write(bytes));
    else consumeStderr(stderrDecoder.write(bytes));
  });
  child.once("close", () => {
    consumeStdout(stdoutDecoder.end());
    consumeStderr(stderrDecoder.end());
    activeServerChildren.delete(child);
  });

  void ready.catch((error: unknown) => {
    pending?.reject(
      new Error(
        classifyOpenCodeError({
          cause: error,
          operation: "spawn opencode serve",
        }),
      ),
    );
  });

  function formatOutput(): string {
    const redact = (text: string) =>
      (password ? text.replaceAll(password, "[redacted]") : text).replace(
        /server password[^\r\n]*/g,
        "server password [redacted]",
      );
    const out = redact(stdoutAll).trim();
    const err = redact(stderrBuf).trim();
    const parts: string[] = [];
    if (out) parts.push(`\n--- opencode stdout ---\n${out}`);
    if (err) parts.push(`\n--- opencode stderr ---\n${err}`);
    return parts.join("");
  }

  let disposePromise: Promise<void> | undefined;
  function dispose(): Promise<void> {
    clearTimeout(readyTimeout);
    disposePromise ??= stopOpenCodeServerChild(child);
    return disposePromise;
  }

  return {
    child,
    baseUrl: baseUrlPromise,
    password: passwordPromise,
    formatOutput,
    dispose,
  };
}
