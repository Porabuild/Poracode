import { getAsyncDatabaseWrites } from "./asyncWrites";
import type { RuntimeEvent, ThreadContextUsage } from "@/shared/contracts";
import type { PersistedPromptIndex, PersistedRuntimePage } from "@/shared/ipc/schemas";
import { projectSavedCrossagentRoute } from "./runtimeTimelineReads";
import { readDatabaseAsync } from "./asyncReads";
import type { RuntimeItemReadOptions } from "./runtimeItemRead";
import { standaloneRuntimeFixture } from "./runtimeWriteBinding";
import {
  applyRuntimeEvents,
  beginRuntimeFence,
  discardRuntimeWrites,
  flushRuntimeFence,
  hasPendingRuntimeWrites,
  readRuntimeFenceAsync,
  releaseRuntimeFence,
  runNativeSnapshot,
  runtimePersistenceController,
} from "./runtimePersistenceRuntime";
import {
  RuntimePersistenceContaminatedError,
  RuntimePersistenceDegradedError,
  type RuntimeAdmission,
  type RuntimeFenceResult,
} from "./runtimePersistenceTypes";

/**
 * Persisted canonical chat items per thread. Stored as a flat table keyed by
 * (thread_id, item_id); ordered by `position` to preserve insertion order.
 * Mirrors the renderer's `RuntimeChatItem` shape (id, type, state, payload,
 * streams) so the chat UI can hydrate on reopen.
 */
export interface PersistedRuntimeItem {
  id: string;
  type: string;
  state: "started" | "updated" | "completed";
  payload?: unknown;
  streams: Record<string, string>;
  parentItemId?: string | undefined;
}

export interface ThreadRuntimeSummary {
  itemCount: number;
  latestItemId?: string | undefined;
  latestItemType?: string | undefined;
  latestItemState?: PersistedRuntimeItem["state"] | undefined;
  contextUsage?: ThreadContextUsage | undefined;
}

/**
 * Run a cursor-bearing ordered-transcript read behind the asynchronous
 * committed-prefix fence: pin the prefix, commit it in chunks, then read
 * while the fence is held. Throws typed refusals for degraded, contaminated,
 * cancelled, or deadline outcomes so a short
 * transcript is never served as current.
 */
export async function readThreadWithFence<T>(
  threadId: string,
  read: () => T | Promise<T>,
): Promise<T> {
  const token = beginRuntimeFence(threadId);
  const result = await flushRuntimeFence(token);
  if (result.kind !== "committed") throw fenceRefusalError(threadId, result);
  return readRuntimeFenceAsync(token, read);
}

/** Maps a failed fence outcome to the typed read refusal. */
export function fenceRefusalError(
  threadId: string,
  result: Exclude<RuntimeFenceResult, { kind: "committed" }>,
): RuntimePersistenceDegradedError | RuntimePersistenceContaminatedError {
  if (result.kind === "contaminated") {
    return new RuntimePersistenceContaminatedError(
      threadId,
      result.reason,
      result.refusedEvents,
      result.refusedBytes,
      250,
    );
  }
  if (result.kind === "degraded") {
    return new RuntimePersistenceDegradedError(
      threadId,
      0,
      0,
      result.errorClass,
      250,
      result.error,
    );
  }
  return new RuntimePersistenceDegradedError(
    threadId,
    0,
    0,
    "retryable",
    250,
    new Error(
      result.kind === "cancelled"
        ? "Runtime fence was cancelled."
        : "Runtime fence deadline elapsed.",
    ),
  );
}

/**
 * Ordered canonical transcript for a thread. Fenced: the content is exactly
 * the committed prefix at the request's pinned cursor, or a typed refusal.
 */
export function dbGetThreadRuntimeItems(threadId: string): Promise<PersistedRuntimeItem[]> {
  return readThreadWithFence(threadId, () => readDatabaseAsync("runtimeItems", [threadId])).then(
    (items) => items.map(projectSavedCrossagentRoute),
  );
}

/** Request previews need only the open request rows in the committed prefix. */
export function dbGetThreadOpenRequestItems(threadId: string): Promise<PersistedRuntimeItem[]> {
  return readThreadWithFence(threadId, () => readDatabaseAsync("openRequestItems", [threadId]));
}

/** Capture the committed pre-turn position, including buffered prior turns. */
export function dbGetThreadRuntimeItemCursor(threadId: string): Promise<number> {
  return readThreadWithFence(threadId, () => readDatabaseAsync("runtimeCursor", [threadId]));
}

export type { RuntimeItemReadOptions } from "./runtimeItemRead";

/** Fenced single-item read for consumers of newly published runtime references. */
export function dbGetThreadRuntimeItem(
  threadId: string,
  itemId: string,
  options: RuntimeItemReadOptions = {},
): Promise<PersistedRuntimeItem | null> {
  return readThreadWithFence(threadId, () =>
    readDatabaseAsync("runtimeItem", [threadId, itemId, options]),
  );
}

