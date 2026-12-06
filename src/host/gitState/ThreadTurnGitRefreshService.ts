import { isThreadTurnActive, type Thread } from "@/shared/contracts";
import { isHomeProjectId } from "@/shared/homeScope";
import type { SupervisorEvent } from "@/shared/ipc";

/** How long a thread must stay quiet after its turn ends before git state is re-read. */
export const THREAD_TURN_GIT_REFRESH_QUIET_MS = 5_000;
/** Most post-turn refreshes that run at the same time across all threads. */
export const MAX_CONCURRENT_TURN_REFRESHES = 2;
/** A target whose refresh started more recently than this is not started again until it elapses. */
export const TURN_REFRESH_TARGET_COOLDOWN_MS = 15_000;
/** Bound on remembered refresh start times; entries older than the cooldown are dropped past it. */
const MAX_TRACKED_TARGETS = 512;

export interface ThreadTurnGitRefreshTarget {
  projectId: string;
  worktreePath?: string;
}

export interface ThreadTurnGitRefreshOptions {
  readonly getThread: (
    threadId: string,
  ) =>
    | Pick<Thread, "projectId" | "worktreePath" | "remoteServerId" | "remoteId">
    | null
    | undefined;
  readonly refreshAfterTurn: (target: ThreadTurnGitRefreshTarget) => Promise<void>;
  readonly quietMs?: number;
  readonly onError?: (input: { threadId: string; error: unknown }) => void;
  /** Clock for the per-target cooldown; tests inject one. */
  readonly now?: () => number;
}

interface PendingTarget {
  readonly target: ThreadTurnGitRefreshTarget;
  /** The thread whose turn most recently requested this target, for error reports. */
  threadId: string;
  /** When the requesting thread's turn ended; a refresh that started later already covers it. */
  readonly endedAt: number | undefined;
}

/**
 * Re-reads a thread's git state on the host once its agent turn has ended and
 * the thread stayed quiet. Agents commit, push, and open pull requests through
 * shell commands the host cannot classify (terminal threads, scripts, tools it
 * does not recognize), so the end of the turn is the reliable moment to
 * converge. The timer is a trailing debounce: any further thread-state for the
 * same thread restarts it, so a follow-up turn that begins within the quiet
 * window cancels the refresh and the later turn end schedules its own.
 *
 * Only a real turn (`working`, `needs_approval`, `needs_reply`) arms the
 * refresh; a process start or restore (`launching`) never does, so app startup
 * stays quiet. Refreshes are coalesced per checkout (project + worktree), run
 * at most {@link MAX_CONCURRENT_TURN_REFRESHES} at a time, and a checkout is not
 * refreshed more than once per {@link TURN_REFRESH_TARGET_COOLDOWN_MS}, so many
 * threads finishing together never produce a burst of git or gh work.
 */
export class ThreadTurnGitRefreshService {
  private readonly turnThreads = new Set<string>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly quietMs: number;
  private readonly now: () => number;
  /** Targets waiting for a free slot, in arrival order. */
  private readonly queue = new Map<string, PendingTarget>();
  /** Targets with a refresh in flight; the value says a rerun was requested meanwhile. */
  private readonly running = new Map<string, PendingTarget | null>();
  private readonly cooldownTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Requests a running refresh covers; they rerun only if that refresh fails. */
  private readonly coveredWhileRunning = new Map<string, PendingTarget>();
  /** Targets whose latest finished refresh rejected, so it covers nothing. */
  private readonly failedTargets = new Set<string>();
  private readonly lastStartedAt = new Map<string, number>();
  /** When each thread's current turn ended, to tell whether a started refresh already covers it. */
  private readonly turnEndedAt = new Map<string, number>();
  private disposed = false;

  constructor(private readonly options: ThreadTurnGitRefreshOptions) {
    this.quietMs = options.quietMs ?? THREAD_TURN_GIT_REFRESH_QUIET_MS;
    this.now = options.now ?? Date.now;
  }

  observeSupervisorEvent(event: SupervisorEvent): void {
    if (this.disposed || event.type !== "thread-state") return;
    const { threadId } = event;
    if (event.status === "launching") {
      // A process start or restore is not a turn. It only keeps a refresh that is
      // already waiting alive, as a turn that restarts inside the quiet window did.
      if (this.clearTimer(threadId)) this.turnThreads.add(threadId);
      return;
    }
    if (isThreadTurnActive(event.status)) {
      this.clearTimer(threadId);
      this.turnThreads.add(threadId);
      this.turnEndedAt.delete(threadId);
      return;
    }
    const hadTurn = this.turnThreads.delete(threadId);
    if (!hadTurn && !this.timers.has(threadId)) return;
    // Later quiet-window restarts keep the first end: that is when the changes stopped.
    if (hadTurn || !this.turnEndedAt.has(threadId)) this.turnEndedAt.set(threadId, this.now());
    this.clearTimer(threadId);
    const timer = setTimeout(() => {
      this.timers.delete(threadId);
      this.request(threadId);
    }, this.quietMs);
    timer.unref?.();
    this.timers.set(threadId, timer);
  }

