import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { toErrorMessage } from "@/shared/errorMessage";
import { terminateChildProcessTree } from "@/shared/processTree";

/**
 * Stdio custody for structured runtime processes (performance plan S7).
 *
 * Structured providers spawn long-lived runtimes with stdin/stdout/stderr
 * pipes. This launcher owns those processes the way the PTY bridge owns
 * terminal sessions: one detached POSIX process group per process, a graceful
 * SIGTERM followed by SIGKILL after `gracefulShutdownMs`, and a final
 * group-wide SIGKILL sweep so a child that spawned descendants can never leave
 * an orphan behind.
 *
 * The module is provider-agnostic. When the runtime executor advertises
 * `pipe-custody-v1`, its integration installs an adapter through
 * {@link installExecdPipeCustody}; every later launch is delegated to that
 * adapter instead of the native spawn below. The adapter owns the executor's
 * private wire protocol, so shared structured runtimes never learn it.
 */

/** Default grace before escalating a retired process from SIGTERM to SIGKILL. */
const DEFAULT_GRACEFUL_SHUTDOWN_MS = 3_000;
/** Bound on confirming the exit after the group-wide SIGKILL. */
const FORCE_EXIT_WAIT_MS = 2_000;

export interface ExecdPipeLaunchSpec {
  command: string;
  args: readonly string[];
  cwd: string;
  /** Full child environment; callers merge their base env before launching. */
  env: Record<string, string>;
  /** Human-readable owner label used in custody errors. */
  label: string;
  /** Grace after SIGTERM before SIGKILL. Defaults to 3 s. */
  gracefulShutdownMs?: number;
}

export interface ManagedPipeExit {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
}

export interface ManagedPipeProcess {
  /** The direct child's pid, or 0 when the launch failed before assignment. */
  readonly pid: number;
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  /** Settles on the direct child's `exit`; stdio may still drain afterwards. */
  readonly exitPromise: Promise<ManagedPipeExit>;
  /** Signal the owned process group without starting retirement. */
  kill(signal?: NodeJS.Signals | number): void;
  /**
   * Idempotent graceful-then-force retirement. Always sweeps the owned process
   * group, including descendants that outlived a graceful leader exit.
   */
  retire(): Promise<void>;
}

/**
 * Capability an executor advertises when it can own structured-process stdio
 * pipes. The name is protocol-neutral so shared launch code does not branch on
 * a provider or executor implementation.
 */
export const EXECD_PIPE_CUSTODY_CAPABILITY = "pipe-custody-v1";

/** True when the executor's ready handshake advertises pipe custody. */
export function execdAdvertisesPipeCustody(capabilities: readonly string[]): boolean {
  return capabilities.includes(EXECD_PIPE_CUSTODY_CAPABILITY);
}

/**
 * Launches and retires one structured process behind the executor's pipe
 * custody. Installed by the layer that resolves the executor binary and
 * completes its ready handshake.
 */
export interface ExecdPipeCustodyAdapter {
  spawn(spec: ExecdPipeLaunchSpec): ManagedPipeProcess;
}

let execdPipeCustodyAdapter: ExecdPipeCustodyAdapter | undefined;

/**
 * Install the executor-backed launcher once its handshake advertised
 * {@link EXECD_PIPE_CUSTODY_CAPABILITY}. Returns false without changing the
 * active launcher when the capability is absent, so an older or limited
 * executor can never silently take over structured launches.
 */
export function installExecdPipeCustody(
  adapter: ExecdPipeCustodyAdapter,
  advertisedCapabilities: readonly string[],
): boolean {
  if (!execdAdvertisesPipeCustody(advertisedCapabilities)) return false;
  execdPipeCustodyAdapter = adapter;
  return true;
}

/** Remove the executor-backed launcher (shutdown, replacement, or tests). */
export function clearExecdPipeCustody(): void {
  execdPipeCustodyAdapter = undefined;
}

/** True while launches are delegated to an installed executor adapter. */
export function execdPipeCustodyInstalled(): boolean {
  return execdPipeCustodyAdapter !== undefined;
}

/**
 * Spawn one managed stdio process. Delegates to the advertised executor
 * adapter when one is installed; otherwise spawns natively with detached
 * POSIX process-group custody.
 */
