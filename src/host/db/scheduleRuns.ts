import {
  automationsSnapshotSchema,
  scheduleRunInboxQuerySchema,
  scheduleRunResultSchema,
  scheduledTaskRunSchema,
  scheduledTaskSchema,
  type ScheduledTask,
  updateScheduleRunStatePayloadSchema,
  type ScheduleRunResult,
  type ScheduleRunInboxQuery,
  type ScheduledTaskRun,
  type UpdateScheduleRunStatePayload,
} from "@/shared/contracts";
import { canonicalScheduleTimeZone } from "@/shared/scheduleTimeZones";
import { bindNativeStorage } from "./nativeStorage";

export interface ScheduleRunPatch {
  completedAt?: string | null;
  status?: ScheduledTaskRun["status"];
  summary?: string | null;
  error?: string | null;
  attempt?: number;
  iteration?: number;
  result?: ScheduleRunResult | null;
}

const tasks = scheduledTaskSchema.array();
export function normalizeTimeZones(schedules: ScheduledTask[]) {
  for (const { recurrence } of schedules) {
    if ((recurrence.kind === "weekly" || recurrence.kind === "cron") && recurrence.timeZone)
      recurrence.timeZone = canonicalScheduleTimeZone(recurrence.timeZone);
  }
}

const runs = scheduledTaskRunSchema.array();
const optionalRun = scheduledTaskRunSchema.nullable();

/** A service and its late supervisor callbacks never cross profile owners. */
export function nativeSchedules() {
  const { assertOwner, request, write } = bindNativeStorage();
  function checkedRun(id: string, result: unknown) {
    const run = optionalRun.parse(result);
    if (run && run.id !== id) throw new Error("Schedule run receipt belongs to another run.");
    return run;
  }
  return {
    assertOwner,
    write,
    async list() {
      const schedules = tasks.parse(await request("read_schedules", {}));
      normalizeTimeZones(schedules);
      return schedules;
    },
    async history(scheduleId: string, limit?: number) {
      const history = runs.parse(
        await request("read_schedule_runs", {
          scheduleId,
          ...(limit !== undefined ? { limit } : {}),
        }),
      );
      if (history.some((row) => row.scheduleId !== scheduleId))
        throw new Error("Schedule history receipt belongs to another task.");
      return history;
    },
    async getRun(id: string) {
      return checkedRun(id, await request("read_schedule_run", { id }));
    },
    async inbox(query: ScheduleRunInboxQuery) {
      return runs.parse(
        await request("read_schedule_inbox", scheduleRunInboxQuerySchema.parse(query)),
      );
    },
    async snapshot(query: ScheduleRunInboxQuery) {
      const snapshot = automationsSnapshotSchema.parse(
        await request("read_automations_snapshot", scheduleRunInboxQuerySchema.parse(query)),
      );
      normalizeTimeZones(snapshot.schedules);
      return snapshot;
    },
    async updateRunState(payload: UpdateScheduleRunStatePayload) {
      const input = updateScheduleRunStatePayloadSchema.parse(payload);
      return checkedRun(input.id, await request("update_schedule_run_state", input));
    },
    async insertRun(run: ScheduledTaskRun) {
      await write("insert_schedule_run", { run: scheduledTaskRunSchema.parse(run) });
    },
    async updateRun(id: string, patch: ScheduleRunPatch) {
      if (patch.result) scheduleRunResultSchema.parse(patch.result);
      await write("update_schedule_run", { id, patch });
    },
    transitionRetry(id: string, phase: "retry-pending" | "retry-attempt" | "retry-cancelled") {
      return write("transition_schedule_retry", { id, phase });
    },
    interrupt(scheduleId: string, completedAt: string) {
      return write("interrupt_schedule_runs", { scheduleId, completedAt });
    },
  };
}
