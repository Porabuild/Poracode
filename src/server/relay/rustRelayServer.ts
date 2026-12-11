/**
 * Launch the staged Rust `poracode-relay` binary for the standalone relay CLI.
 *
 * The native binary replaces the Node relay when `tryResolveRelayBinary()`
 * finds a staged/debug build: `--serve --host <ip> --port <n>` prints one
 * ready JSON line and serves until a termination signal. The Node relay stays
 * the fallback when no binary is staged, and `PORACODE_RELAY_USE_NODE=1`
 * forces it so the relay parity tests can pin the reference implementation.
 */
import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import { tryResolveRelayBinary } from "./rustRelayBinary";

const DEFAULT_READY_TIMEOUT_MS = 15_000;
const STOP_ESCALATION_TIMEOUT_MS = 5_000;
const STDERR_TAIL_CHARS = 8 * 1024;
const MAX_TCP_PORT = 65_535;

export interface RustRelayLaunchOptions {
  readonly host: string;
  readonly port: number;
  /** Configured external HTTPS origin whose child hostnames serve forwards. */
  readonly forwardBaseUrl?: string;
}

/** The one JSON line `poracode-relay --serve` prints before accepting traffic. */
export interface RustRelayReadyLine {
  readonly event: "ready";
  readonly address: string;
  readonly port: number;
  readonly url: string;
}

export interface RustRelayServerExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

/** Which relay implementation this launch should run. */
export type RelayLaunchPlan =
  | { readonly kind: "rust"; readonly binaryPath: string }
  | { readonly kind: "node" };

/**
 * Pick the Rust relay only when a staged binary exists and parity tests have
 * not forced the Node reference implementation. `resolveBinary` is a test
 * seam; production uses the non-throwing staged resolver.
 */
export function resolveRelayLaunchPlan(
  env: NodeJS.ProcessEnv = process.env,
  resolveBinary: () => string | undefined = tryResolveRelayBinary,
): RelayLaunchPlan {
  if (env.PORACODE_RELAY_USE_NODE?.trim() === "1") return { kind: "node" };
  const binaryPath = resolveBinary();
  return binaryPath === undefined ? { kind: "node" } : { kind: "rust", binaryPath };
}

/**
 * `poracode-relay --serve` arguments. The binary reads the public base URL
 * from the inherited environment; the forward base URL has an explicit flag.
 */
export function relayServerArguments(options: RustRelayLaunchOptions): string[] {
  const args = ["--serve", "--host", options.host, "--port", String(options.port)];
  if (options.forwardBaseUrl !== undefined && options.forwardBaseUrl.length > 0) {
    args.push("--forward-base-url", options.forwardBaseUrl);
  }
  return args;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** Parse the `--serve` ready line; anything that is not a complete document yields `undefined`. */
export function parseRelayReadyLine(line: string): RustRelayReadyLine | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || parsed.event !== "ready") return undefined;
  const { address, port, url } = parsed;
  if (typeof address !== "string" || address.length === 0) return undefined;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > MAX_TCP_PORT) {
    return undefined;
  }
  if (typeof url !== "string" || url.length === 0) return undefined;
  return { event: "ready", address, port, url };
}

export interface RunningRustRelay {
  readonly ready: RustRelayReadyLine;
  /** Resolves when the child exits; `code` is null for a signal-terminated child. */
  readonly exited: Promise<RustRelayServerExit>;
  /** Child exit status, or null while it is still running. */
  readonly exitCode: number | null;
  /** Forward a termination signal (default SIGTERM) and await the child's exit. */
  stop(signal?: NodeJS.Signals): Promise<RustRelayServerExit>;
}

export interface SpawnRustRelayServerOptions extends RustRelayLaunchOptions {
  readonly binaryPath: string;
  /** How long to wait for the ready line. Defaults to 15s. */
  readonly readyTimeoutMs?: number;
  /** How long `stop()` waits before escalating to SIGKILL. Defaults to 5s. */
  readonly stopTimeoutMs?: number;
}

interface ReadyWaitState {
  stderr: string;
}

/** Child with stdin ignored and captured stdout/stderr. */
type RelayChild = ChildProcessByStdio<null, Readable, Readable>;

function stderrDetail(state: ReadyWaitState): string {
  return state.stderr ? ` stderr: ${state.stderr.trim()}` : "";
}