export function spawnManagedPipeProcess(spec: ExecdPipeLaunchSpec): ManagedPipeProcess {
  const gracefulShutdownMs = resolveGracefulShutdownMs(spec);
  const normalized: ExecdPipeLaunchSpec = { ...spec, gracefulShutdownMs };
  if (execdPipeCustodyAdapter) return execdPipeCustodyAdapter.spawn(normalized);
  return spawnNativeManagedPipe(normalized, gracefulShutdownMs);
}

function resolveGracefulShutdownMs(spec: ExecdPipeLaunchSpec): number {
  if (spec.command.trim().length === 0) {
    throw new Error(`${spec.label || "Managed pipe process"} requires a command.`);
  }
  const value = spec.gracefulShutdownMs;
  if (value === undefined) return DEFAULT_GRACEFUL_SHUTDOWN_MS;
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${spec.label} has an invalid gracefulShutdownMs: ${value}`);
  }
  return value;
}

function spawnNativeManagedPipe(
  spec: ExecdPipeLaunchSpec,
  gracefulShutdownMs: number,
): ManagedPipeProcess {
  const ownedProcessGroup = process.platform !== "win32";
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(spec.command, [...spec.args], {
      cwd: spec.cwd,
      env: spec.env,
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      detached: ownedProcessGroup,
      windowsHide: true,
    });
  } catch (error) {
    throw new Error(`${spec.label} could not be spawned: ${toErrorMessage(error)}`, {
      cause: error,
    });
  }

  const pid = child.pid ?? 0;
  // A died child makes later writes fail with EPIPE; callers own the stream
  // and the exit event already reports the real failure.
  child.stdin.on("error", () => {});

  let exited = false;
  let retiring = false;
  let retirePromise: Promise<void> | undefined;
  let settleExit!: (exit: ManagedPipeExit) => void;
  const exitPromise = new Promise<ManagedPipeExit>((resolve) => {
    settleExit = resolve;
  });
  const finish = (exit: ManagedPipeExit): void => {
    if (exited) return;
    exited = true;
    settleExit(exit);
  };
  child.once("exit", (exitCode, signal) => finish({ exitCode, signal }));
  child.once("error", () => {
    // A spawn failure has no pid. Runtime kill errors keep the real exit event.
    if (typeof child.pid !== "number") finish({ exitCode: null, signal: null });
  });

  const kill = (signal?: NodeJS.Signals | number): void => {
    if (exited || retiring) return;
    signalOwnedGroup(child, ownedProcessGroup, signal ?? "SIGTERM");
  };

  const retire = (): Promise<void> => {
    if (retirePromise) return retirePromise;
    retiring = true;
    retirePromise = (async () => {
      let graceful = true;
      if (!exited && ownedProcessGroup) {
        signalOwnedGroup(child, ownedProcessGroup, "SIGTERM");
        graceful = await waitForExit(exitPromise, gracefulShutdownMs);
      }
      // Sweep the group even when the leader exited gracefully: descendants
      // that survived SIGTERM (or outlived their parent) must not orphan.
      // Windows has no graceful child signal, so its live leader goes straight
      // to the tree-killing taskkill while descendants can still be found.
      terminateChildProcessTree(child, { ownedProcessGroup });
      if (!exited) {
        const confirmed = await waitForExit(exitPromise, FORCE_EXIT_WAIT_MS);
        if (!confirmed) {
          throw new Error(
            `${spec.label} could not be confirmed exited after SIGKILL` +
              (graceful ? "" : ` (it ignored SIGTERM for ${gracefulShutdownMs}ms)`) +
              `; process ${pid} may still be running`,
          );
        }
      }
      if (!child.stdin.destroyed) child.stdin.end();
    })();
    return retirePromise;
  };

  return {
    pid,
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    exitPromise,
    kill,
    retire,
  };
}

function signalOwnedGroup(
  child: ChildProcessWithoutNullStreams,
  ownedProcessGroup: boolean,
  signal: NodeJS.Signals | number,
): void {
  const pid = child.pid;
  if (typeof pid !== "number") return;
  if (ownedProcessGroup) {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // The group may already be gone; fall back to the direct child.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Best effort; retirement confirms the exit and reports an unconfirmed one.
  }
}

function waitForExit(exitPromise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (exited: boolean): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(exited);
    };
    timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    void exitPromise.then(() => finish(true));
  });
}