  dispose(): void {
    this.disposed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    for (const timer of this.cooldownTimers.values()) clearTimeout(timer);
    this.timers.clear();
    this.cooldownTimers.clear();
    this.turnThreads.clear();
    this.turnEndedAt.clear();
    this.queue.clear();
    this.running.clear();
    this.coveredWhileRunning.clear();
    this.failedTargets.clear();
    this.lastStartedAt.clear();
  }

  private clearTimer(threadId: string): boolean {
    const timer = this.timers.get(threadId);
    if (timer === undefined) return false;
    clearTimeout(timer);
    this.timers.delete(threadId);
    return true;
  }

  /** The quiet window elapsed: resolve the thread's checkout and schedule it. */
  private request(threadId: string): void {
    if (this.disposed) return;
    const endedAt = this.turnEndedAt.get(threadId);
    this.turnEndedAt.delete(threadId);
    try {
      const thread = this.options.getThread(threadId);
      // Home is projectless and remote-mirrored threads belong to another host.
      if (
        !thread ||
        isHomeProjectId(thread.projectId) ||
        thread.remoteServerId ||
        thread.remoteId
      ) {
        return;
      }
      const worktreePath = thread.worktreePath ? thread.worktreePath : undefined;
      this.schedule(`${thread.projectId}\0${worktreePath ?? ""}`, {
        target: { projectId: thread.projectId, ...(worktreePath ? { worktreePath } : {}) },
        threadId,
        endedAt,
      });
    } catch (error) {
      this.report(threadId, error);
    }
  }

  private schedule(key: string, pending: PendingTarget): void {
    if (this.disposed) return;
    const lastStart = this.lastStartedAt.get(key);
    // Ten threads ending together on one checkout need one refresh, not ten, as
    // long as the refresh that started after their turns did not fail.
    if (
      pending.endedAt !== undefined &&
      lastStart !== undefined &&
      pending.endedAt < lastStart &&
      !this.failedTargets.has(key)
    ) {
      // Still running: whether it covers this request depends on how it ends.
      if (this.running.has(key)) this.coveredWhileRunning.set(key, pending);
      return;
    }
    if (this.running.has(key)) {
      // Whatever the running refresh read may predate this turn: rerun once after it.
      this.running.set(key, pending);
      return;
    }
    if (this.queue.has(key) || this.cooldownTimers.has(key)) return;
    if (lastStart !== undefined) {
      const readyAt = lastStart + TURN_REFRESH_TARGET_COOLDOWN_MS;
      const wait = readyAt - this.now();
      if (wait > 0) {
        const timer = setTimeout(() => {
          this.cooldownTimers.delete(key);
          this.enqueue(key, pending);
        }, wait);
        timer.unref?.();
        this.cooldownTimers.set(key, timer);
        return;
      }
    }
    this.enqueue(key, pending);
  }

  private enqueue(key: string, pending: PendingTarget): void {
    if (this.disposed || this.queue.has(key) || this.running.has(key)) return;
    this.queue.set(key, pending);
    this.pump();
  }

  private pump(): void {
    while (!this.disposed && this.running.size < MAX_CONCURRENT_TURN_REFRESHES) {
      const next = this.queue.entries().next();
      if (next.done) return;
      const [key, pending] = next.value;
      this.queue.delete(key);
      this.start(key, pending);
    }
  }

  private start(key: string, pending: PendingTarget): void {
    this.running.set(key, null);
    this.failedTargets.delete(key);
    this.lastStartedAt.set(key, this.now());
    this.pruneStartTimes();
    let promise: Promise<void>;
    try {
      promise = Promise.resolve(this.options.refreshAfterTurn(pending.target));
    } catch (error) {
      promise = Promise.reject(error);
    }
    void promise
      .then(
        () => false,
        (error: unknown) => {
          this.report(pending.threadId, error);
          return true;
        },
      )
      .then((failed) => {
        if (this.disposed) return;
        const rerun = this.running.get(key);
        const covered = this.coveredWhileRunning.get(key);
        this.running.delete(key);
        this.coveredWhileRunning.delete(key);
        if (failed) this.failedTargets.add(key);
        if (rerun) this.schedule(key, rerun);
        // A failed refresh covers nothing: one rerun, subject to the cooldown.
        else if (failed && covered) this.schedule(key, { ...covered, endedAt: undefined });
        this.pump();
      });
  }

  private pruneStartTimes(): void {
    if (this.lastStartedAt.size <= MAX_TRACKED_TARGETS) return;
    const cutoff = this.now() - TURN_REFRESH_TARGET_COOLDOWN_MS;
    for (const [key, startedAt] of this.lastStartedAt) {
      if (startedAt < cutoff && !this.running.has(key)) {
        this.lastStartedAt.delete(key);
        this.failedTargets.delete(key);
      }
    }
  }

  private report(threadId: string, error: unknown): void {
    try {
      this.options.onError?.({ threadId, error });
    } catch {
      // Diagnostics must never break the observer or its timer.
    }
  }
}
