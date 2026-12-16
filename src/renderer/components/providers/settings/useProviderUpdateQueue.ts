import { useId } from "react";
import type { AgentStatus } from "@/shared/contracts";
import { hostScopedKey } from "./agentManagementHost";
import {
  enqueueProviderUpdateAll,
  enqueueProviderUpdateKind,
  useScopeUpdateQueueBucket,
  type ActiveProviderUpdatePhase,
  type PendingProviderUpdateState,
  type ProviderUpdateAllProgress,
  type ProviderUpdateJob,
  type ProviderUpdatePhase,
} from "./providerUpdateQueueStore";

export type {
  ActiveProviderUpdatePhase,
  PendingProviderUpdateState,
  ProviderUpdateAllProgress,
  ProviderUpdatePhase,
};

export interface ProviderUpdateTarget {
  /** Management host that runs the update; separates the same kind across machines. */
  hostKey: string;
  agent: AgentStatus;
  /** Undefined when independent runtimes target different versions or the target is unknown. */
  targetVersion: string | undefined;
}

/**
 * Keep install/probe jobs bounded and isolated per environment (`scopeKey`),
 * with synchronous admission across rapid presses and persisted progress
 * across navigation and environment switches.
 */
export function useProviderUpdateQueue(
  runUpdate: (
    target: ProviderUpdateTarget,
    onPhaseChange: (phase: ActiveProviderUpdatePhase) => void,
  ) => Promise<void>,
  onError: (error: unknown, target: ProviderUpdateTarget) => void,
  scopeKey?: string,
) {
  const fallbackScopeKey = useId();
  const effectiveScopeKey = scopeKey ?? fallbackScopeKey;
  const bucket = useScopeUpdateQueueBucket(effectiveScopeKey);

  function toJob(target: ProviderUpdateTarget): ProviderUpdateJob {
    return {
      scopeKey: effectiveScopeKey,
      pendingKey: hostScopedKey(target.hostKey, target.agent.kind),
      targetVersion: target.targetVersion,
      run: (onPhaseChange) => runUpdate(target, onPhaseChange),
      onError: (error) => onError(error, target),
    };
  }

  function updateKind(target: ProviderUpdateTarget): void {
    enqueueProviderUpdateKind(toJob(target));
  }

  function updateAll(candidates: readonly ProviderUpdateTarget[]): void {
    enqueueProviderUpdateAll(effectiveScopeKey, candidates.map(toJob));
  }

  return {
    pendingUpdates: bucket.pendingUpdates,
    isUpdatingAll: bucket.updateAllProgress !== undefined,
    updateAllProgress: bucket.updateAllProgress,
    updateKind,
    updateAll,
  };
}
