import {
  dbAdmitPrWatchExecution,
  dbReadPrWatchExecutionSnapshot,
} from "@/host/db/prWatchExecutionAdmission";
import {
  dbDeletePrWatch,
  dbGetPrWatch,
  dbGetPrWatches,
  dbPatchPrWatchRuntime,
  dbUpsertPrWatch,
} from "@/host/db";
import { PrWatchService, type PrWatchServiceOptions } from "./PrWatchService";
import { createRoutedPrWatchStore, assertPrWatchStoredSelectionReplaceable } from "./writeRouting";

export type DevicePrWatchServiceOptions = Omit<PrWatchServiceOptions, "store">;

export function createDevicePrWatchService(options: DevicePrWatchServiceOptions): PrWatchService {
  return new PrWatchService({
    store: createRoutedPrWatchStore(
      {
        list: dbGetPrWatches,
        get: dbGetPrWatch,
        upsert: dbUpsertPrWatch,
        delete: dbDeletePrWatch,
        readExecutionSnapshot: dbReadPrWatchExecutionSnapshot,
        admitExecution: (captured) =>
          dbAdmitPrWatchExecution(captured.projectId, captured.prNumber, captured),
        patchRuntime: dbPatchPrWatchRuntime,
      },
      {
        reportError: (error) => options.reportError?.(error),
        assertReplaceable: (watch) =>
          assertPrWatchStoredSelectionReplaceable(watch.projectId, watch.prNumber),
      },
    ),
    ...options,
  });
}

export {
  PrWatchService,
  type PrWatchAgent,
  type PrWatchAssertCurrent,
  type PrWatchLaunchOptions,
  type PrWatchServiceOptions,
  type PrWatchStore,
  type PrWatchWorkContext,
} from "./PrWatchService";
export { PrMergeLifecycleService, type PrMergeLifecycleServiceOptions } from "./prMergeLifecycle";
export { buildPrWatchExecutionDeps, type PrWatchExecutionParams } from "./watchExecution";