function waitForReadyLine(
  child: RelayChild,
  state: ReadyWaitState,
  timeoutMs: number,
): Promise<RustRelayReadyLine> {
  child.stdout.setEncoding("utf8");
  return new Promise<RustRelayReadyLine>((resolveReady, rejectReady) => {
    let buffer = "";
    let timer: NodeJS.Timeout | undefined;
    let settled = false;

    const finish = (): void => {
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      child.stdout.off("data", onData);
      child.stdout.off("close", onStdoutClose);
      child.off("exit", onExit);
      child.off("error", onError);
    };
    const fail = (error: Error): void => {
      if (settled) return;
      finish();
      rejectReady(error);
    };
    const onData = (chunk: string): void => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (!line) continue;
        const ready = parseRelayReadyLine(line);
        if (!ready) {
          fail(new Error(`poracode-relay printed an unexpected ready line: ${line.slice(0, 512)}`));
          return;
        }
        finish();
        resolveReady(ready);
        return;
      }
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      fail(
        new Error(
          `poracode-relay exited before its ready line (code ${String(code)}, signal ${String(signal)}).${stderrDetail(state)}`,
        ),
      );
    };
    const onError = (error: Error): void => {
      fail(new Error(`Failed to launch poracode-relay: ${error.message}`));
    };
    const onStdoutClose = (): void => {
      fail(new Error(`poracode-relay closed stdout before its ready line.${stderrDetail(state)}`));
    };

    timer = setTimeout(() => {
      fail(
        new Error(
          `poracode-relay did not print a ready line within ${timeoutMs}ms.${stderrDetail(state)}`,
        ),
      );
    }, timeoutMs);
    child.stdout.on("data", onData);
    child.stdout.on("close", onStdoutClose);
    child.on("exit", onExit);
    child.on("error", onError);
  });
}

function waitForExit(exited: Promise<RustRelayServerExit>, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolveWait) => {
    const timer = setTimeout(() => resolveWait(false), timeoutMs);
    void exited.then(() => {
      clearTimeout(timer);
      resolveWait(true);
    });
  });
}

async function stopChild(
  child: RelayChild,
  exited: Promise<RustRelayServerExit>,
  signal: NodeJS.Signals,
  timeoutMs: number,
): Promise<RustRelayServerExit> {
  if (child.exitCode === null && child.signalCode === null) child.kill(signal);
  if (await waitForExit(exited, timeoutMs)) return exited;
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  return exited;
}

/**
 * Spawn `poracode-relay --serve` and resolve only after its ready line parsed.
 * Child stderr is mirrored to the CLI's stderr and retained (bounded) for
 * startup diagnostics; child stdout is forwarded after the ready line.
 */
export async function spawnRustRelayServer(
  options: SpawnRustRelayServerOptions,
): Promise<RunningRustRelay> {
  const child = spawn(options.binaryPath, relayServerArguments(options), {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const state: ReadyWaitState = { stderr: "" };
  // Keep one listener installed for the process lifetime: a late kill failure
  // emits `error` on the ChildProcess, and an unhandled error event would crash
  // the relay CLI instead of letting the child-exit path report the status.
  child.on("error", (error: Error) => {
    state.stderr = (state.stderr + `\n${error.message}`).slice(-STDERR_TAIL_CHARS);
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    state.stderr = (state.stderr + chunk).slice(-STDERR_TAIL_CHARS);
    process.stderr.write(chunk);
  });
  const exited = new Promise<RustRelayServerExit>((resolveExit) => {
    child.once("exit", (code, signal) => resolveExit({ code, signal }));
  });

  try {
    const ready = await waitForReadyLine(
      child,
      state,
      options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS,
    );
    child.stdout.pipe(process.stdout);
    const stopTimeoutMs = options.stopTimeoutMs ?? STOP_ESCALATION_TIMEOUT_MS;
    let stopping: Promise<RustRelayServerExit> | undefined;
    return {
      ready,
      exited,
      get exitCode() {
        return child.exitCode;
      },
      stop(signal: NodeJS.Signals = "SIGTERM") {
        stopping ??= stopChild(child, exited, signal, stopTimeoutMs);
        return stopping;
      },
    };
  } catch (error) {
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
    throw error;
  }
}
