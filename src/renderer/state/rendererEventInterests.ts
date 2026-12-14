import { noteHistoryDeliveryGap } from "./historyResumeRegistry";
import { MAX_CACHED_THREAD_TRANSCRIPTS } from "./inactiveRuntimeRetention";
import { isProjectedRemoteEntityId } from "./remoteProjection";

export type RendererEventInterestKind = "terminal" | "runtime";

/**
 * The renderer's retained live-event interests: the single source of truth for
 * "which threads does this window currently need live content for", whichever
 * host owns each thread.
 *
 * Each host's socket is a wire consumer: it reads
 * {@link snapshotRendererEventInterests}, selects the threads its host owns for
 * its `threadItemInterests`, subscribes to changes with
 * {@link subscribeRendererEventInterests}, and reports what it carries through
 * {@link noteRendererEventInterestWireCoverage}.
 */
export interface RendererEventInterestSnapshot {
  /** Terminal watches, sorted. Terminal delivery is `terminal-watch`-scoped,
   * never item interests — consumers must not fold these into the wire array. */
  readonly terminalThreadIds: readonly string[];
  /**
   * Runtime thread ids ordered most-recently-retained-first. When a bounded
   * wire consumer must drop ids, the newest (focused/opened) panes win and a
   * dropped-but-still-retained pane recovers on its next visibility change.
   */
  readonly runtimeThreadIds: readonly string[];
}

export interface RendererEventInterestLease {
  /** Resolves once every local subscriber (the managed socket intake) applied
   * the snapshot that carries this interest. A retain that cannot change the
   * published snapshot resolves against the already-applied one, so `ready`
   * never resolves ahead of wire membership. */
  readonly ready: Promise<void>;
  /**
   * True when this stream stayed subscribed through a view hand-off AND the
   * managed wire currently carries it. The wire consumer reports its bounded
   * applied set through {@link noteRendererEventInterestWireCoverage}; a
   * retained runtime thread the wire cap dropped is NOT continuously covered,
   * so consumers that would otherwise trust a local accumulator must take an
   * authoritative baseline instead.
   */
  readonly continuous: boolean;
  release(): void;
}

const RELEASE_GRACE_MS = 250;
/**
 * Bounded data-only wire-interest LRU for recently visited hydrated threads.
 * Cover the inactive transcript cache so revisits need no history request.
 * Byte-budget eviction drops the corresponding interest early, and actual
 * socket coverage still decides whether the transcript is continuous.
 */
export const MAX_RECENT_RUNTIME_WIRE_INTERESTS = MAX_CACHED_THREAD_TRANSCRIPTS;
const recentRuntimeWireLru = new Set<string>();
const counts: Record<RendererEventInterestKind, Map<string, number>> = {
  terminal: new Map(),
  runtime: new Map(),
};
const pendingReleases: Record<
  RendererEventInterestKind,
  Map<string, ReturnType<typeof setTimeout>>
> = {
  terminal: new Map(),
  runtime: new Map(),
};
const subscribers = new Set<(snapshot: RendererEventInterestSnapshot) => void>();

/**
 * The runtime ids each host socket currently carries, as reported by its wire
 * consumer and keyed by wire. A wire with no entry carries nothing (never
 * established, down, or being torn down); a retained runtime thread no wire
 * carries is not covered.
 */
const wireCoveredRuntimeIds = new Map<string, ReadonlySet<string>>();
/** The desktop's own managed host socket. */
export const MANAGED_EVENT_INTEREST_WIRE = "managed";

interface PublishWaiter {
  revision: number;
  resolve(): void;
}

let desiredRevision = 0;
let publishScheduled = false;
let publishInFlight = false;
let latestPublish = Promise.resolve();
const publishWaiters: PublishWaiter[] = [];
/** The last snapshot handed to subscribers. A publish that cannot change it
 * (for example a re-retain that is already the most recent id) must not
 * notify — that would turn coalescing and React remounts into rebuild churn. */
let lastNotifiedSnapshot: RendererEventInterestSnapshot | null = null;

function currentThreadIds(kind: RendererEventInterestKind): string[] {
  return [...counts[kind].keys()].sort();
}

function lastRetainedId(kind: RendererEventInterestKind): string | undefined {
  let last: string | undefined;
  for (const threadId of counts[kind].keys()) last = threadId;
  return last;
}

function sameThreadIdList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((threadId, index) => threadId === right[index]);
}

function sameSnapshot(
  left: RendererEventInterestSnapshot,
  right: RendererEventInterestSnapshot,
): boolean {
  return (
    sameThreadIdList(left.terminalThreadIds, right.terminalThreadIds) &&
    sameThreadIdList(left.runtimeThreadIds, right.runtimeThreadIds)
  );
}

