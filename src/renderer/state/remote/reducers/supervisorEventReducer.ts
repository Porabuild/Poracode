import { useAppStore } from "@/renderer/state/appStore";
import {
  confirmPendingThreadInput,
  notePendingThreadInputCanonicalEvents,
} from "@/renderer/state/pendingThreadInput";
import { historyContentOmissions } from "@/renderer/state/historyDelivery";
import { noteHistoryDeliveryGap } from "@/renderer/state/historyResumeRegistry";
import { isRendererRuntimeInterestWireCovered } from "@/renderer/state/rendererEventInterests";
import {
  noteAppliedHistoryBatches,
  noteImmediatelyAppliedHistoryBatches,
  appliedHistoryTranscriptSequence,
} from "@/renderer/state/historyResumeApplied";
import {
  isRuntimeHistoryReadHeld,
  subscribeRuntimeHistoryReadCompletion,
} from "@/renderer/state/runtimeHistoryReadBarrier";
import {
  boundSettledThreadRuntimeWindows,
  boundVisibleThreadRuntimeWindows,
  evictOversizedInactiveThreadRuntimeItems,
  forgetThreadRuntimeWindow,
} from "@/renderer/state/chatRuntimePersister";
import { clearRuntimeItemStoreSelectorCacheForThread } from "@/renderer/components/thread/ChatPane/chatPaneSelectors";
import {
  inspectWindowedAppend,
  type PlainStreamInspection,
} from "@/renderer/components/thread/ChatPane/parts/items/longPlainText";
import { useThreadFollowUpQueueStore } from "@/renderer/state/threadFollowUpQueueStore";
import { RuntimeEventQueue, type RuntimeEventQueueBatch } from "@/renderer/state/runtimeEventQueue";
import { invalidateRuntimeHistoryRead } from "@/renderer/state/runtimeHistoryBoundary";
import { forgetBoundedHistoryThreadByViewId } from "@/renderer/state/remoteServers/catalog/boundedHistoryRegistry";
import { drainRuntimeEventQueue } from "@/renderer/state/runtimeEventDrain";
import { createRecoveryRetries } from "./recoveryRetries";
import {
  isAgentStatusSupervisorEvent,
  type AgentStatusSupervisorEvent,
  type SupervisorEvent,
} from "@/shared/ipc";
import { isThreadTurnActive, type RuntimeEvent, type Thread } from "@/shared/contracts";
import type { EventSequenceSpace } from "@/shared/eventSequenceSpace";

/**
 * THE one `SupervisorEvent` reducer (V5 plan 2.3 / T3), for every host.
 *
 * The desktop's own host (`app.tsx`) and paired hosts (`state/remote/sync.ts`)
 * run this one state machine over the same event union; each composition
 * injects:
 *
 * - a RECOVERY STRATEGY (`hostHistoryRecovery.ts`) — how authoritative state
 *     is re-installed when the bounded runtime queue overflows, a
 *     `thread-reset` arrives or a connection resumes: the thread's history is
 *     re-read from its owning host and the queue resumes only once that read
 *     has landed;
 * - persistence/surface hooks — the fan-outs only one composition owns
 *     (desktop terminal scrollback + dev shells, provider usage, agent-status
 *     bulk discovery; paired launch-config normalization and mobile side
 *     effects).
 *
 * The core owns everything shared: the bounded runtime event queue, the
 * frame-paced flush scheduling, overflow lifecycle (in-flight/invalidated
 * bookkeeping, hydration status, resume ordering), selector-cache
 * invalidation, and the per-event store mutations.
 */

export type ThreadStateSupervisorEvent = Extract<SupervisorEvent, { type: "thread-state" }>;

/** What `updateThreadRuntime` accepts; the remote normalization widens a
 * missing `launchConfig` to an explicit null. */
export type ThreadStateEventPayload = Parameters<
  ReturnType<typeof useAppStore.getState>["updateThreadRuntime"]
>[1];

export type ProviderUsageSupervisorEvent = Extract<SupervisorEvent, { type: "provider-usage" }>;
export type ProviderUsageAllSupervisorEvent = Extract<
  SupervisorEvent,
  { type: "provider-usage-all" }
>;

/**
 * How a flavor recovers authoritative state. `resume()` unblocks the runtime
 * queue (and reschedules the flush); it is a no-op while the recovery is
 * invalidated. A strategy returns a promise when it performs async recovery —
 * the core then resumes on `true`/`void` and, on `false` or rejection, retries
 * on its own before it fails the hydration status. A synchronous return means
 * the strategy applied its own ordering inline (the remote reset path resumes
 * immediately).
 */
