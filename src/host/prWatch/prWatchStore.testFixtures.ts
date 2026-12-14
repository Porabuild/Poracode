import {
  areSelectionBindingsEqual,
  type PrWatch,
  type ScheduledTaskConfig,
} from "@/shared/contracts";
import {
  type PrWatchExecutionSnapshot,
} from "@/host/db/watchAdmission";
import { PrWatchExecutionAdmissionError } from "@/host/db/watchAdmission";
import { hasUnsupportedSelectionBinding } from "@/shared/persistedSelectionBinding";
import { sameReviewScope } from "@/shared/forgeRemote";
import type { PrWatchStore } from "./PrWatchService";

function watchKeyOf(key: Pick<PrWatch, "projectId" | "prNumber">): string {
  return `${key.projectId}:${key.prNumber}`;
}

/**
 * In-memory store double with the raw-execution capabilities the service
 * gates on: `setRawConfig` swaps the authoritative config bytes while the
 * projected read keeps returning the stored entry, and `protect` marks the
 * row as carrying unsupported selection metadata so full saves refuse.
 */
export function memoryStore(initial?: PrWatch): PrWatchStore & {
  setRawConfig(config: Record<string, unknown>): void;
  protect(config: Record<string, unknown>): void;
  rawConfigOf(): unknown;
} {
  const watches = new Map<string, PrWatch>();
  if (initial) watches.set(watchKeyOf(initial), initial);
  const raw = new Map<string, Record<string, unknown>>();
  const protectedKeys = new Set<string>();

  function seededKey(): string {
    if (!initial) throw new Error("Expected a seeded watch for raw fixture state");
    return watchKeyOf(initial);
  }

  function probe(config: unknown): void {
    if (hasUnsupportedSelectionBinding(config)) {
      throw new PrWatchExecutionAdmissionError(
        "unsupported",
        "These model settings contain unsupported selection data. Update the app before changing them.",
      );
    }
  }

  function rawConfigOf(entry: PrWatch): ScheduledTaskConfig | undefined {
    const override = raw.get(watchKeyOf(entry));
    if (override) return override as ScheduledTaskConfig;
    return entry.config
      ? (JSON.parse(JSON.stringify(entry.config)) as ScheduledTaskConfig)
      : undefined;
  }

  function executionSnapshot(entry: PrWatch): PrWatchExecutionSnapshot {
    const config = rawConfigOf(entry);
    return {
      projectId: entry.projectId,
      prNumber: entry.prNumber,
      headBranch: entry.headBranch,
      ...(entry.reviewScope ? { reviewScope: entry.reviewScope } : {}),
      ...(entry.worktreePath === undefined ? {} : { worktreePath: entry.worktreePath }),
      watchEnabled: entry.watchEnabled,
      autoMerge: entry.autoMerge,
      ...(entry.agentKind === undefined ? {} : { agentKind: entry.agentKind }),
      ...(config === undefined ? {} : { config }),
    };
  }

  function sameSnapshot(a: PrWatchExecutionSnapshot, b: PrWatchExecutionSnapshot): boolean {
    return (
      a.headBranch === b.headBranch &&
      sameReviewScope(a.reviewScope, b.reviewScope) &&
      a.worktreePath === b.worktreePath &&
      a.watchEnabled === b.watchEnabled &&
      a.autoMerge === b.autoMerge &&
      a.agentKind === b.agentKind &&
      isSameSelectionValue(a.config, b.config)
    );
  }

  return {
    list: () => [...watches.values()],
    get: (projectId, prNumber) => watches.get(`${projectId}:${prNumber}`) ?? null,
    upsert: (entry) => {
      if (protectedKeys.has(watchKeyOf(entry))) {
        throw new PrWatchExecutionAdmissionError(
          "unsupported",
          "These model settings contain unsupported selection data. Update the app before changing them.",
        );
      }
      const key = watchKeyOf(entry);
      raw.delete(key);
      const existing = watches.get(key);
      watches.set(
        key,
        entry.reviewScope === undefined && existing?.reviewScope !== undefined
          ? { ...entry, reviewScope: existing.reviewScope }
          : entry,
      );
    },
    delete: (projectId, prNumber) => {
      const key = `${projectId}:${prNumber}`;
      watches.delete(key);
      raw.delete(key);
      protectedKeys.delete(key);
    },
    readExecutionSnapshot: (projectId, prNumber) => {
      const entry = watches.get(`${projectId}:${prNumber}`);
      if (!entry) return null;
      const config = rawConfigOf(entry);
      if (config !== undefined) probe(config);
      return executionSnapshot(entry);
    },
    admitExecution: (captured) => {
      const entry = watches.get(watchKeyOf(captured));
      if (!entry) {
        throw new PrWatchExecutionAdmissionError("missing", "The PR watch row was removed.");
      }
      const config = rawConfigOf(entry);
      if (config !== undefined) probe(config);
      if (!sameSnapshot(captured, executionSnapshot(entry))) {
        throw new PrWatchExecutionAdmissionError("stale", "The PR watch changed.");
      }
    },
    patchRuntime: (projectId, prNumber, patch) => {
      const key = `${projectId}:${prNumber}`;
      const entry = watches.get(key);
      if (!entry) return;
      watches.set(key, {
        ...entry,
        ...(patch.worktreePath !== undefined ? { worktreePath: patch.worktreePath } : {}),
        ...(patch.lastCheckKey !== undefined ? { lastCheckKey: patch.lastCheckKey } : {}),
        ...(patch.activeThreadId !== undefined ? { activeThreadId: patch.activeThreadId } : {}),
        ...(patch.lastError !== undefined ? { lastError: patch.lastError } : {}),
        ...(patch.blockedReason !== undefined ? { blockedReason: patch.blockedReason } : {}),
      });
    },
    setRawConfig: (config) => raw.set(seededKey(), config),
    protect: (config) => {
      const key = seededKey();
      raw.set(key, config);
      protectedKeys.add(key);
    },
    rawConfigOf: () => raw.get(seededKey()),
  };
}

/** Presence-exact selection equality over the six recorded axes. */
function isSameSelectionValue(
  before: ScheduledTaskConfig | undefined,
  after: ScheduledTaskConfig | undefined,
): boolean {
  if (before === undefined || after === undefined) return before === after;
  return (
    before.model === after.model &&
    before.runtimeVariant === after.runtimeVariant &&
    before.effort === after.effort &&
    before.fast === after.fast &&
    before.thinking === after.thinking &&
    before.contextSize === after.contextSize &&
    areSelectionBindingsEqual(before.selectionBinding, after.selectionBinding)
  );
}
