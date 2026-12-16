import { scheduledTaskSchema, type ScheduledTaskRunStatus } from "@/shared/contracts";
/**
 * The runtime-bookkeeping fields a schedule's own lifecycle may change in
 * place: everything EXCEPT the execution-defining columns (`agent_kind`,
 * `config`, `project_id`, `prompt`, `name`, `recurrence`) and `created_at`.
 * Startup normalization, interruption, and settlement write through
 * the native patch operation so stored config bytes — including
 * unsupported raw metadata the guarded full save would refuse to overwrite —
 * remain exact, and a row deleted while a run is in flight is never
 * resurrected.
 */
export interface ScheduleRuntimePatch {
  iterationCount?: number;
  enabled?: boolean;
  nextRunAt?: string | null;
  lastRunAt?: string | null;
  lastCompletedAt?: string | null;
  lastStatus?: ScheduledTaskRunStatus;
  lastResult?: string | null;
  lastError?: string | null;
  updatedAt: string;
}

export const scheduleRuntimePatchSchema = scheduledTaskSchema
  .pick({
    iterationCount: true,
    enabled: true,
    nextRunAt: true,
    lastRunAt: true,
    lastCompletedAt: true,
    lastStatus: true,
    lastResult: true,
    lastError: true,
    updatedAt: true,
  })
  .partial()
  .required({ updatedAt: true })
  .strict();