export interface RuntimeEventRecoveryStrategy {
  /** Transcript-only snapshots do not replace the live pending-request map. */
  readonly preservesOpenRequests?: boolean;
  /** Keeps loaded history until recovery can synchronously install its replacement. */
  readonly preservesTranscript?: boolean;
  readonly recoverFromQueueOverflow: (
    threadIds: readonly string[],
    resume: () => void,
  ) => void | Promise<boolean | void>;
  readonly recoverFromThreadReset: (
    threadId: string,
    resume: () => void,
  ) => void | Promise<boolean | void>;
}

/** Queue operations a recovery strategy may use to arbitrate against live deltas. */
export interface RuntimeQueueArbitration {
  readonly hasUnsequenced: (threadId: string) => boolean;
  readonly discardThroughSequence: (
    threadId: string,
    sequence: number,
    space?: EventSequenceSpace,
  ) => void;
}

/**
 * Per-dispatch side effects (remote clients). The desktop wires its surface
 * fan-outs statically in the config; mobile attaches these so the shared core
 * stays free of mobile-only stores.
 */
export interface SupervisorEventSideEffects {
  readonly onThreadState?: (input: {
    readonly threadId: string;
    readonly status: string;
    readonly oldThread: Thread | undefined;
  }) => void;
  readonly onThreadReset?: (threadId: string) => void;
  readonly onThreadExited?: (input: {
    readonly threadId: string;
    readonly exitCode: number | null;
  }) => void;
}

export interface SupervisorEventDispatchOptions {
  readonly sideEffects?: SupervisorEventSideEffects;
  readonly sequenceSpace?: EventSequenceSpace;
}

export interface RuntimeBatchDispatchOptions {
  readonly omittedRuntimeThreadIds?: ReadonlySet<string>;
  readonly rendererSequence?: number;
  readonly sequenceSpace?: EventSequenceSpace;
  readonly deliverRuntimeEventsImmediately?: boolean;
}

/** Accepted from either flavor: validated remote batches carry readonly event arrays. */
export interface RuntimeBatchInput {
  readonly threadId: string;
  readonly events: readonly RuntimeEvent[];
}

export interface SupervisorEventReducerConfig {
  /** INJECTED recovery strategy (local snapshot | HTTP snapshot). */
  readonly recovery: RuntimeEventRecoveryStrategy;
  /** Queue limits override (tests force overflow with small limits). */
  readonly queueLimits?: {
    readonly maxEvents?: number;
    readonly maxBytes?: number;
    readonly maxThreadBytes?: number;
  };
  /**
   * Delays before each automatic re-run of a failed recovery. A busy stream or
   * a reconnect usually settles within them; only after the last attempt fails
   * does the thread show its retryable load failure. Tests shorten or disable it.
   */
  readonly recoveryRetryDelaysMs?: readonly number[];
  /** Electron: tracks the latest sequenced event per thread for recovery arbitration. */
  readonly onSequencedEvent?: (
    event: SupervisorEvent,
    rendererSequence: number,
    space: EventSequenceSpace,
  ) => void;
  /**
   * Electron: dev-shell gate. Called for events whose `threadId` starts with
   * `shell:`; the event is fully consumed afterwards (dev shells never touch
   * the thread stores).
   */
  readonly routeShellEvent?: ((event: SupervisorEvent) => void) | undefined;
  /** Electron persistence hooks: the renderer-side terminal scrollback accumulator. */
  readonly onThreadOutput?: ((threadId: string, data: string) => void) | undefined;
  readonly onThreadOutputCleared?: ((threadId: string) => void) | undefined;
  /** Flavor-specific agent-status fan-out (bulk discovery is desktop-only). */
  readonly onAgentStatusEvent?: (event: AgentStatusSupervisorEvent) => void;
  readonly onProviderUsage?: ((event: ProviderUsageSupervisorEvent) => void) | undefined;
  readonly onProviderUsageAll?: ((event: ProviderUsageAllSupervisorEvent) => void) | undefined;
  /** Remote: snapshot-shaped thread-state events normalize a missing launchConfig to null. */
  readonly normalizeThreadState?: (event: ThreadStateSupervisorEvent) => ThreadStateEventPayload;
  /** Electron perf diagnostics (Gate 4). `stats` is filled by the flush. */
  readonly wrapFlush?:
    | ((run: () => void, stats: { drainedThreads: number; drainedEvents: number }) => void)
    | undefined;
  readonly wrapApply?:
    | ((run: () => void, stats: { drainedThreads: number; drainedEvents: number }) => void)
    | undefined;
  /**
   * True when the thread's installed authoritative history already includes
   * the host's events through `sequence`: a replayed `runtime.truncated` at or
   * below it would only roll back newer state.
   */
  readonly isHistoryIncorporated?: ((threadId: string, sequence: number) => boolean) | undefined;
  /** Flavor-specific post-drain persistence, such as durable usage capture. */
  readonly afterApply?: (
    batches: readonly RuntimeEventQueueBatch[],
    context: {
      readonly threadMetadata: readonly Thread[];
      readonly drainedThreads: number;
      readonly drainedEvents: number;
    },
  ) => void;
}