/**
 * Diagnostics are loaded lazily: this module is imported by the host-transport
 * barrel (`preloadIpcTransport` rebuild reads its snapshot), so a static
 * `sentry` import would close the `bridge → clientRuntime → hostTransport →
 * preloadIpcTransport → here` cycle at module-evaluation time (A1/A2 cycle
 * note). Failure reporting is best-effort and must never rethrow.
 */
function reportSubscriberFailure(error: unknown): void {
  console.error("[renderer] live-event interest subscriber failed:", error);
  void import("@/renderer/diagnostics/sentry")
    .then(({ captureRendererException }) => {
      captureRendererException(error, { featureArea: "live-event-routing" });
    })
    .catch(() => undefined);
}

/** Insertion order is recency order: a thread that becomes retained (or is
 * re-retained during the release grace) moves to the end. */
function markRetained(kind: RendererEventInterestKind, threadId: string, count: number): void {
  const entries = counts[kind];
  entries.delete(threadId);
  entries.set(threadId, count);
}

function buildSubscriberSnapshot(): RendererEventInterestSnapshot {
  const activeRuntimeIds = [...counts.runtime.keys()].reverse();
  if (recentRuntimeWireLru.size === 0) {
    return {
      terminalThreadIds: currentThreadIds("terminal"),
      runtimeThreadIds: activeRuntimeIds,
    };
  }
  const activeSet = new Set(activeRuntimeIds);
  const recentIds = [...recentRuntimeWireLru].reverse().filter((id) => !activeSet.has(id));
  return {
    terminalThreadIds: currentThreadIds("terminal"),
    runtimeThreadIds: [...activeRuntimeIds, ...recentIds],
  };
}

/**
 * Pin a recently visited hydrated thread in the bounded data-only wire-interest
 * LRU so revisiting it keeps `continuous === true` without an HTTP snapshot read.
 */
export function rememberRecentRuntimeWireInterest(threadId: string): void {
  recentRuntimeWireLru.delete(threadId);
  recentRuntimeWireLru.add(threadId);
  while (recentRuntimeWireLru.size > MAX_RECENT_RUNTIME_WIRE_INTERESTS) {
    const oldest = recentRuntimeWireLru.values().next().value;
    if (oldest === undefined) break;
    recentRuntimeWireLru.delete(oldest);
  }
  void publishInterests();
}

/** Drop a thread from the recent wire-interest LRU when its cached transcript is evicted/closed. */
export function forgetRecentRuntimeWireInterest(threadId: string): void {
  if (!recentRuntimeWireLru.delete(threadId)) return;
  void publishInterests(true);
}

function publishInterests(deferToNextTask = false): Promise<void> {
  const revision = ++desiredRevision;
  latestPublish = new Promise<void>((resolve) => {
    publishWaiters.push({ revision, resolve });
  });
  schedulePublish(deferToNextTask);
  return latestPublish;
}

function schedulePublish(deferToNextTask = false): void {
  if (publishScheduled || publishInFlight) return;
  publishScheduled = true;
  const flush = () => void flushPublish();
  if (deferToNextTask) setTimeout(flush, 0);
  else queueMicrotask(flush);
}

async function flushPublish(): Promise<void> {
  publishScheduled = false;
  if (publishInFlight) return;
  publishInFlight = true;
  const revision = desiredRevision;
  // Apply to local subscribers (the managed loopback socket) synchronously, so
  // an interest lease's `ready` implies the socket already carries this
  // snapshot — never the other way around. There is no IPC publish after A2.
  const subscriberSnapshot = buildSubscriberSnapshot();
  if (lastNotifiedSnapshot === null || !sameSnapshot(subscriberSnapshot, lastNotifiedSnapshot)) {
    lastNotifiedSnapshot = subscriberSnapshot;
    for (const subscriber of [...subscribers]) {
      try {
        subscriber(subscriberSnapshot);
      } catch (error) {
        reportSubscriberFailure(error);
      }
    }
  }
  publishInFlight = false;
  for (let index = publishWaiters.length - 1; index >= 0; index -= 1) {
    const waiter = publishWaiters[index];
    if (!waiter || waiter.revision > revision) continue;
    publishWaiters.splice(index, 1);
    waiter.resolve();
  }
  if (desiredRevision > revision) schedulePublish();
}

/** True for a thread the desktop's own managed host owns (an unprojected id). */
export function isManagedHostEventInterest(threadId: string): boolean {
  return !isProjectedRemoteEntityId(threadId, "thread");
}

/**
 * The current retained interests, readable without publishing. `runtimeThreadIds`
 * is priority-ordered (most recently retained first); the wire consumer applies
 * its own bounded selection. Terminal ids are for terminal-watch consumers only.
 */
export function snapshotRendererEventInterests(): RendererEventInterestSnapshot {
  return buildSubscriberSnapshot();
}

/**
 * Notified synchronously whenever the retained set actually changes (coalesced
 * per publish; a publish that cannot change the published snapshot does not
 * notify). Returns the unsubscribe.
 */
