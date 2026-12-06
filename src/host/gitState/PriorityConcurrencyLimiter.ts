export type LimiterLane = "priority" | "background";

/**
 * Bounds how many tasks run at once across the whole host. Two FIFO lanes:
 * a freed slot goes to the oldest waiting `priority` task (work a user is
 * waiting on) before any `background` task, and background tasks run whenever
 * no priority task waits. A failing task frees its slot like any other. After
 * {@link close} waiting tasks are released without running and `run` resolves
 * to `undefined`, so a shut-down host starts no further work.
 */
export class PriorityConcurrencyLimiter {
  private active = 0;
  private closed = false;
  private readonly priorityWaiters: Array<() => void> = [];
  private readonly backgroundWaiters: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  async run<T>(lane: LimiterLane, task: () => Promise<T>): Promise<T | undefined> {
    if (this.closed) return undefined;
    if (this.active < this.limit) {
      this.active += 1;
    } else {
      // The releasing task hands its slot over, so `active` stays as it is.
      await new Promise<void>((resolve) =>
        (lane === "priority" ? this.priorityWaiters : this.backgroundWaiters).push(resolve),
      );
      if (this.closed) return undefined;
    }
    try {
      return await task();
    } finally {
      this.release();
    }
  }

  close(): void {
    this.closed = true;
    this.active = 0;
    for (const wake of this.priorityWaiters.splice(0)) wake();
    for (const wake of this.backgroundWaiters.splice(0)) wake();
  }

  private release(): void {
    if (this.closed) return;
    const next = this.priorityWaiters.shift() ?? this.backgroundWaiters.shift();
    if (next) next();
    else this.active -= 1;
  }
}