export interface SupervisorEventReducer {
  readonly arbitration: RuntimeQueueArbitration;
  dispatch(
    event: SupervisorEvent,
    rendererSequence?: number,
    options?: SupervisorEventDispatchOptions,
  ): void;
  enqueueRuntimeBatches(
    batches: readonly RuntimeBatchInput[],
    options?: RuntimeBatchDispatchOptions,
  ): void;
  /** Drains one thread's queued deltas synchronously, preserving event order. */
  flushSync(threadId: string): void;
  /**
   * Drops one thread's queued, not yet applied deltas without applying them:
   * its host restarted, so its sequence space restarted and every queued frame
   * belongs to the previous instance.
   */
  discardQueued(threadId: string): void;
  /** Reacquired live content needs a baseline before queued deltas resume. */
  recoverRuntimeHistory(threadId: string): void;
  /**
   * A transport resync installed these threads' authoritative baselines
   * outside this reducer. Threads without a recovery in flight resume their
   * queues and drop a pending retry or a stale load failure.
   */
  noteAuthoritativeBaselines(threadIds: readonly string[]): void;
  /** Idempotent; returns the teardown for the scheduling listeners. */
  installScheduling(): () => void;
  /** Drops every queued delta, cancels pending flushes, and tears down listeners. */
  clear(): void;
  /** Invalidates every in-flight recovery (transport generation changed). */
  invalidateInFlightRecoveries(): void;
}

const RECOVERY_RETRY_DELAYS_MS: readonly number[] = [500, 2_000, 5_000];

const RUNTIME_ENVELOPE_TYPES: ReadonlySet<string> = new Set([
  "thread-runtime-event",
  "thread-runtime-events",
  "thread-runtime-events-multi",
]);

function runtimeBatchesFromSupervisorEvent(event: SupervisorEvent): RuntimeEventQueueBatch[] {
  switch (event.type) {
    case "thread-runtime-event":
      return [{ threadId: event.threadId, events: [event.event] }];
    case "thread-runtime-events":
      return event.events.length > 0 ? [{ threadId: event.threadId, events: event.events }] : [];
    case "thread-runtime-events-multi":
      return event.batches
        .filter((batch) => batch.events.length > 0)
        .map((batch) => ({ threadId: batch.threadId, events: batch.events }));
    default:
      return [];
  }
}

function isThenable(value: void | Promise<boolean | void>): value is Promise<boolean | void> {
  return typeof (value as Promise<boolean | void> | undefined)?.then === "function";
}