/** Fenced ordered-transcript read for the latest goal even when it precedes the page window. */
export function dbGetLatestThreadGoalItem(threadId: string): Promise<PersistedRuntimeItem | null> {
  return readThreadWithFence(threadId, () => readDatabaseAsync("latestGoal", [threadId]));
}

/**
 * Fenced read of the newest top-level user prompts in transcript order. Only
 * the fields a preview needs are read, by path and truncated in SQL, so the
 * result is bounded by prompt count and a block's body (an inline image) is
 * never copied.
 */
export function dbGetThreadPromptIndex(threadId: string): Promise<PersistedPromptIndex> {
  return readThreadWithFence(threadId, () => readDatabaseAsync("promptIndex", [threadId]));
}

/** Fenced ordered-transcript page. Content is the committed prefix or typed refusal. */
export function dbGetThreadRuntimeItemsPage(
  threadId: string,
  beforePosition: number | undefined,
  limit: number,
  targetTimelineEntryCount?: number,
): Promise<PersistedRuntimePage> {
  return readThreadWithFence(threadId, () =>
    readDatabaseAsync("runtimePage", [threadId, beforePosition, limit, targetTimelineEntryCount]),
  );
}

/** Fenced ordered-transcript page of conversational messages. */
export function dbGetThreadConversationItemsPage(
  threadId: string,
  beforePosition: number | undefined,
  limit: number,
): Promise<PersistedRuntimePage> {
  return readThreadWithFence(threadId, () =>
    readDatabaseAsync("conversationPage", [threadId, beforePosition, limit]),
  );
}

/**
 * Applies the supervisor's canonical runtime events to SQLite through the
 * bounded persistence controller. The controller owns admission, retry, and
 * producer backpressure; the queue coalesces each item's consecutive deltas
 * and writes once per window, so a streaming item costs a few row rewrites per
 * second instead of one per chunk.
 *
 * The returned admission is the accepted/committed boundary: a refusal means
 * the events were NOT accepted into host memory and the caller must treat the
 * producer as backpressured, never as durable.
 */
export function dbApplyThreadRuntimeEvents(
  threadId: string,
  events: readonly RuntimeEvent[],
): RuntimeAdmission {
  if (events.length === 0) {
    return {
      kind: "accepted",
      persistSeq: 0,
      estimatedBytes: 0,
      acceptedEvents: 0,
      refusedEvents: 0,
      refusedBytes: 0,
    };
  }
  return applyRuntimeEvents(threadId, events);
}

/**
 * Bounded asynchronous prefix flush for callers that need accepted runtime
 * events committed before their own follow-up work. There is no synchronous
 * "flush and claim latest" API left: the fence commits the pinned prefix in
 * chunks and refuses typed instead of fabricating a complete result.
 */
export async function dbFlushThreadRuntimeWrites(threadId?: string): Promise<void> {
  const threadIds =
    threadId !== undefined ? [threadId] : runtimePersistenceController.pendingThreadIds();
  for (const pendingThreadId of threadIds) {
    const token = beginRuntimeFence(pendingThreadId);
    const result = await flushRuntimeFence(token);
    if (result.kind !== "committed") {
      throw fenceRefusalError(pendingThreadId, result);
    }
    // This caller commits a prefix without reading behind it, so it owns the
    // release: a held fence would pin the thread until its max-hold timer.
    releaseRuntimeFence(token);
  }
}

export function dbDiscardThreadRuntimeWrites(threadId: string): void {
  discardRuntimeWrites(threadId);
}

export function dbHasPendingThreadRuntimeWrites(threadId?: string): boolean {
  return hasPendingRuntimeWrites(threadId);
}

/** Managed snapshot changes pass through the native rebase gate. */
export async function dbReplaceThreadRuntimeItems(
  threadId: string,
  items: PersistedRuntimeItem[],
): Promise<void> {
  const writer = getAsyncDatabaseWrites();
  if (writer?.required) return runNativeSnapshot(writer, threadId, "replace", { items });
  return standaloneRuntimeFixture().replaceItems(threadId, items);
}
export async function dbClearThreadRuntimeItems(threadId: string): Promise<void> {
  const writer = getAsyncDatabaseWrites();
  if (writer?.required) return runNativeSnapshot(writer, threadId, "delete", { items: [] });
  return standaloneRuntimeFixture().clear(threadId);
}
export async function dbReplaceThreadRuntimeSnapshot(
  threadId: string,
  items: PersistedRuntimeItem[],
  turns: PersistedCompletedTurn[],
  contextUsage: ThreadContextUsage | null | undefined,
): Promise<void> {
  const writer = getAsyncDatabaseWrites();
  if (writer?.required)
    return runNativeSnapshot(writer, threadId, "replace", { items, turns, contextUsage });
  return standaloneRuntimeFixture().replaceSnapshot(threadId, items, turns, contextUsage);
}
/**
 * Frozen per-turn timing window. One row per completed turn (first user
 * input → thread settles back to idle). Mirrors the renderer's
 * `CompletedTurnRecord` shape.
 */
export interface PersistedCompletedTurn {
  startedAt: string;
  endedAt: string;
  anchorItemId: string | null;
}
