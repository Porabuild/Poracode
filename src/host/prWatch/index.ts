import { nativeWatchTimer } from "./nativeWatchTimer";
import { PrWatchService, type PrWatchServiceOptions } from "./PrWatchService";
import { createRoutedPrWatchStore } from "./writeRouting";
import { createNativePrWatchSignalEvaluator } from "./nativePrWatchSignals";

export type DevicePrWatchServiceOptions = Omit<
  PrWatchServiceOptions,
  "store" | "prepare" | "refresh" | "signalEvaluator"
> & { managedRoot: string };

export function createDevicePrWatchService(options: DevicePrWatchServiceOptions): PrWatchService {
  const timer = nativeWatchTimer(options.reportError);
  return new PrWatchService({
    store: createRoutedPrWatchStore(timer, {
      storedSelection: timer.storedSelection,
      commit: timer.commit,
      reportError: (error) => options.reportError?.(error),
    }),
    prepare: timer.prepare,
    refresh: timer.refresh,
    signalEvaluator: createNativePrWatchSignalEvaluator(options.managedRoot),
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