export function createSupervisorEventReducer(
  config: SupervisorEventReducerConfig,
): SupervisorEventReducer {
  const queue = new RuntimeEventQueue(config.queueLimits ?? {});
  const runtimeRecoveryInFlight = new Set<string>();
  const runtimeRecoveryInvalidated = new Set<string>();
  const recoveryRetries = createRecoveryRetries(
    config.recoveryRetryDelaysMs ?? RECOVERY_RETRY_DELAYS_MS,
    (threadId) => recoverRuntimeHistory(threadId),
  );
  /** Bumped by clear(): recoveries started before it settle without effect. */
  let recoveryGeneration = 0;
  const pendingContentOmissions = new Map<string, number>();
  let runtimeFlushHandle: number | null = null;
  let textBatchTimer: ReturnType<typeof setTimeout> | null = null;
  let backgroundRuntimeFlushHandle: ReturnType<typeof setTimeout> | null = null;
  let runtimeDrainContinuationHandle: ReturnType<typeof setTimeout> | null = null;
  let runtimeDrainContinuationFlush: (() => void) | null = null;
  let removeSchedulingListeners: (() => void) | null = null;
  let removeReadBarrierListener: (() => void) | null = null;

  const BACKGROUND_RUNTIME_EVENT_BATCH_MS = 250;
  /** Cooperative budget for extraction, reduction, subscribers and retention. */
  const RUNTIME_FLUSH_BUDGET_MS = 4;

  const isForegroundRuntimeThread = (threadId: string): boolean => {
    if (document.visibilityState === "hidden") return false;
    const view = useAppStore.getState().view;
    return view.kind === "thread" && view.panes.includes(threadId);
  };

  const scheduleDrainContinuation = (flush: () => void): void => {
    runtimeDrainContinuationFlush = flush;
    if (runtimeDrainContinuationHandle !== null) return;
    runtimeDrainContinuationHandle = setTimeout(() => {
      runtimeDrainContinuationHandle = null;
      const next = runtimeDrainContinuationFlush;
      runtimeDrainContinuationFlush = null;
      next?.();
    }, 0);
  };

  const flushPendingRuntimeEvents = (
    shouldFlush: (threadId: string) => boolean,
    budgeted = false,
  ): void => {
    const stats = { drainedThreads: 0, drainedEvents: 0 };
    const runFlush = (): void => {
      const result = drainRuntimeEventQueue(
        queue,
        (threadId) => !isRuntimeHistoryReadHeld(threadId) && shouldFlush(threadId),
        (batches, sliceStats) => {
          const store = useAppStore.getState();
          const previousRuntimeItemsByThread = store.runtimeItemsByIdByThread;
          const threadMetadata = store.threads;
          const applyBatches = (): void => {
            store.applyRuntimeEventBatches(batches);
          };
          if (config.wrapApply) config.wrapApply(applyBatches, sliceStats);
          else applyBatches();
          const nextStore = useAppStore.getState();
          const batchThreadIds = batches.map((batch) => batch.threadId);
          noteAppliedHistoryBatches(batches, threadMetadata);
          if (nextStore.runtimeItemsByIdByThread !== previousRuntimeItemsByThread) {
            evictOversizedInactiveThreadRuntimeItems(batchThreadIds);
          }
          boundVisibleThreadRuntimeWindows(batchThreadIds);
          config.afterApply?.(batches, {
            threadMetadata,
            ...sliceStats,
          });
        },
        budgeted ? RUNTIME_FLUSH_BUDGET_MS : Number.POSITIVE_INFINITY,
      );
      stats.drainedThreads = result.drainedThreads;
      stats.drainedEvents = result.drainedEvents;
      if (result.hasMore && budgeted) {
        // A3: yield between safe ordered units instead of draining the whole
        // burst in one task. Order is preserved because each unit is a
        // contiguous run of one thread's queue.
        scheduleDrainContinuation(() => {
          flushPendingRuntimeEvents(shouldFlush, true);
          schedulePendingRuntimeEvents();
        });
      }
    };
    if (config.wrapFlush) config.wrapFlush(runFlush, stats);
    else runFlush();
  };

  let lastInspection: { threadId: string; itemId: string; value: PlainStreamInspection } | null =
    null;
  const canBatchText = (threadId: string): boolean => {
    const event = queue.singlePendingEvent(threadId);
    if (event?.type !== "content.delta" || event.stream !== "assistant_text" || event.replace) {
      return false;
    }
    const item = useAppStore.getState().runtimeItemsByIdByThread[threadId]?.[event.itemId];
    if (item?.type !== "assistant_message") return false;
    const text = item.streams.assistant_text ?? "";
    const previous =
      lastInspection?.threadId === threadId && lastInspection.itemId === event.itemId
        ? lastInspection.value
        : null;
    const { batch, inspection } = inspectWindowedAppend(text, event.delta, previous);
    lastInspection = inspection ? { threadId, itemId: event.itemId, value: inspection } : null;
    return batch;
  };

  const schedulePendingRuntimeEvents = (textDeadline = false): void => {
    let hasForeground = false;
    let hasBackground = false;
    let waitForText = !textDeadline;
    for (const threadId of queue.threadIds()) {
      if (isRuntimeHistoryReadHeld(threadId)) continue;
      if (isForegroundRuntimeThread(threadId)) {
        hasForeground = true;
        waitForText &&= canBatchText(threadId);
      } else hasBackground = true;
      if (hasForeground && hasBackground && !waitForText) break;
    }

    // A raw reply reflows its entire text window. Let one more append share
    // that layout, but never postpone completion, replacement or another row.
    if (textBatchTimer !== null && (!hasForeground || !waitForText)) {
      clearTimeout(textBatchTimer);
      textBatchTimer = null;
    }
    if (hasForeground && runtimeFlushHandle === null && waitForText) {
      textBatchTimer ??= setTimeout(() => {
        textBatchTimer = null;
        schedulePendingRuntimeEvents(true);
      }, 50);
    } else if (hasForeground && runtimeFlushHandle === null) {
      runtimeFlushHandle = requestAnimationFrame(() => {
        runtimeFlushHandle = null;
        flushPendingRuntimeEvents(isForegroundRuntimeThread, true);
        schedulePendingRuntimeEvents();
      });
    } else if (!hasForeground && runtimeFlushHandle !== null) {
      cancelAnimationFrame(runtimeFlushHandle);
      runtimeFlushHandle = null;
    }

    if (hasBackground && backgroundRuntimeFlushHandle === null) {
      backgroundRuntimeFlushHandle = setTimeout(() => {
        backgroundRuntimeFlushHandle = null;
        flushPendingRuntimeEvents((threadId) => !isForegroundRuntimeThread(threadId), true);
        schedulePendingRuntimeEvents();
      }, BACKGROUND_RUNTIME_EVENT_BATCH_MS);
    } else if (!hasBackground && backgroundRuntimeFlushHandle !== null) {
      clearTimeout(backgroundRuntimeFlushHandle);
      backgroundRuntimeFlushHandle = null;
    }
  };

  const finishRecovery = (threadIds: readonly string[]): void => {
    for (const threadId of threadIds) {
      runtimeRecoveryInFlight.delete(threadId);
      runtimeRecoveryInvalidated.delete(threadId);
      recoveryRetries.reset(threadId);
      useAppStore.getState().setRuntimeHydrationStatus(threadId, null);
      recoverOmittedContent(threadId);
    }
    schedulePendingRuntimeEvents();
  };

  /** The queue stays blocked between attempts; only an exhausted retry
   * budget surfaces the failure the pane offers to retry by hand. */
  const failRecovery = (threadIds: readonly string[]): void => {
    const store = useAppStore.getState();
    for (const threadId of threadIds) {
      runtimeRecoveryInFlight.delete(threadId);
      runtimeRecoveryInvalidated.delete(threadId);
      if (!recoveryRetries.schedule(threadId)) store.setRuntimeHydrationStatus(threadId, "failed");
    }
    schedulePendingRuntimeEvents();
  };

  const noteAuthoritativeBaselines = (threadIds: readonly string[]): void => {
    const store = useAppStore.getState();
    for (const threadId of threadIds) {
      if (runtimeRecoveryInFlight.has(threadId)) continue;
      recoveryRetries.reset(threadId);
      queue.resume(threadId);
      if (store.runtimeHydrationStatus[threadId] === "failed")
        store.setRuntimeHydrationStatus(threadId, null);
    }
    schedulePendingRuntimeEvents();
  };

  /** Unblocks the group only when no member was invalidated mid-recovery. */
  const createGroupResume =
    (threadIds: readonly string[]): (() => void) =>
    () => {
      if (threadIds.some((threadId) => runtimeRecoveryInvalidated.has(threadId))) return;
      for (const threadId of threadIds) queue.resume(threadId);
      schedulePendingRuntimeEvents();
    };

  const settleRecovery = (
    recovery: void | Promise<boolean | void>,
    threadIds: readonly string[],
    resume: () => void,
    phase: "overflow" | "reset",
  ): void => {
    const generation = recoveryGeneration;
    if (!isThenable(recovery)) {
      if (phase === "overflow") {
        // No async recovery was started (the injected strategy declined):
        // resume immediately rather than leaving the queue blocked.
        resume();
      }
      // A synchronous reset strategy applied its own ordering inline; either
      // way only the provisional in-flight marker is left to release.
      finishRecovery(threadIds);
      return;
    }
    void recovery.then(
      (recovered) => {
        if (generation !== recoveryGeneration) return;
        if (
          recovered !== false &&
          !threadIds.some((threadId) => runtimeRecoveryInvalidated.has(threadId))
        ) {
          resume();
          finishRecovery(threadIds);
        } else {
          failRecovery(threadIds);
        }
      },
      () => {
        if (generation === recoveryGeneration) failRecovery(threadIds);
      },
    );
  };

  /**
   * A host truncation deletes the thread's tail. One the installed history
   * already includes is dropped; any other invalidates in-flight reads and the
   * recorded continuation, and when this client has not loaded the checkpoint
   * it cannot tell what was deleted, so the thread re-baselines from its host.
   */
  const admitTruncations = (
    batches: readonly RuntimeBatchInput[],
    sequence: number | undefined,
  ): { readonly batches: readonly RuntimeBatchInput[]; readonly rebaseline: string[] } => {
    const rebaseline: string[] = [];
    if (!batches.some((batch) => batch.events.some((event) => event.type === "runtime.truncated")))
      return { batches, rebaseline };
    const admitted = batches.flatMap((batch) => {
      const events = batch.events.filter(
        (event) =>
          event.type !== "runtime.truncated" ||
          sequence === undefined ||
          config.isHistoryIncorporated?.(batch.threadId, sequence) !== true,
      );
      for (const event of events) {
        if (event.type !== "runtime.truncated") continue;
        invalidateRuntimeHistoryRead(batch.threadId);
        forgetBoundedHistoryThreadByViewId(batch.threadId);
        const loaded =
          useAppStore.getState().runtimeItemIdsByThread[batch.threadId]?.includes(event.itemId) ===
          true;
        if (!loaded) rebaseline.push(batch.threadId);
      }
      return events.length > 0 ? [{ threadId: batch.threadId, events }] : [];
    });
    return { batches: admitted, rebaseline };
  };

  const enqueueRuntimeBatches = (
    input: readonly RuntimeBatchInput[],
    options?: RuntimeBatchDispatchOptions,
  ): void => {
    const { batches, rebaseline } = admitTruncations(input, options?.rendererSequence);
    try {
      enqueueAdmittedRuntimeBatches(batches, options);
    } finally {
      for (const threadId of rebaseline) {
        // A recovery already reading may predate this truncation: let it retry.
        if (runtimeRecoveryInFlight.has(threadId)) runtimeRecoveryInvalidated.add(threadId);
        else recoverRuntimeHistory(threadId);
      }
    }
  };

  const enqueueAdmittedRuntimeBatches = (
    batches: readonly RuntimeBatchInput[],
    options?: RuntimeBatchDispatchOptions,
  ): void => {
    installReadBarrierListener();
    for (const threadId of options?.omittedRuntimeThreadIds ?? []) {
      noteHistoryDeliveryGap(threadId);
      if (
        options?.rendererSequence !== undefined &&
        (runtimeRecoveryInFlight.has(threadId) || isRendererRuntimeInterestWireCovered(threadId))
      ) {
        pendingContentOmissions.set(
          threadId,
          Math.max(pendingContentOmissions.get(threadId) ?? 0, options.rendererSequence),
        );
        recoverOmittedContent(threadId);
      }
    }
    if (batches.length === 0) return;
    for (const batch of batches) {
      if (
        lastInspection?.threadId === batch.threadId &&
        batch.events.some((event) => event.type !== "content.delta" || event.replace)
      ) {
        lastInspection = null;
      }
      notePendingThreadInputCanonicalEvents(batch.threadId, batch.events);
    }
    // A batch intake's sequences arbitrate recovery exactly like a dispatched frame's.
    if (options?.rendererSequence !== undefined && config.onSequencedEvent)
      for (const batch of batches)
        config.onSequencedEvent(
          { type: "thread-runtime-events", threadId: batch.threadId, events: [...batch.events] },
          options.rendererSequence,
          options.sequenceSpace ?? "ipc",
        );
    if (options?.deliverRuntimeEventsImmediately) {
      // Ordered authoritative replay (recovery): apply directly without
      // re-entering the bounded queue.
      const store = useAppStore.getState();
      store.applyRuntimeEventBatches(
        batches.map((batch) => ({ threadId: batch.threadId, events: [...batch.events] })),
      );
      noteImmediatelyAppliedHistoryBatches(
        batches,
        store.threads,
        options.rendererSequence,
        options.sequenceSpace ?? "ipc",
        options.omittedRuntimeThreadIds,
      );
      evictOversizedInactiveThreadRuntimeItems(batches.map((batch) => batch.threadId));
      boundVisibleThreadRuntimeWindows(batches.map((batch) => batch.threadId));
      return;
    }
    const overflowed: string[] = [];
    for (const batch of batches) {
      // Requests are live control state, absent from transcript snapshots.
      // Apply them before bulk history can be blocked, discarded or overflow.
      const isRequest = (event: RuntimeEvent) =>
        event.type === "request.opened" || event.type === "request.resolved";
      const requests = batch.events.filter(isRequest);
      if (requests.length > 0) useAppStore.getState().applyRuntimeEvents(batch.threadId, requests);
      const result = queue.enqueue(
        batch.threadId,
        requests.length > 0 ? batch.events.filter((event) => !isRequest(event)) : batch.events,
        options?.rendererSequence,
        options?.sequenceSpace ?? "ipc",
        !options?.omittedRuntimeThreadIds?.has(batch.threadId),
      );
      if (!result.overflowed) continue;
      if (runtimeRecoveryInFlight.has(batch.threadId)) {
        // The bounded post-baseline tail also overflowed while a recovery
        // already owns this thread. The current snapshot can no longer prove
        // convergence: keep the queue blocked so the settled recovery retries.
        // The projection is intentionally left as the recovery installed it.
        runtimeRecoveryInvalidated.add(batch.threadId);
      } else {
        // The backend persists runtime events before broadcasting them. Once
        // the final-consumer queue overflows, re-read authoritative history
        // (injected strategy) before accepting new deltas.
        overflowed.push(batch.threadId);
        runtimeRecoveryInFlight.add(batch.threadId);
        if (!config.recovery.preservesTranscript) {
          useAppStore.getState().clearThreadRuntimeEvents(batch.threadId, {
            keepOpenRequests: config.recovery.preservesOpenRequests === true,
          });
        }
        forgetThreadRuntimeWindow(batch.threadId);
        useAppStore.getState().clearAllPendingSteer(batch.threadId);
        clearRuntimeItemStoreSelectorCacheForThread(batch.threadId);
      }
    }
    if (overflowed.length > 0) {
      const resume = createGroupResume(overflowed);
      const recovery = config.recovery.recoverFromQueueOverflow(overflowed, resume);
      settleRecovery(recovery, overflowed, resume, "overflow");
    }
    schedulePendingRuntimeEvents();
  };

  const flushSync = (threadId: string): void => {
    flushPendingRuntimeEvents((pendingThreadId) => pendingThreadId === threadId);
    schedulePendingRuntimeEvents();
  };

  const recoverRuntimeHistory = (threadId: string): void => {
    if (runtimeRecoveryInFlight.has(threadId)) return;
    recoveryRetries.cancel(threadId);
    // A visible failure gives way to the attempt; it returns if retries run out.
    useAppStore.getState().setRuntimeHydrationStatus(threadId, "pending");
    queue.block(threadId);
    runtimeRecoveryInFlight.add(threadId);
    const resume = createGroupResume([threadId]);
    const recovery = config.recovery.recoverFromQueueOverflow([threadId], resume);
    settleRecovery(recovery, [threadId], resume, "overflow");
  };

  const dispatch = (
    event: SupervisorEvent,
    rendererSequence?: number,
    options?: SupervisorEventDispatchOptions,
  ): void => {
    if (rendererSequence !== undefined) {
      config.onSequencedEvent?.(event, rendererSequence, options?.sequenceSpace ?? "ipc");
    }

    // Dev shells (action terminals) never touch the thread stores; the
    // Electron flavor notes their output/exit on the dev terminal store.
    if (config.routeShellEvent && "threadId" in event && event.threadId.startsWith("shell:")) {
      config.routeShellEvent(event);
      return;
    }

    // Feed subscribed agent PTY bytes into the renderer-side scrollback
    // accumulator. Hidden threads stay behind the backend interest filter and
    // restore from the supervisor transcript when their pane mounts again.
    if (config.onThreadOutput && event.type === "thread-output") {
      config.onThreadOutput(event.threadId, event.data);
    } else if (
      config.onThreadOutputCleared &&
      (event.type === "thread-reset" || event.type === "thread-scrollback-resync")
    ) {
      // `thread-reset` (a fresh spawn) clears the thread's accumulated bytes;
      // a loss-range rebuild resyncs it from the supervisor transcript.
      config.onThreadOutputCleared(event.threadId);
    }

    if (RUNTIME_ENVELOPE_TYPES.has(event.type)) {
      enqueueRuntimeBatches(runtimeBatchesFromSupervisorEvent(event), {
        ...(historyContentOmissions(event)
          ? { omittedRuntimeThreadIds: historyContentOmissions(event)! }
          : {}),
        ...(rendererSequence !== undefined ? { rendererSequence } : {}),
        ...(options?.sequenceSpace !== undefined ? { sequenceSpace: options.sequenceSpace } : {}),
      });
      return;
    }

    // Non-runtime event: drain pending runtime events first so the switch
    // below observes the same ordering callers expect from the IPC stream.
    if ("threadId" in event && queue.has(event.threadId)) {
      flushSync(event.threadId);
    }

    switch (event.type) {
      case "thread-state": {
        const oldThread = useAppStore.getState().threads.find((t) => t.id === event.threadId);
        const payload = config.normalizeThreadState ? config.normalizeThreadState(event) : event;
        if (
          ((event.status !== "idle" && event.status !== "launching") ||
            event.forceCloseActiveTurn) &&
          (event.agentKind === undefined || event.agentKind === oldThread?.agentKind)
        ) {
          confirmPendingThreadInput(event.threadId);
        }
        useAppStore.getState().updateThreadRuntime(event.threadId, payload);
        // Once the agent process is gone, native sub-agents that hadn't
        // completed are orphaned — their parent `item.completed` will never
        // arrive — so reconcile to stop the active dock showing them as
        // running. Crossagent runs are supervisor-owned and keep working
        // through parent errors; their rows survive here and end only on the
        // authoritative settle tile (or on force-terminated paths like
        // provider switch). Background agent rows survive an error too: only
        // `inactive` means the session that settles them is gone.
        if (event.status === "inactive" || event.status === "error") {
          useAppStore
            .getState()
            .reconcileStaleSubAgents(
              event.threadId,
              event.status === "inactive" ? { sessionEnded: true } : undefined,
            );
        }
        if (!isThreadTurnActive(event.status)) {
          boundSettledThreadRuntimeWindows([event.threadId]);
        }
        options?.sideEffects?.onThreadState?.({
          threadId: event.threadId,
          status: event.status,
          oldThread,
        });
        return;
      }
      case "thread-follow-up-queue":
        useThreadFollowUpQueueStore.getState().setQueue(event.threadId, event.queue);
        return;
      case "thread-pending-steer":
        useAppStore.getState().setPendingSteer(event.threadId, event.pending);
        return;
      case "thread-reset": {
        queue.discard(event.threadId);
        if (config.recovery.preservesTranscript) queue.block(event.threadId);
        useAppStore.getState().clearThreadRuntimeEvents(event.threadId, {
          keepTranscript: config.recovery.preservesTranscript === true,
        });
        forgetThreadRuntimeWindow(event.threadId);
        useAppStore.getState().clearAllPendingSteer(event.threadId);
        // Drop derived caches even when the recovery retains the loaded rows.
        clearRuntimeItemStoreSelectorCacheForThread(event.threadId);
        options?.sideEffects?.onThreadReset?.(event.threadId);
        if (!runtimeRecoveryInFlight.has(event.threadId)) {
          runtimeRecoveryInFlight.add(event.threadId);
          const resume = createGroupResume([event.threadId]);
          const recovery = config.recovery.recoverFromThreadReset(event.threadId, resume);
          settleRecovery(recovery, [event.threadId], resume, "reset");
        }
        return;
      }
      case "thread-exited":
        useAppStore.getState().markThreadExited(event.threadId);
        useAppStore.getState().reconcileStaleSubAgents(event.threadId, {
          sessionEnded: true,
        });
        useAppStore.getState().clearAllPendingSteer(event.threadId);
        boundSettledThreadRuntimeWindows([event.threadId]);
        options?.sideEffects?.onThreadExited?.({
          threadId: event.threadId,
          exitCode: event.exitCode,
        });
        return;
      default:
        break;
    }

    if (isAgentStatusSupervisorEvent(event)) {
      config.onAgentStatusEvent?.(event);
    }
    if (event.type === "provider-usage") {
      config.onProviderUsage?.(event);
    }
    if (event.type === "provider-usage-all") {
      config.onProviderUsageAll?.(event);
    }
  };

  const installScheduling = (): (() => void) => {
    installReadBarrierListener();
    if (removeSchedulingListeners) return removeSchedulingListeners;
    const reschedule = () => schedulePendingRuntimeEvents(true);
    const unsubscribe = useAppStore.subscribe((state) => state.view, reschedule);
    document.addEventListener("visibilitychange", reschedule);
    removeSchedulingListeners = () => {
      unsubscribe();
      document.removeEventListener("visibilitychange", reschedule);
    };
    return removeSchedulingListeners;
  };

  const clear = (): void => {
    if (textBatchTimer !== null) {
      clearTimeout(textBatchTimer);
      textBatchTimer = null;
    }
    removeReadBarrierListener?.();
    removeReadBarrierListener = null;
    if (runtimeFlushHandle !== null) {
      cancelAnimationFrame(runtimeFlushHandle);
      runtimeFlushHandle = null;
    }
    if (backgroundRuntimeFlushHandle !== null) {
      clearTimeout(backgroundRuntimeFlushHandle);
      backgroundRuntimeFlushHandle = null;
    }
    if (runtimeDrainContinuationHandle !== null) {
      clearTimeout(runtimeDrainContinuationHandle);
      runtimeDrainContinuationHandle = null;
    }
    runtimeDrainContinuationFlush = null;
    removeSchedulingListeners?.();
    removeSchedulingListeners = null;
    queue.clear();
    lastInspection = null;
    runtimeRecoveryInFlight.clear();
    runtimeRecoveryInvalidated.clear();
    recoveryRetries.clear();
    recoveryGeneration += 1;
    pendingContentOmissions.clear();
  };

  /** Each invalidated recovery fails when it settles and retries from there. */
  const invalidateInFlightRecoveries = (): void => {
    for (const threadId of runtimeRecoveryInFlight) runtimeRecoveryInvalidated.add(threadId);
  };

  const installReadBarrierListener = (): void => {
    removeReadBarrierListener ??= subscribeRuntimeHistoryReadCompletion((threadId, sequence) => {
      if (sequence !== undefined) queue.discardThroughSequence(threadId, sequence, "loopback");
      recoverOmittedContent(threadId);
      schedulePendingRuntimeEvents();
    });
  };

  const recoverOmittedContent = (threadId: string): void => {
    const sequence = pendingContentOmissions.get(threadId);
    if (sequence === undefined || runtimeRecoveryInFlight.has(threadId)) return;
    const threads = useAppStore.getState().threads;
    const prefix = appliedHistoryTranscriptSequence(threadId, threads);
    if (prefix === undefined) return;
    if (prefix >= sequence) {
      pendingContentOmissions.delete(threadId);
      return;
    }
    if (isRendererRuntimeInterestWireCovered(threadId)) recoverRuntimeHistory(threadId);
  };

  return {
    arbitration: {
      hasUnsequenced: (threadId) => queue.hasUnsequenced(threadId),
      discardThroughSequence: (threadId, sequence, space) =>
        queue.discardThroughSequence(threadId, sequence, space),
    },
    dispatch,
    enqueueRuntimeBatches,
    flushSync,
    discardQueued: (threadId) => queue.discard(threadId),
    recoverRuntimeHistory,
    noteAuthoritativeBaselines,
    installScheduling,
    clear,
    invalidateInFlightRecoveries,
  };
}
