import { setTimeout as sleep } from "node:timers/promises";
import { EXECD_PTY_RETIREMENT_TIMEOUT_MS } from "../../pty/execdWindowsPty";
import type { IPty } from "../../pty/managedPty";
import { managedPtyCustody } from "../../pty/managedPty";
import type { SessionRuntime, ShellSessionRuntime } from "../sessionTypes";

/**
 * Bounded wait for a managed executor PTY (`ExecdWindowsPty` / `WslexecPty`)
 * to confirm retirement. Strictly exceeds `EXECD_PTY_RETIREMENT_TIMEOUT_MS`
 * (8s) so orderly `execd` drains (5s + 2s = 7s) complete before `waitForExit`
 * reports unconfirmed retirement or triggers `Executor executions remain unretired.`.
 */
export const MANAGED_PTY_CLOSE_TIMEOUT_MS = EXECD_PTY_RETIREMENT_TIMEOUT_MS + 500;

/**
 * Tracks PTY process exit for agent and shell sessions and performs
 * platform-correct best-effort kills. Owns the per-session exit
 * promise/resolver bookkeeping so the manager can await a clean teardown
 * without spinning if the process already exited.
 */
export class PtyLifecycle {
  private static readonly CLOSE_TIMEOUT_MS = 2_000;
  private static readonly MANAGED_CLOSE_TIMEOUT_MS = MANAGED_PTY_CLOSE_TIMEOUT_MS;
  private readonly exitPromises = new WeakMap<object, Promise<void>>();
  private readonly exitResolvers = new WeakMap<object, () => void>();
  private readonly trackedSessions = new Set<SessionRuntime | ShellSessionRuntime>();

  track(session: SessionRuntime | ShellSessionRuntime): void {
    if (session.ptyExited || this.exitPromises.has(session)) {
      return;
    }
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    this.exitPromises.set(session, promise);
    this.exitResolvers.set(session, resolve);
    this.trackedSessions.add(session);
  }

  resolveExit(session: SessionRuntime | ShellSessionRuntime): void {
    this.finishExitTracking(session);
  }

  private finishExitTracking(session: SessionRuntime | ShellSessionRuntime): void {
    session.ptyExited = true;
    this.exitResolvers.get(session)?.();
    this.exitResolvers.delete(session);
    this.exitPromises.delete(session);
    this.trackedSessions.delete(session);
  }

  /**
   * Resize only while the tracked PTY is live. The executor can report
   * process exit just before its JS exit callback runs, so the native
   * resize itself remains a race. Suppress only the two exact lifecycle
   * errors at this typed boundary; every other resize failure propagates.
   */
  resize(session: SessionRuntime | ShellSessionRuntime, cols: number, rows: number): void {
    if (session.ptyExited || session.ignoreExit) return;
    const pty = session.pty;
    if (!pty) return;
    try {
      pty.resize(cols, rows);
    } catch (error) {
      if (isPtyResizeAfterExitError(error)) {
        if (managedPtyCustody(pty)) return;
        this.finishExitTracking(session);
        return;
      }
      throw error;
    }
  }

  async waitForExit(session: SessionRuntime | ShellSessionRuntime): Promise<boolean> {
    const managed = session.pty ? managedPtyCustody(session.pty) : undefined;
    if (managed) {
      if (managed.exitConfirmed) return true;
      const deadline = new AbortController();
      try {
        return await Promise.race([
          managed.closed.then(() => managed.exitConfirmed),
          sleep(PtyLifecycle.MANAGED_CLOSE_TIMEOUT_MS, undefined, { signal: deadline.signal }).then(
            () => false,
          ),
        ]);
      } finally {
        deadline.abort();
      }
    }
    if (session.ptyExited) {
      return true;
    }
    const exitPromise = this.exitPromises.get(session);
    if (!exitPromise) {
      return true;
    }
    return await Promise.race([
      exitPromise.then(() => true),
      sleep(PtyLifecycle.CLOSE_TIMEOUT_MS).then(() => false),
    ]);
  }

  /** Join every PTY that was admitted before the owner begins closing. */
  async waitForAllExits(): Promise<boolean> {
    const results = await Promise.all(
      [...this.trackedSessions].map((session) => this.waitForExit(session)),
    );
    return results.every(Boolean);
  }

  kill(session: SessionRuntime): void {
    if (!session.pty) {
      return;
    }
    this.killTrackedPty(session.pty, session.ptyExited === true);
  }

  killShell(session: ShellSessionRuntime): void {
    this.killTrackedPty(session.pty, session.ptyExited === true);
  }

  private killTrackedPty(pty: IPty, ptyExited: boolean): void {
    const managed = managedPtyCustody(pty);
    if (managed) {
      void managed
        .close()
        .catch(() => console.warn("[supervisor] Managed terminal retirement remains unconfirmed."));
      return;
    }
    if (ptyExited) {
      return;
    }
    // Injected PTYs own their shutdown too. A PID can still be zero at
    // admission, or already recycled by the time a close request arrives.
    try {
      pty.kill();
    } catch {
      // Leave tracking armed. Only an exit callback can establish exit.
    }
  }
}

function isPtyResizeAfterExitError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.message === "Cannot resize a pty that has already exited" ||
    error.message === "ioctl(2) failed, ENOTTY"
  );
}
