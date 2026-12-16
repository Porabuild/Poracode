import type { ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";

export type GitHelperStdioChild = ChildProcessByStdio<Writable, Readable, null>;

const DEFAULT_IDLE_RETIRE_MS = 60_000;
const IDLE_RETIRE_KILL_GRACE_MS = 2_000;
const MAX_IDLE_RETIRE_MS = 2_147_483_647;

export function resolveGitHelperIdleRetireMs(): number | null {
  const raw = process.env.PORACODE_GIT_HELPER_IDLE_EXIT_MS?.trim();
  if (!raw) return DEFAULT_IDLE_RETIRE_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_IDLE_RETIRE_MS;
  if (parsed === 0) return null;
  const millis = Math.floor(parsed);
  if (millis === 0) return DEFAULT_IDLE_RETIRE_MS;
  return Math.min(millis, MAX_IDLE_RETIRE_MS);
}

export function retireIdleGitHelperProcess(child: GitHelperStdioChild): void {
  if (child.exitCode !== null || child.signalCode !== null || child.killed) return;
  let forceKillTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
    forceKillTimer = null;
    try {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill();
      }
    } catch {
      // Already exited.
    }
  }, IDLE_RETIRE_KILL_GRACE_MS);
  forceKillTimer.unref?.();
  child.once("close", () => {
    if (forceKillTimer) {
      clearTimeout(forceKillTimer);
      forceKillTimer = null;
    }
  });
  try {
    child.stdin.end();
  } catch {
    // Fallback timer kills the helper if stdin is already broken.
  }
}

export function terminateGitHelperChild(child: GitHelperStdioChild): Promise<void> {
  return new Promise<void>((resolvePromise) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolvePromise();
      return;
    }
    const timer = setTimeout(resolvePromise, IDLE_RETIRE_KILL_GRACE_MS);
    timer.unref?.();
    child.once("close", () => {
      clearTimeout(timer);
      resolvePromise();
    });
    try {
      child.stdin.end();
    } catch {
      // Best effort; kill below still tears the helper down.
    }
    try {
      child.kill();
    } catch {
      // Already exited.
    }
  });
}

export class GitHelperIdleRetireController<TChild extends GitHelperStdioChild> {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly retiring = new Set<TChild>();

  clear(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  schedule(canRetire: () => boolean, takeChild: () => TChild | null): void {
    this.clear();
    if (!canRetire()) return;
    const delayMs = resolveGitHelperIdleRetireMs();
    if (delayMs === null) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!canRetire()) return;
      const child = takeChild();
      if (!child) return;
      this.retireNow(child);
    }, delayMs);
    this.timer.unref?.();
  }

  retireNow(child: TChild): void {
    if (child.exitCode === null && child.signalCode === null && !child.killed) {
      this.retiring.add(child);
      child.once("close", () => {
        this.retiring.delete(child);
      });
    }
    retireIdleGitHelperProcess(child);
  }

  killRetiringSync(): void {
    for (const child of this.retiring) {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill();
        } catch {
          // Already exited.
        }
      }
    }
    this.retiring.clear();
  }

  async disposeRetiring(): Promise<void> {
    const pending = [...this.retiring];
    this.retiring.clear();
    await Promise.all(pending.map((child) => terminateGitHelperChild(child)));
  }
}
