import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { msg } from "@/shared/messages";
import type { ClaudeBackgroundTaskControls } from "./backgroundTaskControls";

/** Bound on waiting for native stop ACK plus terminal task notification. */
const TASK_STOP_CONFIRM_MS = 1000;
/**
 * A Stop can race the CLI's task-start frame. Keep the stream receptive only
 * for this short window when no task is known yet, so every normal disposal is
 * not delayed by the full confirmation bound.
 */
const LATE_TASK_WINDOW_MS = 250;

/**
 * Stop-specific lifecycle for Claude's native background tasks.
 *
 * One drain captures the tasks known at Stop, issues `stop_task` for each, and
 * waits under one deadline for both the native ACK and a terminal
 * `task_notification`/authoritative roster removal. A task that appears after
 * Stop (new `task_id`, or the same id with a newer run) is stopped too. Ambient
 * housekeeping is ignored, matching the mapper's task filtering.
 *
 * The caller keeps the SDK stream alive while `active` and always performs
 * process cleanup afterwards. When the deadline leaves work unconfirmed,
 * `warningForStop()` resolves with the existing user-facing error instead of
 * claiming the task stopped.
 */
export class ClaudeBackgroundStopDrain {
  private runs: Map<string, string | undefined> | undefined;
  private drain: Promise<void> | undefined;
  private resolveDrain: (() => void) | undefined;
  private deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  private lateWindowTimer: ReturnType<typeof setTimeout> | undefined;
  /** True while the initially empty roster waits for a real task discovery. */
  private awaitingLateTask = false;
  /** Foreground interrupt/queue-cancellation control owned by this drain. */
  private foregroundPending = false;
  private foregroundFailed = false;
  /** Keeps stale callbacks from an older drain out of the current one. */
  private generation = 0;
  /** Outstanding native stop controls that must settle before closing. */
  private readonly rpcs = new Set<Promise<void>>();
  /** Task ids whose native stop request failed or could not be issued. */
  private readonly failedTaskIds = new Set<string>();
  private warning: Promise<string | undefined> | undefined;
  private resolveWarning: ((message: string | undefined) => void) | undefined;
  private draining = false;

  constructor(
    private readonly controls: Pick<ClaudeBackgroundTaskControls, "knownTaskRuns" | "stopTasks">,
  ) {}

  /** True while the SDK stream must stay open for stop/terminal frames. */
  get active(): boolean {
    return this.draining;
  }

  /** Resolves after the forced stop with an error when work stayed unconfirmed. */
  warningForStop(): Promise<string | undefined> {
    return this.warning ?? Promise.resolve(undefined);
  }

  /**
   * Begin waiting for the tasks known now. With no known task, `receptive`
   * opens a short late-start window for an explicit forced Stop; ordinary
   * disposal passes false and settles immediately.
   */
  begin(
    receptive: boolean,
    foregroundInterrupt?: (() => Promise<unknown>) | undefined,
  ): Promise<void> {
    if (this.drain) return this.drain;
    const runs = this.controls.knownTaskRuns();
    if (runs.size === 0 && !receptive && !foregroundInterrupt) return Promise.resolve();
    const generation = ++this.generation;
    this.runs = runs;
    this.draining = true;
    this.foregroundPending = foregroundInterrupt !== undefined;
    this.foregroundFailed = false;
    const drain = Promise.withResolvers<void>();
    this.drain = drain.promise;
    this.resolveDrain = drain.resolve;
    const warning = Promise.withResolvers<string | undefined>();
    this.warning = warning.promise;
    this.resolveWarning = warning.resolve;
    // Install the absolute deadline and (for an empty roster) the short late
    // window before invoking the provider control so its promise cannot settle
    // into an unobserved drain.
    this.deadlineTimer = setTimeout(() => {
      if (this.generation === generation) this.finish();
    }, TASK_STOP_CONFIRM_MS);
    if (runs.size > 0) {
      this.issueTaskStops([...runs.keys()]);
    } else {
      this.awaitingLateTask = true;
      this.lateWindowTimer = setTimeout(
        () => {
          if (this.generation !== generation) return;
          this.awaitingLateTask = false;
          this.maybeFinish();
        },
        Math.min(LATE_TASK_WINDOW_MS, TASK_STOP_CONFIRM_MS),
      );
    }
    if (foregroundInterrupt) {
      let control: Promise<unknown>;
      try {
        control = foregroundInterrupt();
      } catch {
        this.foregroundPending = false;
        this.foregroundFailed = true;
        this.maybeFinish();
        return drain.promise;
      }
      void Promise.resolve(control).then(
        () => {
          if (this.generation !== generation) return;
          this.foregroundPending = false;
          this.maybeFinish();
        },
        () => {
          if (this.generation !== generation) return;
          this.foregroundPending = false;
          this.foregroundFailed = true;
          this.maybeFinish();
        },
      );
    }
    return drain.promise;
  }