export function subscribeRendererEventInterests(
  listener: (snapshot: RendererEventInterestSnapshot) => void,
): () => void {
  subscribers.add(listener);
  return () => subscribers.delete(listener);
}

/**
 * A host socket reports the bounded runtime ids it currently carries. `null`
 * means that wire carries nothing (down, disposed, or never opened). This is
 * the only input to the runtime half of
 * {@link RendererEventInterestLease.continuous}; the registry itself stays
 * unaware of each wire's capacity.
 */
export function noteRendererEventInterestWireCoverage(
  threadIds: readonly string[] | null,
  wire: string = MANAGED_EVENT_INTEREST_WIRE,
): void {
  const next = threadIds === null ? null : new Set(threadIds);
  for (const threadId of wireCoveredRuntimeIds.get(wire) ?? []) {
    if (!next?.has(threadId)) noteHistoryDeliveryGap(threadId);
  }
  if (next) wireCoveredRuntimeIds.set(wire, next);
  else wireCoveredRuntimeIds.delete(wire);
}

export function isRendererRuntimeInterestWireCovered(threadId: string): boolean {
  for (const covered of wireCoveredRuntimeIds.values()) if (covered.has(threadId)) return true;
  return false;
}

function isContinuouslyCovered(kind: RendererEventInterestKind, threadId: string): boolean {
  if (kind === "terminal") {
    // Terminal delivery is `terminal-watch`-scoped on the same socket and is
    // not subject to the item-interest cap; the terminal feed owns its own
    // gap/resync semantics.
    return true;
  }
  return isRendererRuntimeInterestWireCovered(threadId);
}

/**
 * Retains one local high-volume event stream. Ref-counting covers overlapping
 * views/listeners, while the short release grace avoids unsubscribe/resubscribe
 * gaps during React remounts and pane hand-offs.
 *
 * Recency is wire priority: every retain moves the id to the most-recent end,
 * so a retain that moves an id can change which ids a bounded wire consumer
 * keeps (for example re-admitting a previously cap-dropped thread). Such
 * retains publish even when the id was already retained, and their `ready`
 * resolves only after the new snapshot reached subscribers — otherwise `ready`
 * would claim membership the wire never received. A retain that leaves the
 * published snapshot unchanged (already the most recent id) does not publish
 * and resolves `ready` against the already-applied snapshot.
 */
export function retainRendererEventInterest(
  kind: RendererEventInterestKind,
  threadId: string,
): RendererEventInterestLease {
  const entries = counts[kind];
  const releaseTimers = pendingReleases[kind];
  const pendingRelease = releaseTimers.get(threadId);
  const handOffContinuous =
    pendingRelease !== undefined ||
    (entries.get(threadId) ?? 0) > 0 ||
    (kind === "runtime" && recentRuntimeWireLru.has(threadId));
  const alreadyMostRecent = lastRetainedId(kind) === threadId;
  // An active reader has its own interest. Its final release returns the
  // hydrated transcript to the inactive budget.
  if (kind === "runtime") recentRuntimeWireLru.delete(threadId);
  if (pendingRelease !== undefined) {
    clearTimeout(pendingRelease);
    releaseTimers.delete(threadId);
    markRetained(kind, threadId, 1);
    if (!alreadyMostRecent) void publishInterests();
  } else {
    const previous = entries.get(threadId) ?? 0;
    markRetained(kind, threadId, previous + 1);
    if (previous === 0 || !alreadyMostRecent) void publishInterests();
  }

  // Captured after the publish above: when this retain changed the snapshot,
  // `ready` is the promise of exactly that publish.
  const ready = latestPublish;
  let released = false;
  const lease: RendererEventInterestLease = {
    ready,
    get continuous() {
      return handOffContinuous && isContinuouslyCovered(kind, threadId);
    },
    release: () => {
      if (released) return;
      released = true;
      const current = entries.get(threadId);
      if (current === undefined) return;
      if (current > 1) {
        entries.set(threadId, current - 1);
        return;
      }
      entries.set(threadId, 0);
      const timer = setTimeout(() => {
        releaseTimers.delete(threadId);
        if (entries.get(threadId) !== 0) return;
        entries.delete(threadId);
        void publishInterests(true);
      }, RELEASE_GRACE_MS);
      releaseTimers.set(threadId, timer);
    },
  };
  return lease;
}

/** Test seam: clear retained state, coverage and subscribers between cases. */
export function __resetRendererEventInterestsForTest(): void {
  for (const kind of ["terminal", "runtime"] as const) {
    for (const timer of pendingReleases[kind].values()) clearTimeout(timer);
    pendingReleases[kind].clear();
    counts[kind].clear();
  }
  recentRuntimeWireLru.clear();
  subscribers.clear();
  wireCoveredRuntimeIds.clear();
  lastNotifiedSnapshot = null;
  publishWaiters.splice(0);
  desiredRevision = 0;
  publishScheduled = false;
  publishInFlight = false;
  latestPublish = Promise.resolve();
}
