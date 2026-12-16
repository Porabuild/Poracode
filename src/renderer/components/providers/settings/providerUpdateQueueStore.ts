import { create } from "zustand";
import { MAX_CONCURRENT_PROVIDER_UPDATES } from "@/shared/agents/updatePolicy";

export type ProviderUpdatePhase = "queued" | "updating" | "probing";
export type ActiveProviderUpdatePhase = Exclude<ProviderUpdatePhase, "queued">;

export interface PendingProviderUpdateState {
  targetVersion: string | undefined;
  phase: ProviderUpdatePhase;
}

export interface ProviderUpdateAllProgress {
  completed: number;
  total: number;
}

export interface ScopeQueueBucket {
  readonly updateAllProgress: ProviderUpdateAllProgress | undefined;
  readonly pendingUpdates: ReadonlyMap<string, PendingProviderUpdateState>;
}

export const EMPTY_SCOPE_QUEUE_BUCKET: ScopeQueueBucket = {
  updateAllProgress: undefined,
  pendingUpdates: new Map(),
};

export interface ProviderUpdateJob {
  readonly scopeKey: string;
  readonly pendingKey: string;
  readonly targetVersion: string | undefined;
  readonly run: (onPhaseChange: (phase: ActiveProviderUpdatePhase) => void) => Promise<void>;
  readonly onError: (error: unknown) => void;
}

interface ProviderUpdateQueueStoreState {
  readonly buckets: Readonly<Record<string, ScopeQueueBucket>>;
}

const useQueueStore = create<ProviderUpdateQueueStoreState>(() => ({
  buckets: {},
}));

// Synchronous admission sets so rapid double-clicks inside one environment never
// enqueue duplicate jobs before React commits the Zustand state update.
const pendingKeysByScope = new Map<string, Set<string>>();
const bulkRunningScopes = new Set<string>();

function readBucket(
  buckets: Readonly<Record<string, ScopeQueueBucket>>,
  scopeKey: string,
): ScopeQueueBucket {
  return buckets[scopeKey] ?? EMPTY_SCOPE_QUEUE_BUCKET;
}

function writeBucket(
  scopeKey: string,
  updater: (current: ScopeQueueBucket) => ScopeQueueBucket,
): void {
  useQueueStore.setState((state) => {
    const current = readBucket(state.buckets, scopeKey);
    const nextBucket = updater(current);
    if (nextBucket === current) return state;
    const nextBuckets = { ...state.buckets };
    if (nextBucket.updateAllProgress === undefined && nextBucket.pendingUpdates.size === 0) {
      delete nextBuckets[scopeKey];
    } else {
      nextBuckets[scopeKey] = nextBucket;
    }
    return { buckets: nextBuckets };
  });
}

function setPendingPhase(
  scopeKey: string,
  pendingKey: string,
  targetVersion: string | undefined,
  phase: ProviderUpdatePhase,
): void {
  writeBucket(scopeKey, (bucket) => {
    const existing = bucket.pendingUpdates.get(pendingKey);
    if (existing && existing.phase === phase && existing.targetVersion === targetVersion) {
      return bucket;
    }
    const pendingUpdates = new Map(bucket.pendingUpdates);
    pendingUpdates.set(pendingKey, { targetVersion, phase });
    return { ...bucket, pendingUpdates };
  });
}

function clearPendingKey(scopeKey: string, pendingKey: string): void {
  const pendingSet = pendingKeysByScope.get(scopeKey);
  if (pendingSet) {
    pendingSet.delete(pendingKey);
    if (pendingSet.size === 0) pendingKeysByScope.delete(scopeKey);
  }
  writeBucket(scopeKey, (bucket) => {
    if (!bucket.pendingUpdates.has(pendingKey)) return bucket;
    const pendingUpdates = new Map(bucket.pendingUpdates);
    pendingUpdates.delete(pendingKey);
    return { ...bucket, pendingUpdates };
  });
}

async function runJob(job: ProviderUpdateJob): Promise<void> {
  setPendingPhase(job.scopeKey, job.pendingKey, job.targetVersion, "updating");
  try {
    await job.run((phase) =>
      setPendingPhase(job.scopeKey, job.pendingKey, job.targetVersion, phase),
    );
  } catch (error) {
    try {
      job.onError(error);
    } catch (handlerError) {
      console.error("[providerUpdateQueue] onError handler failed:", handlerError);
    }
  } finally {
    clearPendingKey(job.scopeKey, job.pendingKey);
  }
}

export function enqueueProviderUpdateKind(job: ProviderUpdateJob): void {
  if (bulkRunningScopes.has(job.scopeKey)) return;
  let pendingSet = pendingKeysByScope.get(job.scopeKey);
  if (pendingSet?.has(job.pendingKey)) return;
  if (!pendingSet) {
    pendingSet = new Set();
    pendingKeysByScope.set(job.scopeKey, pendingSet);
  }
  pendingSet.add(job.pendingKey);
  void runJob(job);
}

export function enqueueProviderUpdateAll(
  scopeKey: string,
  candidates: readonly ProviderUpdateJob[],
): void {
  if (bulkRunningScopes.has(scopeKey)) return;
  let pendingSet = pendingKeysByScope.get(scopeKey);
  if (!pendingSet) {
    pendingSet = new Set();
    pendingKeysByScope.set(scopeKey, pendingSet);
  }
  const targets = candidates.filter((candidate) => {
    if (pendingSet.has(candidate.pendingKey)) return false;
    pendingSet.add(candidate.pendingKey);
    return true;
  });
  if (targets.length === 0) {
    if (pendingSet.size === 0) pendingKeysByScope.delete(scopeKey);
    return;
  }

  bulkRunningScopes.add(scopeKey);
  const total = targets.length;
  writeBucket(scopeKey, (bucket) => {
    const pendingUpdates = new Map(bucket.pendingUpdates);
    for (const target of targets) {
      pendingUpdates.set(target.pendingKey, {
        targetVersion: target.targetVersion,
        phase: "queued",
      });
    }
    return {
      updateAllProgress: { completed: 0, total },
      pendingUpdates,
    };
  });

  void (async () => {
    let nextIndex = 0;
    let completed = 0;
    async function worker(): Promise<void> {
      for (;;) {
        const job = targets[nextIndex++];
        if (!job) return;
        await runJob(job);
        const nextCompleted = ++completed;
        writeBucket(scopeKey, (bucket) => ({
          ...bucket,
          updateAllProgress: { completed: nextCompleted, total },
        }));
      }
    }
    try {
      await Promise.all(
        Array.from({ length: Math.min(MAX_CONCURRENT_PROVIDER_UPDATES, total) }, () => worker()),
      );
    } finally {
      bulkRunningScopes.delete(scopeKey);
      for (const target of targets) {
        clearPendingKey(scopeKey, target.pendingKey);
      }
      writeBucket(scopeKey, (bucket) =>
        bucket.updateAllProgress === undefined
          ? bucket
          : { ...bucket, updateAllProgress: undefined },
      );
    }
  })();
}

export function useScopeUpdateQueueBucket(scopeKey: string): ScopeQueueBucket {
  return useQueueStore((state) => state.buckets[scopeKey] ?? EMPTY_SCOPE_QUEUE_BUCKET);
}

export function resetProviderUpdateQueueStore(): void {
  pendingKeysByScope.clear();
  bulkRunningScopes.clear();
  useQueueStore.setState({ buckets: {} });
}
