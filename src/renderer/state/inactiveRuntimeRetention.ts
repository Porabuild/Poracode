import type { AppStoreState } from "./slices/shared";
import type { RuntimeChatItem } from "./slices/runtimeChatItem";
import { estimateCacheValueBytes } from "./browserMetadataCacheProjection";

// Admission estimates of retained UTF-16 content/objects, not private heap or
// native allocations. Active readers are exempt; canonical history stays on the host.
// Pending authorization requests are not evicted and are outside this budget.
export const MAX_CACHED_THREAD_TRANSCRIPTS = 10;
export const MAX_INACTIVE_THREAD_ESTIMATED_BYTES = 16 * 1024 * 1024;
export const MAX_INACTIVE_RUNTIME_ESTIMATED_BYTES = 64 * 1024 * 1024;

// Same weights as `estimateCacheValueBytes`: a JS string costs its UTF-16
// content plus per-string overhead, and every object adds a small base.
const ITEM_BASE_BYTES = 96;
const STRING_OVERHEAD_BYTES = 16;
const THREAD_BASE_BYTES = 16;

/**
 * Payload sizes are memoized by object identity. `item.updated` replaces the
 * payload object, but `content.delta` keeps it, so streaming deltas never
 * re-serialize the same payload.
 */
const payloadByteEstimates = new WeakMap<object, number>();

/** Admission estimate for one item payload; cached per payload object. */
export function estimateRuntimeItemPayloadBytes(payload: unknown): number {
  if (payload === undefined) return 0;
  if (payload === null) return 4;
  switch (typeof payload) {
    case "string":
      return STRING_OVERHEAD_BYTES + payload.length * 2;
    case "number":
      return 8;
    case "boolean":
      return 4;
    case "bigint":
      return 16;
    case "symbol":
    case "function":
      return 8;
    default:
      break;
  }
  const object = payload as object;
  const cached = payloadByteEstimates.get(object);
  if (cached !== undefined) return cached;
  let bytes = 1024;
  try {
    bytes = STRING_OVERHEAD_BYTES + (JSON.stringify(object)?.length ?? 0) * 2;
  } catch {
    bytes = 1024;
  }
  payloadByteEstimates.set(object, bytes);
  return bytes;
}

/** Admission estimate of one canonical chat item, excluding its id entry. */
export function estimateRuntimeChatItemBytes(item: RuntimeChatItem | undefined): number {
  if (!item) return 0;
  let bytes = ITEM_BASE_BYTES + estimateRuntimeItemPayloadBytes(item.payload);
  for (const text of Object.values(item.streams)) {
    bytes += STRING_OVERHEAD_BYTES + text.length * 2;
  }
  return bytes;
}

/** One item plus its slot in the per-thread id index. */
export function estimateRuntimeChatItemEntryBytes(item: RuntimeChatItem | undefined): number {
  if (!item) return 0;
  return STRING_OVERHEAD_BYTES + item.id.length * 2 + estimateRuntimeChatItemBytes(item);
}

/** Absolute item+id bytes for one thread; the reducer tracks this incrementally. */
export function estimateThreadRuntimeItemBytes(
  itemIds: readonly string[] | undefined,
  itemsById: Readonly<Record<string, RuntimeChatItem>> | undefined,
): number {
  let bytes = THREAD_BASE_BYTES;
  if (!itemIds) return bytes;
  for (const id of itemIds) {
    bytes += STRING_OVERHEAD_BYTES + id.length * 2;
    bytes += estimateRuntimeChatItemBytes(itemsById?.[id]);
  }
  return bytes;
}

/**
 * Same map with one thread's live byte total replaced. Keeps the caller's
 * reference when the value is unchanged so selectors do not re-run.
 */
export function withThreadRuntimeBytes(
  bytesByThread: Readonly<Record<string, number>> | undefined,
  threadId: string,
  bytes: number,
): Record<string, number> {
  const current = bytesByThread ?? {};
  if (current[threadId] === bytes) return current as Record<string, number>;
  return { ...current, [threadId]: bytes };
}

/**
 * Reuse the reducer's running byte total. The previous estimator memoized the
 * item map by object identity, but the reducer mutates that map in place, so
 * every in-place item growth went unmeasured and inactive threads were never
 * evicted. The tracked total is updated on every item mutation instead.
 */
export function estimateInactiveThreadRuntimeBytes(state: AppStoreState, threadId: string): number {
  const trackedBytes = state.runtimeBytesByThread?.[threadId];
  return (
    (trackedBytes ??
      estimateThreadRuntimeItemBytes(
        state.runtimeItemIdsByThread[threadId],
        state.runtimeItemsByIdByThread[threadId],
      )) +
    estimateCacheValueBytes(state.runtimeCompletedTurnsByThread[threadId]) +
    estimateCacheValueBytes(state.runtimeContextByThread[threadId]) +
    estimateCacheValueBytes(state.runtimeBackgroundTasksByThread[threadId]) +
    estimateCacheValueBytes(state.runtimeOpenTurnByThread[threadId])
  );
}

/** Oldest inactive windows leave first; current readers never enter this list. */
export function selectInactiveRuntimeEvictions(
  state: AppStoreState,
  inactiveThreadIds: ReadonlySet<string>,
): string[] {
  const sizes = new Map<string, number>();
  let estimatedBytes = 0;
  for (const threadId of inactiveThreadIds) {
    const bytes = estimateInactiveThreadRuntimeBytes(state, threadId);
    sizes.set(threadId, bytes);
    estimatedBytes += bytes;
  }
  const removed: string[] = [];
  let remaining = inactiveThreadIds.size;
  for (const threadId of inactiveThreadIds) {
    if (
      remaining <= MAX_CACHED_THREAD_TRANSCRIPTS &&
      estimatedBytes <= MAX_INACTIVE_RUNTIME_ESTIMATED_BYTES
    )
      break;
    estimatedBytes -= sizes.get(threadId) ?? 0;
    remaining -= 1;
    removed.push(threadId);
  }
  return removed;
}