  /** Observe raw SDK frames while the drain is active; drops all other work. */
  observe(message: SDKMessage): void {
    const runs = this.runs;
    if (!runs) return;
    if (message.type === "system" && message.subtype === "task_notification") {
      const frame = message as {
        task_id?: unknown;
        status?: unknown;
        run_id?: unknown;
        ambient?: unknown;
      };
      const taskId = frame.task_id;
      const status = frame.status;
      if (
        frame.ambient !== true &&
        typeof taskId === "string" &&
        (status === "completed" || status === "failed" || status === "stopped")
      ) {
        // A late frame from an older run cannot confirm the current run.
        const knownRun = runs.get(taskId);
        if (!(typeof frame.run_id === "string" && knownRun && frame.run_id < knownRun)) {
          runs.delete(taskId);
        }
      }
    } else if (message.type === "system" && message.subtype === "task_started") {
      const frame = message as { task_id?: unknown; run_id?: unknown; ambient?: unknown };
      const taskId = frame.task_id;
      // Ambient housekeeping is not user work, consistent with the mapper.
      if (frame.ambient !== true && typeof taskId === "string") {
        const frameRun = typeof frame.run_id === "string" ? frame.run_id : undefined;
        const knownRun = runs.get(taskId);
        if (!runs.has(taskId)) {
          // A task that appears after Stop is still work to stop, even when
          // the provider omits its optional run id.
          this.addAndStop(taskId, frameRun);
        } else if (frameRun !== undefined && knownRun === undefined) {
          runs.set(taskId, frameRun);
        } else if (frameRun !== undefined && knownRun !== undefined && frameRun > knownRun) {
          // Same task_id, new run: the current run needs its own stop.
          runs.set(taskId, frameRun);
          this.issueTaskStops([taskId]);
        }
      }
    } else if (
      message.type === "system" &&
      message.subtype === "background_tasks_changed" &&
      Array.isArray(message.tasks)
    ) {
      const live = new Map<string, string | undefined>();
      for (const entry of message.tasks) {
        const task = entry as
          | { task_id?: unknown; run_id?: unknown; ambient?: unknown }
          | undefined;
        if (!task || task.ambient === true || typeof task.task_id !== "string") continue;
        live.set(task.task_id, typeof task.run_id === "string" ? task.run_id : undefined);
      }
      // The level is REPLACE: dropped ids are terminal, newly listed ids are
      // work that appeared after the Stop request and must be stopped too.
      for (const [id, runId] of live) {
        if (!runs.has(id)) {
          this.addAndStop(id, runId);
          continue;
        }
        const knownRun = runs.get(id);
        if (runId !== undefined && knownRun === undefined) {
          runs.set(id, runId);
        } else if (runId !== undefined && knownRun !== undefined && runId > knownRun) {
          runs.set(id, runId);
          this.issueTaskStops([id]);
        }
      }
      for (const id of [...runs.keys()]) if (!live.has(id)) runs.delete(id);
    }
    this.maybeFinish();
  }

  /** Abandon an in-flight stop drain because the backing query is replaced. */
  cancel(): void {
    if (!this.drain) return;
    this.generation++;
    this.clearTimers();
    this.runs = undefined;
    this.rpcs.clear();
    this.failedTaskIds.clear();
    this.awaitingLateTask = false;
    this.foregroundPending = false;
    this.foregroundFailed = false;
    this.drain = undefined;
    const resolveDrain = this.resolveDrain;
    this.resolveDrain = undefined;
    const resolveWarning = this.resolveWarning;
    this.resolveWarning = undefined;
    this.draining = false;
    resolveDrain?.();
    resolveWarning?.(undefined);
  }

  private addAndStop(taskId: string, runId: string | undefined): void {
    const runs = this.runs;
    if (!runs) return;
    runs.set(taskId, runId);
    // Real task discovery ends the late-start window; the absolute stop
    // deadline remains fixed, so repeated starts cannot extend it.
    this.awaitingLateTask = false;
    this.issueTaskStops([taskId]);
  }

  private issueTaskStops(taskIds: readonly string[]): void {
    const ids = [...new Set(taskIds)];
    if (ids.length === 0) return;
    const generation = this.generation;
    // Never let a rejected native control become an unhandled rejection: the
    // failure is folded into the stop warning instead.
    const rpc = this.controls.stopTasks(ids).then(
      (result) => {
        if (this.generation !== generation) return;
        for (const id of result.failedTaskIds) this.failedTaskIds.add(id);
      },
      () => {
        if (this.generation !== generation) return;
        for (const id of ids) this.failedTaskIds.add(id);
      },
    );
    this.rpcs.add(rpc);
    void rpc.then(() => {
      if (this.generation !== generation) return;
      this.rpcs.delete(rpc);
      this.maybeFinish();
    });
  }

  private maybeFinish(): void {
    // Keep the late-start window until real discovery, and keep the drain
    // active while the foreground interrupt/queue cancellation is unsettled.
    if (this.awaitingLateTask || this.foregroundPending) return;
    if (this.drain && this.rpcs.size === 0 && (this.runs?.size ?? 0) === 0) this.finish();
  }

  private clearTimers(): void {
    if (this.deadlineTimer !== undefined) {
      clearTimeout(this.deadlineTimer);
      this.deadlineTimer = undefined;
    }
    if (this.lateWindowTimer !== undefined) {
      clearTimeout(this.lateWindowTimer);
      this.lateWindowTimer = undefined;
    }
  }

  private finish(): void {
    if (!this.drain) return;
    this.generation++;
    this.clearTimers();
    // A terminal notification alone is not a successful cancellation when the
    // native stop rejected, the foreground control failed, or either control
    // never settled before the deadline; surface that as unconfirmed.
    const unconfirmed =
      (this.runs?.size ?? 0) > 0 ||
      this.failedTaskIds.size > 0 ||
      this.rpcs.size > 0 ||
      this.foregroundFailed ||
      this.foregroundPending;
    this.runs = undefined;
    this.rpcs.clear();
    this.failedTaskIds.clear();
    this.awaitingLateTask = false;
    this.foregroundPending = false;
    this.foregroundFailed = false;
    this.drain = undefined;
    const resolveDrain = this.resolveDrain;
    this.resolveDrain = undefined;
    resolveDrain?.();
    const resolveWarning = this.resolveWarning;
    this.resolveWarning = undefined;
    this.draining = false;
    resolveWarning?.(unconfirmed ? msg("thread.backgroundTaskStopUnconfirmed") : undefined);
  }
}
