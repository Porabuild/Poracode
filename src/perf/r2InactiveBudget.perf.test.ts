/**
 * R2 — inactive runtime retention budget (correctness + estimate guard).
 *
 * The reducer mutates a thread's item map in place, so the old estimator's
 * WeakMap memoization by map identity froze each thread's size at its first
 * measurement: six threads grew by 122 MB while the estimate stayed at 19 KB
 * and nothing was ever evicted.
 *
 * After Phase 1 R2 the reducer keeps a running item byte total per thread.
 * This benchmark proves the estimate tracks the real retained content and
 * that `selectInactiveRuntimeEvictions` enforces the 16 MiB / 64 MiB caps.
 * Baseline (RESULTS.md): 19,428 B estimated for 121,897,860 B retained, zero
 * evictions.
 */
import { describe, expect, it } from "vitest";
import { performance } from "node:perf_hooks";
import type { RuntimeEvent } from "@/shared/contracts";
import type { AppStoreState } from "@/renderer/state/slices/shared";
import {
  MAX_INACTIVE_RUNTIME_ESTIMATED_BYTES,
  MAX_INACTIVE_THREAD_ESTIMATED_BYTES,
  estimateInactiveThreadRuntimeBytes,
  selectInactiveRuntimeEvictions,
} from "@/renderer/state/inactiveRuntimeRetention";
import { applyRuntimeEventBatchesToState } from "@/renderer/state/slices/runtimeEventReducer";
import { report, sized } from "./benchUtil";

const ITEMS_PER_THREAD = 5;
const BASELINE_ESTIMATED_BYTES = 19_428;

function retainedUnits(state: AppStoreState, threadId: string): number {
  let units = 0;
  const items = state.runtimeItemsByIdByThread[threadId] ?? {};
  for (const item of Object.values(items)) {
    for (const text of Object.values(item.streams ?? {})) units += (text as string).length;
  }
  return units;
}

/** Same content in fresh objects: force a cold measurement path. */
function freshCopy(state: AppStoreState, threadIds: readonly string[]): AppStoreState {
  const items: Record<string, unknown> = { ...state.runtimeItemsByIdByThread };
  const ids: Record<string, unknown> = { ...state.runtimeItemIdsByThread };
  for (const threadId of threadIds) {
    const map = state.runtimeItemsByIdByThread[threadId] ?? {};
    items[threadId] = Object.fromEntries(
      Object.entries(map).map(([id, item]) => [
        id,
        {
          ...item,
          streams: { ...item.streams },
          ...(item.streamRetention ? { streamRetention: { ...item.streamRetention } } : {}),
          payload: structuredClone(item.payload),
        },
      ]),
    );
    ids[threadId] = [...(state.runtimeItemIdsByThread[threadId] ?? [])];
  }
  return {
    ...state,
    runtimeItemIdsByThread: ids,
    runtimeItemsByIdByThread: items,
    // Drop the tracked totals so the control measures the object graph.
    runtimeBytesByThread: {},
  } as AppStoreState;
}

function applyBatch(state: AppStoreState, threadId: string, events: RuntimeEvent[]): AppStoreState {
  return {
    ...state,
    ...applyRuntimeEventBatchesToState(state, [{ threadId, events }]),
  } as AppStoreState;
}

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

