import { nativeTimer } from "./nativeTimer";
import { nativeSchedules } from "@/host/db/scheduleRuns";
import type { ScheduleRunContext, ScheduleTaskRunner } from "./types";
import type { ScheduledTask } from "@/shared/contracts";
import { ScheduleService } from "./ScheduleService";
import { createRoutedScheduleStore } from "./writeRouting";

export interface DeviceScheduleServiceOptions {
  /** Executes one due/manual run and resolves with its quick-glance summary. */
  runTask: ScheduleTaskRunner;
  cancelRun?: (runId: string) => boolean;
  recordSkipped?: (task: ScheduledTask, context: ScheduleRunContext) => void;
  /** Report one failed background task without stopping healthy siblings. */
  onError?: (scheduleId: string, error: unknown) => void;
}

export function createDeviceScheduleService(
  options: DeviceScheduleServiceOptions,
): ScheduleService {
  const ledger = nativeSchedules();
  const timer = nativeTimer();
  return new ScheduleService({
    store: createRoutedScheduleStore(timer, {
      commit: timer.commit,
      storedConfig: timer.storedConfig,
      reportError: (id, error) => options.onError?.(id, error),
    }),
    prepare: timer.prepare,
    admitExecution: timer.admit,
    runTask: options.runTask,
    listTasks: ledger.list,
    listRuns: ledger.history,
    getRun: ledger.getRun,
    listInbox: ledger.inbox,
    snapshot: ledger.snapshot,
    updateRunState: ledger.updateRunState,
    onStartupInterrupted: (id) => ledger.interrupt(id, new Date().toISOString()),
    onRetryingRun: (id) => ledger.transitionRetry(id, "retry-pending"),
    onRetryWaitFinished: (id, continuing) =>
      ledger.transitionRetry(id, continuing ? "retry-attempt" : "retry-cancelled"),
    ...(options.cancelRun ? { cancelRun: options.cancelRun } : {}),
    ...(options.recordSkipped ? { recordSkipped: options.recordSkipped } : {}),
    ...(options.onError ? { onError: options.onError } : {}),
  });
}

export { ScheduleService, type ScheduleStore } from "./ScheduleService";
export { ScheduleRunCoordinator, type ScheduleRunCoordinatorDeps } from "./ScheduleRunCoordinator";
export { ensureHomeProjectRow } from "./homeProject";
export { homeScopeLocation } from "@/shared/homeScopeLocation";

export type { ScheduleRunContext, ScheduleTaskExecutionOutcome, ScheduleTaskRunner } from "./types";