describe("R2 inactive runtime budget", () => {
  it("tracks grown inactive threads and evicts them under the caps", () => {
    const threadCount = sized(3, 6);
    // 3 x 12M UTF-16 units ≈ 72 MB retained, above the 64 MiB global cap.
    const unitsPerThread = sized(12_000_000, 10_000_000);
    const deltaUnits = sized(65_536, 65_536);
    const deltasPerBatch = 32;
    const threadIds = Array.from({ length: threadCount }, (_, index) => `inactive-${index}`);
    const startedAt = performance.now();

    let state = {
      threads: [],
      runtimeItemIdsByThread: {},
      runtimeItemsByIdByThread: {},
      runtimeBytesByThread: {},
      runtimeRequestsByThread: {},
      runtimeContextByThread: {},
      runtimeBackgroundTasksByThread: {},
      runtimeStructuralVersionByThread: {},
      runtimeCompletedTurnsByThread: {},
      runtimeOpenTurnByThread: {},
    } as unknown as AppStoreState;

    for (const threadId of threadIds) {
      const events: RuntimeEvent[] = [];
      for (let item = 0; item < ITEMS_PER_THREAD; item += 1) {
        events.push({
          type: "item.started",
          threadId,
          itemId: `${threadId}-cmd-${item}`,
          itemType: "command_execution",
          payload: { command: `bun run build --filter pkg-${item}` },
        } as RuntimeEvent);
        events.push({
          type: "content.delta",
          threadId,
          itemId: `${threadId}-cmd-${item}`,
          stream: "command_output",
          delta: "starting build\n",
        } as RuntimeEvent);
      }
      state = applyBatch(state, threadId, events);
    }

    const inactive = new Set(threadIds);
    const estimatedBefore = threadIds.map((threadId) =>
      estimateInactiveThreadRuntimeBytes(state, threadId),
    );

    const chunk = `${"x".repeat(deltaUnits - 1)}\n`;
    const perItemUnits = Math.ceil(unitsPerThread / ITEMS_PER_THREAD);
    const deltasPerItem = Math.ceil(perItemUnits / deltaUnits);
    const itemsMapIdentityStable: Record<string, boolean> = {};
    let eventsApplied = 0;
    for (const threadId of threadIds) {
      const mapBefore = state.runtimeItemsByIdByThread[threadId];
      for (let item = 0; item < ITEMS_PER_THREAD; item += 1) {
        const itemId = `${threadId}-cmd-${item}`;
        for (let sent = 0; sent < deltasPerItem; sent += deltasPerBatch) {
          const events: RuntimeEvent[] = [];
          for (
            let offset = 0;
            offset < deltasPerBatch && sent + offset < deltasPerItem;
            offset += 1
          ) {
            events.push({
              type: "content.delta",
              threadId,
              itemId,
              stream: "command_output",
              delta: chunk,
            } as RuntimeEvent);
          }
          state = applyBatch(state, threadId, events);
          eventsApplied += events.length;
        }
      }
      itemsMapIdentityStable[threadId] = state.runtimeItemsByIdByThread[threadId] === mapBefore;
    }

    const estimatedAfter = threadIds.map((threadId) =>
      estimateInactiveThreadRuntimeBytes(state, threadId),
    );
    const retainedAfter = threadIds.map((threadId) => retainedUnits(state, threadId));
    const evictionsAfter = selectInactiveRuntimeEvictions(state, inactive);
    const removedAfter = new Set(evictionsAfter);
    const remainingEstimatedBytes = sum(
      threadIds
        .filter((threadId) => !removedAfter.has(threadId))
        .map((threadId) => estimateInactiveThreadRuntimeBytes(state, threadId)),
    );

    const fresh = freshCopy(state, threadIds);
    const freshEstimated = threadIds.map((threadId) =>
      estimateInactiveThreadRuntimeBytes(fresh, threadId),
    );
    const evictionsFresh = selectInactiveRuntimeEvictions(fresh, inactive);

    const totalEstimatedBefore = sum(estimatedBefore);
    const totalEstimatedAfter = sum(estimatedAfter);
    const totalRetainedBytes = sum(retainedAfter) * 2;
    const totalFreshEstimated = sum(freshEstimated);

    report("r2-inactive-budget", {
      inputs: {
        threadCount,
        unitsPerThread,
        deltaUnits,
        deltasPerBatch,
        eventsApplied,
      },
      caps: {
        perThread: MAX_INACTIVE_THREAD_ESTIMATED_BYTES,
        total: MAX_INACTIVE_RUNTIME_ESTIMATED_BYTES,
      },
      baselineEstimatedBefore: BASELINE_ESTIMATED_BYTES,
      totalEstimatedBefore,
      totalEstimatedAfter,
      totalRetainedBytes,
      estimateRatio: totalEstimatedAfter / totalRetainedBytes,
      totalFreshEstimated,
      evictionsAfter,
      evictionsFresh,
      remainingEstimatedBytes,
      itemsMapIdentityStable,
      wallMs: performance.now() - startedAt,
    });

    // The estimator now follows in-place reducer growth instead of freezing.
    expect(sum(retainedAfter)).toBeGreaterThan(threadCount * unitsPerThread * 0.85);
    expect(totalEstimatedAfter / totalRetainedBytes).toBeGreaterThan(0.75);
    expect(totalEstimatedAfter / totalRetainedBytes).toBeLessThan(1.5);
    expect(totalEstimatedAfter / totalEstimatedBefore).toBeGreaterThan(10);
    // The real retained content exceeds the global cap, so evictions fire and
    // the remaining windows fit under it.
    expect(totalRetainedBytes).toBeGreaterThan(MAX_INACTIVE_RUNTIME_ESTIMATED_BYTES);
    expect(evictionsAfter.length).toBeGreaterThan(0);
    expect(remainingEstimatedBytes).toBeLessThanOrEqual(MAX_INACTIVE_RUNTIME_ESTIMATED_BYTES);
    expect(threadIds.length - evictionsAfter.length).toBeLessThanOrEqual(10);
    // Control: identical content in fresh objects measures the same windows.
    expect(totalFreshEstimated / totalEstimatedAfter).toBeGreaterThan(0.9);
    expect(totalFreshEstimated / totalEstimatedAfter).toBeLessThan(1.1);
    expect(evictionsFresh).toEqual(evictionsAfter);
    expect(Object.values(itemsMapIdentityStable).every(Boolean)).toBe(true);
  });
});
