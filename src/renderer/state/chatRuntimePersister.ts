import type { PersistedRuntimeItem } from "@/shared/ipc";
import type { RemoteBoundedThreadHistoryPage } from "@/shared/remote/client";
import { captureRendererException } from "../diagnostics/sentry";
import { clearRuntimeItemStoreSelectorCacheForThread } from "../components/thread/ChatPane/chatPaneSelectors";
import { readBridge } from "../bridge";
import { hasClientCapability, isBrowserClientRuntime } from "../clientRuntime";
import { cacheBrowserThreadRuntimePage } from "../browser/offlineThreadCache";
import {
  browserRuntimeHydrationResults,
  readBrowserRuntimeHydrationCache,
} from "../browser/runtimeHydrationCache";
import {
  readThreadHistoryNotice,
  recordThreadHistoryNoticeRead,
} from "./remote/historyNoticeStore";
import { useAppStore } from "./appStore";
import { isHistoryReadBeforeHostCreation } from "./remoteLaunchHistory";
import { forgetHistoryResume } from "./historyResumeRegistry";
import { toRuntimeChatItem, type CompletedTurnRecord } from "./slices/runtimeEventSlice";

import {
  boundThreadRuntimeWindows,
  forgetThreadWindowLedger as forgetWindowLedger,
  hasPinnedLiveRuntimeWindow,
  markRuntimeItemsPaged,
  MAX_CACHED_COMPLETED_TURN_RECORDS,
  setRuntimeWindowPaging,
} from "./runtimeWindowRetention";
import { forgetThreadHistoryIndex } from "./threadHistoryIndexStore";
import {
  isRuntimeHistoryAnchor,
  isRuntimeHistoryBoundaryCurrent,
  notifyRuntimeHistoryBoundaryChanged,
  observeRuntimeHistoryGoalEra,
  runtimeHistoryBoundary,
  type RuntimeHistoryBoundary,
} from "./runtimeHistoryBoundary";
import { readRuntimeWindowPage, runtimeWindowPageCursor } from "./runtimeHistoryPaging";
import { compactRuntimeItemsForHydration } from "./runtimeHistoryCompaction";
import { alignRuntimeHistoryControl } from "./runtimeHistoryControlAlignment";
import {
  estimateInactiveThreadRuntimeBytes,
  MAX_INACTIVE_THREAD_ESTIMATED_BYTES,
  selectInactiveRuntimeEvictions,
} from "./inactiveRuntimeRetention";
import {
  forgetRecentRuntimeWireInterest,
  rememberRecentRuntimeWireInterest,
} from "./rendererEventInterests";

export { compactRuntimeItemsForHydration } from "./runtimeHistoryCompaction";

const RUNTIME_PAGE_SCAN_SIZE = 500;
const RUNTIME_TIMELINE_PAGE_SIZE = 40;
const MAX_CACHED_THREAD_RUNTIME_ITEMS = 5_000;
const hydratedThreadRuntimeIds = new Set<string>();
interface RuntimeHydrationOptions {
  readonly beforeInstall?: () => boolean;
  readonly historyPage?: RemoteBoundedThreadHistoryPage;
}
interface RuntimeHydrationRequest {
  readonly controller: AbortController;
  /** An authoritative reducer recovery owns the read beyond any pane lease. */
  readonly beforeInstall?: () => boolean;
  readonly historyPage?: RemoteBoundedThreadHistoryPage;
}
const pendingThreadRuntimeHydrations = new Map<
  string,
  RuntimeHydrationRequest & { readonly promise: Promise<boolean> }
>();
const pendingOlderRuntimePages = new Map<
  string,
  { readonly controller: AbortController; readonly promise: Promise<boolean> }
>();
const pendingControlAlignments = new Map<
  string,
  { generation: object; controller: AbortController; promise: Promise<boolean> }
>();
const retainedThreadRuntimeCounts = new Map<string, number>();
const inactiveThreadRuntimeLru = new Set<string>();
export function forgetThreadRuntimeWindow(threadId: string): void {
  forgetHistoryResume(threadId);
  cancelPendingOlderRuntimePage(threadId);
  cancelPendingControlAlignment(threadId);
  forgetWindowLedger(threadId);
}

export function boundVisibleThreadRuntimeWindows(threadIds: readonly string[]): void {
  for (const threadId of threadIds) {
    if (!useAppStore.getState().runtimeItemIdsByThread[threadId]) {
      forgetThreadRuntimeWindow(threadId);
    }
  }
  boundThreadRuntimeWindows(threadIds);
}

export function boundSettledThreadRuntimeWindows(threadIds: readonly string[]): void {
  for (const threadId of threadIds) {
    if (hydratedThreadRuntimeIds.has(threadId)) hostHistoryCacheRefresher?.(threadId);
  }
  const pinnedThreadIds = threadIds.filter((threadId) => hasPinnedLiveRuntimeWindow(threadId));
  if (pinnedThreadIds.length > 0) {
    boundVisibleThreadRuntimeWindows(pinnedThreadIds);
  }
}

/**
 * Reconcile options for DB hydration paths. Against the local backend the
 * same-build host settles orphaned Crossagent rows itself at boot and on
 * every supervisor reset, so a running Crossagent row in that database is a
 * live run of the currently attached supervisor — terminating it at
 * hydration is exactly the false "Failed" the reconcile exists to prevent,
 * so such rows are preserved outright. Non-local sources (remote hosts,
 * which may predate the sweep) keep the terminate-and-self-heal behavior:
 * an orphaned row there is settled by nothing, and a live one recovers on
 * its next progress frame.
 */
function hydrationReconcileOptions(threadId: string): {
  preserveObservedLive: true;
  preserveCrossagent?: boolean;
  sessionEnded?: true;
} {
  return {
    ...(hasClientCapability("localBackend")
      ? { preserveObservedLive: true, preserveCrossagent: true }
      : { preserveObservedLive: true }),
    // `inactive` is the persisted status of a thread whose session is gone
    // (closed, exited). It can no longer settle the background agent rows it
    // held, so a copy read back from storage is an orphan after all.
    ...(useAppStore.getState().threads.find((thread) => thread.id === threadId)?.status ===
    "inactive"
      ? { sessionEnded: true as const }
      : {}),
  };
}

/**
 * Seed the older-page cursor when a remote thread snapshot supplies its tail.
 * A remote snapshot is already the thread's authoritative hydration, so mark
 * it hydrated before ChatPane mounts; otherwise the PWA bridge's intentional
 * empty initial-DB response would overwrite this cursor with `null`.
 *
 * Preserve a cursor that has already moved farther back only when the caller
 * confirms the refreshed tail overlaps the transcript currently in memory.
 * A disjoint authoritative tail replaced that transcript, so its cursor must
 * replace the old one as well or pagination skips the missing middle pages.
 */
export function seedOlderThreadRuntimeItemsCursor(
  threadId: string,
  cursor: number | null,
  options: {
    readonly preserveExistingCursor?: boolean;
    readonly sparseControlIds?: ReadonlySet<string>;
    readonly obsoleteGoalId?: string | null;
    readonly unlocatedControl?: RuntimeHistoryBoundary["unlocatedControl"];
    /** The pending hydration performing this install; it is not superseded by it. */
    readonly installingSignal?: AbortSignal;
  } = {},
): void {
  cancelPendingOlderRuntimePage(threadId);
  if (pendingThreadRuntimeHydrations.get(threadId)?.controller.signal !== options.installingSignal)
    cancelPendingThreadRuntimeHydration(threadId);
  const boundary = runtimeHistoryBoundary(threadId);
  const currentCursor = boundary.cursor;
  // A fresh installation always fences pending reads, even when the older
  // prefix and its cursor were proven preserved. Page protections survive it.
  boundary.generation = {};
  forgetThreadHistoryIndex(threadId);
  boundary.scan = null;
  if (options.preserveExistingCursor !== true) boundary.needsRebase = false;
  if (options.sparseControlIds) boundary.sparseControlIds = new Set(options.sparseControlIds);
  else if (options.preserveExistingCursor !== true) boundary.sparseControlIds.clear();
  if (options.obsoleteGoalId !== undefined) boundary.obsoleteGoalId = options.obsoleteGoalId;
  else if (options.preserveExistingCursor !== true) boundary.obsoleteGoalId = null;
  boundary.unlocatedControl = options.unlocatedControl ?? null;
  hydratedThreadRuntimeIds.add(threadId);
  boundary.cursor =
    options.preserveExistingCursor !== true || currentCursor === undefined || cursor === null
      ? cursor
      : currentCursor === null
        ? null
        : Math.min(currentCursor, cursor);
  notifyRuntimeHistoryBoundaryChanged();
}

export function hasHydratedThreadRuntimeItems(threadId: string): boolean {
  return hydratedThreadRuntimeIds.has(threadId);
}

/**
 * Optional older-history continuation for threads whose transcript is not fed
 * by the local DB (remote/pairing surfaces register one). Invoked alongside
 * the local older-items load, so reaching the top of a remote transcript also
 * continues any non-item older level (B4 `ct1.` completed turns).
 */
export type OlderThreadHistoryContinuation = (threadId: string) => Promise<boolean> | boolean;

let olderThreadHistoryContinuation: OlderThreadHistoryContinuation | null = null;

export function setOlderThreadHistoryContinuation(
  continuation: OlderThreadHistoryContinuation | null,
): void {
  olderThreadHistoryContinuation = continuation;
}

/**
 * Optional invalidation for a thread's non-item older-history continuation
 * (remote/pairing surfaces register one). Called when the local timeline is
 * reset or evicted so a continuation cursor into the replaced transcript
 * cannot survive and append stale older history.
 */
export type OlderThreadHistoryInvalidation = (threadId: string) => void;

/** How one host history read ended. */
export type HostThreadHistoryReadOutcome =
  | { readonly kind: "installed" }
  /** The host has no such thread: nothing persisted to lose. */
  | { readonly kind: "absent"; readonly error: unknown }
  | { readonly kind: "failed"; readonly error: unknown }
  /** The host connection changed during the read; the new one re-reads. */
  | { readonly kind: "stale" }
  /** The host is not connected; its connection re-reads retained threads. */
  | { readonly kind: "offline"; readonly error: unknown };

/**
 * Reads and installs a host-owned thread's authoritative history tail
 * (registered by the host history module). Returns undefined for a thread no
 * host owns.
 */
export type HostThreadHistoryReader = (
  threadId: string,
  signal: AbortSignal,
  request: {
    readonly page?: RemoteBoundedThreadHistoryPage;
    readonly beforeInstall?: () => boolean;
  },
) => Promise<HostThreadHistoryReadOutcome> | undefined;

let hostThreadHistoryReader: HostThreadHistoryReader | null = null;
let hostHistoryCacheRefresher: ((threadId: string) => void) | null = null;

export function setHostHistoryCacheRefresher(refresh: (threadId: string) => void): void {
  hostHistoryCacheRefresher = refresh;
}

export function setHostThreadHistoryReader(reader: HostThreadHistoryReader | null): void {
  hostThreadHistoryReader = reader;
}

/** One older runtime-items page of a thread, before `beforePosition`. */
export interface RuntimeItemsPageInput {
  readonly threadId: string;
  readonly beforePosition: number;
  readonly limit: number;
  readonly targetTimelineEntryCount: number;
  readonly signal?: AbortSignal;
}

/**
 * Reads an older page of a host-owned thread through its host (registered by
 * the host history module). Returns undefined for a thread no host owns.
 */
export type HostOlderRuntimePageReader = (
  input: RuntimeItemsPageInput,
) =>
  | Promise<
      { readonly items: PersistedRuntimeItem[]; readonly nextCursor: number | null } | undefined
    >
  | undefined;

let hostOlderRuntimePageReader: HostOlderRuntimePageReader | null = null;

export function setHostOlderRuntimePageReader(reader: HostOlderRuntimePageReader | null): void {
  hostOlderRuntimePageReader = reader;
}

let olderThreadHistoryInvalidation: OlderThreadHistoryInvalidation | null = null;

export function setOlderThreadHistoryInvalidation(
  invalidation: OlderThreadHistoryInvalidation | null,
): void {
  olderThreadHistoryInvalidation = invalidation;
}

export function retainThreadRuntimeItems(threadId: string): void {
  retainedThreadRuntimeCounts.set(threadId, (retainedThreadRuntimeCounts.get(threadId) ?? 0) + 1);
  inactiveThreadRuntimeLru.delete(threadId);
}

export function releaseThreadRuntimeItems(threadId: string): void {
  const nextCount = (retainedThreadRuntimeCounts.get(threadId) ?? 1) - 1;
  if (nextCount > 0) {
    retainedThreadRuntimeCounts.set(threadId, nextCount);
    return;
  }
  retainedThreadRuntimeCounts.delete(threadId);
  // A reducer recovery must replace the retained snapshot before its queued
  // deltas resume, even if all panes close during the read. Its beforeInstall
  // callback owns that replacement; ordinary pane hydration has no such owner.
  if (!pendingThreadRuntimeHydrations.get(threadId)?.beforeInstall) {
    cancelPendingThreadRuntimeHydration(threadId);
    if (useAppStore.getState().runtimeHydrationStatus[threadId] === "pending")
      useAppStore.getState().setRuntimeHydrationStatus(threadId, null);
  }
  cancelPendingOlderRuntimePage(threadId);
  cancelPendingControlAlignment(threadId);
  inactiveThreadRuntimeLru.delete(threadId);
  inactiveThreadRuntimeLru.add(threadId);
  if (hydratedThreadRuntimeIds.has(threadId)) {
    hostHistoryCacheRefresher?.(threadId);
    rememberRecentRuntimeWireInterest(threadId);
  }
  evictOversizedInactiveThreadRuntimeItems([threadId]);
}

export type BeforeHistoryPrepend = (signal: AbortSignal) => void | Promise<void>;

export async function loadOlderThreadRuntimeItems(
  threadId: string,
  beforePrepend?: BeforeHistoryPrepend,
): Promise<boolean> {
  if (
    runtimeHistoryBoundary(threadId).unlocatedControl &&
    !(await alignThreadRuntimeHistoryControl(threadId))
  )
    return false;
  // A registered continuation may extend a different older-history level
  // (remote completed turns) even when this thread has no older item cursor.
  const historyContinuation = olderThreadHistoryContinuation;
  if (historyContinuation) {
    void Promise.resolve(historyContinuation(threadId)).catch(() => false);
  }
  const cursor = runtimeWindowPageCursor(threadId);
  if (cursor === undefined || cursor === null) return false;
  const pending = pendingOlderRuntimePages.get(threadId);
  if (pending && !pending.controller.signal.aborted) return pending.promise;

  const request = { controller: new AbortController(), promise: Promise.resolve(false) };
  const boundary = runtimeHistoryBoundary(threadId);
  const generation = boundary.generation;
  const initialIds = useAppStore.getState().runtimeItemIdsByThread[threadId];
  const initialTail = initialIds?.at(-1);
  // A truncate can retain the oldest boundary but remove the tail. Observe
  // that removal synchronously, so a later append cannot mask invalidation.
  const unsubscribe = useAppStore.subscribe((state) => {
    if (initialTail && !state.runtimeItemsByIdByThread[threadId]?.[initialTail]) {
      request.controller.abort();
    }
  });
  const isCurrent = () =>
    !request.controller.signal.aborted &&
    hydratedThreadRuntimeIds.has(threadId) &&
    isRuntimeHistoryBoundaryCurrent(threadId, boundary, generation);
  setRuntimeWindowPaging(threadId, true);
  const load = (async () => {
    while (isCurrent()) {
      const result = await readRuntimeWindowPage(
        threadId,
        (position) =>
          readThreadRuntimeItemsOlderPage(threadId, position, request.controller.signal),
        isCurrent,
        isBrowserClientRuntime()
          ? (page, beforePosition, boundaryItemId) => {
              // Persist the raw accepted page, including its rebase anchor,
              // before UI slicing/compaction. Persistence never delays paint.
              void cacheBrowserThreadRuntimePage(
                threadId,
                {
                  beforePosition,
                  nextCursor: page.nextCursor,
                  items: page.items,
                  ...(boundaryItemId ? { boundaryItemId } : {}),
                },
                isCurrent,
              );
            }
          : undefined,
      );
      if (!isCurrent() || result.kind === "unavailable") return false;
      if (result.kind === "page") {
        const viewportReady = beforePrepend?.(request.controller.signal);
        if (viewportReady) {
          await viewportReady;
          if (!isCurrent()) return false;
        }
        const { page } = result;
        // Resolve control overlap BEFORE compaction. The generic ordered splice
        // reuses existing objects, including goals updated during this read.
        const items = compactRuntimeItemsForHydration(page.items.map(toRuntimeChatItem));
        const existing = useAppStore.getState().runtimeItemsByIdByThread[threadId];
        const addedVisibleItems = items.filter(
          (item) => item.type !== "goal" && item.type !== "plan" && !existing?.[item.id],
        );
        const sparseControls = new Set(boundary.sparseControlIds);
        for (const item of page.items) boundary.sparseControlIds.delete(item.id);
        boundary.cursor = page.nextCursor;
        boundary.needsRebase = false;
        boundary.scan = null;
        useAppStore.getState().prependThreadRuntimeItems(threadId, items, sparseControls);
        useAppStore
          .getState()
          .reconcileStaleSubAgents(threadId, hydrationReconcileOptions(threadId));
        const state = useAppStore.getState();
        observeRuntimeHistoryGoalEra(
          boundary,
          state.runtimeItemIdsByThread[threadId] ?? [],
          state.runtimeItemsByIdByThread[threadId] ?? {},
        );
        markRuntimeItemsPaged(threadId, addedVisibleItems);
        evictOversizedInactiveThreadRuntimeItems([threadId]);
        if (addedVisibleItems.length > 0) return true;
        if (page.nextCursor === null) return false;
      }
      // Batch exhaustion and fully filtered pages are progress, not "no more".
      // Keep the same pending request and yield a task before reading again.
      // Strictly decreasing canonical cursors and generation checks fence it.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    return false;
  })().catch((error: unknown) => {
    if (request.controller.signal.aborted) return false;
    console.warn("[chat] failed to load older runtime items for thread %s", threadId, error);
    captureRendererException(error, { featureArea: "runtime-persistence" });
    return false;
  });
  request.promise = load;
  pendingOlderRuntimePages.set(threadId, request);
  try {
    return await load;
  } finally {
    unsubscribe();
    if (pendingOlderRuntimePages.get(threadId) === request) {
      pendingOlderRuntimePages.delete(threadId);
      releaseRuntimeWindowPagingIfIdle(threadId);
    }
  }
}

/**
 * Host-reader-first older page read shared by transcript paging and the
 * history index walk; does not touch boundary or store state.
 */
export async function readThreadRuntimeItemsOlderPage(
  threadId: string,
  beforePosition: number,
  signal?: AbortSignal,
  options?: { targetTimelineEntryCount?: number },
) {
  signal?.throwIfAborted();
  const input = {
    threadId,
    beforePosition,
    limit: RUNTIME_PAGE_SCAN_SIZE,
    targetTimelineEntryCount: options?.targetTimelineEntryCount ?? RUNTIME_TIMELINE_PAGE_SIZE,
  };
  const hostPage = hostOlderRuntimePageReader?.({ ...input, ...(signal ? { signal } : {}) });
  if (hostPage) return hostPage;
  const page = await readBridge().dbGetThreadRuntimeItemsPage(input);
  signal?.throwIfAborted();
  return page;
}

/** Resolve only unfamiliar snapshot controls; ordinary streaming never calls I/O. */
export async function alignThreadRuntimeHistoryControl(threadId: string): Promise<boolean> {
  const boundary = runtimeHistoryBoundary(threadId);
  if (!boundary.unlocatedControl) return true;
  const pending = pendingControlAlignments.get(threadId);
  if (pending?.generation === boundary.generation && !pending.controller.signal.aborted)
    return pending.promise;
  pending?.controller.abort();
  const request = {
    generation: boundary.generation,
    controller: new AbortController(),
    promise: Promise.resolve(false),
  };
  setRuntimeWindowPaging(threadId, true);
  request.promise = alignRuntimeHistoryControl(threadId, (cursor) =>
    readThreadRuntimeItemsOlderPage(threadId, cursor, request.controller.signal),
  ).catch((error: unknown) => {
    if (request.controller.signal.aborted) return false;
    console.warn("[chat] failed to locate runtime control for thread %s", threadId, error);
    captureRendererException(error, { featureArea: "runtime-persistence" });
    return false;
  });
  pendingControlAlignments.set(threadId, request);
  try {
    return await request.promise;
  } finally {
    if (pendingControlAlignments.get(threadId) === request) {
      pendingControlAlignments.delete(threadId);
      releaseRuntimeWindowPagingIfIdle(threadId);
    }
  }
}

function releaseRuntimeWindowPagingIfIdle(threadId: string): void {
  const older = pendingOlderRuntimePages.get(threadId);
  if ((!older || older.controller.signal.aborted) && !pendingControlAlignments.has(threadId)) {
    setRuntimeWindowPaging(threadId, false);
  }
}

/**
 * Fetch persisted items for a thread and seed the Zustand store. Called on
 * `ChatPane` mount so reopening a thread shows past messages even after an
 * app restart.
 */
export function hydrateThreadRuntimeItems(
  threadId: string,
  options?: RuntimeHydrationOptions,
): Promise<boolean> {
  return ensureThreadRuntimeItemsHydrated(threadId, options);
}

async function ensureThreadRuntimeItemsHydrated(
  threadId: string,
  options?: RuntimeHydrationOptions,
): Promise<boolean> {
  if (hydratedThreadRuntimeIds.has(threadId)) return true;
  const pending = pendingThreadRuntimeHydrations.get(threadId);
  if (pending && !pending.controller.signal.aborted) {
    const completed = await pending.promise;
    return completed && !pending.controller.signal.aborted;
  }

  // Surface loading/error for the pane's first read so an opening thread does
  // not flash a false "No messages yet" (WS6). Only meaningful while the
  // transcript is still empty; a re-hydration of a retained thread is silent.
  const isEmptyBefore =
    (useAppStore.getState().runtimeItemIdsByThread[threadId]?.length ?? 0) === 0;
  if (isEmptyBefore) useAppStore.getState().setRuntimeHydrationStatus(threadId, "pending");
  const request = {
    controller: new AbortController(),
    promise: Promise.resolve(false),
    ...options,
  };
  const hydration = hydrateThreadRuntimeItemsFromDb(threadId, request);
  request.promise = hydration.then((outcome) => outcome === true);
  // Waiters observe a rejection through their own await; this chain must not
  // surface it a second time as unhandled.
  request.promise.catch(() => undefined);
  pendingThreadRuntimeHydrations.set(threadId, request);
  try {
    const outcome = await hydration;
    // A reset superseded this read mid-flight: it owns neither the hydration
    // marker nor the visible status — the replacement read owns both. An
    // authoritative install (a host history read) supersedes it by seeding the
    // window instead: that history is in, so the loading state ends here
    // unless a newer live read owns it.
    if (request.controller.signal.aborted) {
      if (
        hydratedThreadRuntimeIds.has(threadId) &&
        !hasPendingThreadRuntimeHydration(threadId) &&
        useAppStore.getState().runtimeHydrationStatus[threadId] === "pending"
      )
        useAppStore.getState().setRuntimeHydrationStatus(threadId, null);
      return false;
    }
    if (outcome === true) {
      hydratedThreadRuntimeIds.add(threadId);
      useAppStore.getState().setRuntimeHydrationStatus(threadId, null);
    } else if (outcome === AWAITING_HOST) {
      // Nothing can load until the host starts the thread or its connection
      // is live: the live stream or the connection's rebuild fills the pane,
      // and the thread stays unhydrated so a later read loads its history.
      useAppStore.getState().setRuntimeHydrationStatus(threadId, null);
    } else {
      useAppStore.getState().setRuntimeHydrationStatus(threadId, "failed");
    }
    // A successful item read can install rows even when another hydration read
    // fails. They still need admission if the last reader left during I/O.
    evictOversizedInactiveThreadRuntimeItems([threadId]);
    return outcome === true;
  } finally {
    if (pendingThreadRuntimeHydrations.get(threadId) === request) {
      pendingThreadRuntimeHydrations.delete(threadId);
    }
  }
}

/** The read reached the host before it created this thread (see
 * {@link isHistoryReadBeforeHostCreation}), or the host is not connected. */
const AWAITING_HOST = "awaiting-host";

async function hydrateThreadRuntimeItemsFromDb(
  threadId: string,
  request: RuntimeHydrationRequest,
): Promise<boolean | typeof AWAITING_HOST> {
  // A host-owned thread, whichever host owns it, reads its authoritative tail
  // through that host's one bounded history read (items + completed turns +
  // `ct1.` cursor + durable notice). It never falls back to an unbounded local
  // read. Browser disk caches cannot establish a baseline before validation.
  const hostRead = hostThreadHistoryReader?.(threadId, request.controller.signal, {
    ...(request.historyPage ? { page: request.historyPage } : {}),
    ...(request.beforeInstall ? { beforeInstall: request.beforeInstall } : {}),
  });
  if (hostRead) {
    const outcome = await hostRead;
    if (request.controller.signal.aborted) return false;
    if (outcome.kind === "installed") return true;
    if (outcome.kind === "absent") {
      // A read that reached the host before it created this thread waits for
      // it; the live stream fills the pane and a later read loads its history.
      if (
        isHistoryReadBeforeHostCreation(threadId, [{ status: "rejected", reason: outcome.error }])
      )
        return AWAITING_HOST;
      // An unpersisted or authoritatively removed row has no transcript to
      // lose. A later pass/pin fills the empty transcript when it is created.
      if (request.beforeInstall && !request.beforeInstall()) return false;
      runtimeHistoryBoundary(threadId).cursor = null;
      notifyRuntimeHistoryBoundaryChanged();
      return true;
    }
    if (outcome.kind === "stale") return false;
    // Nothing failed yet: the pane waits for its host, whose connection reads
    // the threads panes retain once it is live.
    if (outcome.kind === "offline") return AWAITING_HOST;
    // Before the warning: a read that reached the host before it created
    // this thread is expected, not reportable.
    if (isHistoryReadBeforeHostCreation(threadId, [{ status: "rejected", reason: outcome.error }]))
      return AWAITING_HOST;
    console.warn("[chat] failed to hydrate runtime history for thread %s", threadId, outcome.error);
    captureRendererException(outcome.error, { featureArea: "runtime-persistence" });
    return false;
  }
  // Browser startup can restore the same complete cached snapshot already
  // written by the host read installer. Routing four derived reads to the host
  // would both duplicate its tail response and fail this initial read offline.
  const initialState = useAppStore.getState();
  const initialVersion = initialState.runtimeStructuralVersionByThread[threadId] ?? 0;
  let cachedSnapshot = isBrowserClientRuntime()
    ? await readBrowserRuntimeHydrationCache(
        initialState.threads.find((thread) => thread.id === threadId),
      )
    : null;
  if (request.controller.signal.aborted) return false;
  // An authoritative snapshot installed while IndexedDB was pending owns its
  // cursor and payload, including an intentionally empty replacement.
  if (hydratedThreadRuntimeIds.has(threadId)) return true;
  const currentState = useAppStore.getState();
  const currentThread = currentState.threads.find((thread) => thread.id === threadId);
  if (
    (currentState.runtimeStructuralVersionByThread[threadId] ?? 0) !== initialVersion ||
    !currentThread ||
    currentThread.remoteServerId !== cachedSnapshot?.thread.remoteServerId ||
    currentThread.remoteId !== cachedSnapshot?.thread.remoteId
  )
    cachedSnapshot = null;
  if (cachedSnapshot?.thread.remoteServerId && !readThreadHistoryNotice(threadId)) {
    recordThreadHistoryNoticeRead(
      threadId,
      cachedSnapshot.thread.remoteServerId,
      cachedSnapshot.runtimeNotice,
    );
  }
  const results = cachedSnapshot
    ? browserRuntimeHydrationResults(cachedSnapshot)
    : await readBridgeHydrationResults(threadId);
  // A reset superseded this read while it was in flight: install nothing and
  // claim no cursor — the replacement read owns both.
  if (request.controller.signal.aborted) return false;
  return installHydrationResults(threadId, results, {
    provisional: cachedSnapshot !== null,
    ...(request.beforeInstall ? { beforeInstall: request.beforeInstall } : {}),
  });
}

function readBridgeHydrationResults(threadId: string) {
  const bridge = readBridge();
  return Promise.allSettled([
    Promise.resolve().then(() =>
      bridge.dbGetThreadRuntimeItemsPage({
        threadId,
        limit: RUNTIME_PAGE_SCAN_SIZE,
        targetTimelineEntryCount: RUNTIME_TIMELINE_PAGE_SIZE,
      }),
    ),
    Promise.resolve().then(() => bridge.dbGetThreadCompletedTurns(threadId)),
    Promise.resolve().then(() => bridge.dbGetThreadContextUsage(threadId)),
    Promise.resolve().then(() => bridge.dbGetLatestThreadGoalItem({ threadId })),
  ]);
}

type HydrationReadResults =
  | ReturnType<typeof browserRuntimeHydrationResults>
  | Awaited<ReturnType<typeof readBridgeHydrationResults>>;

/** Installs one set of transcript reads (bridge reads or a cached browser tail). */
function installHydrationResults(
  threadId: string,
  [itemsResult, turnsResult, contextResult, latestGoalResult]: HydrationReadResults,
  options: { readonly provisional: boolean; readonly beforeInstall?: () => boolean },
): boolean | typeof AWAITING_HOST {
  const request = options;
  if (request.beforeInstall) {
    if (
      itemsResult.status === "rejected" ||
      turnsResult.status === "rejected" ||
      contextResult.status === "rejected" ||
      latestGoalResult.status === "rejected" ||
      !request.beforeInstall()
    )
      return false;
  }

  // Before the per-read warnings: these refusals are expected, not reportable.
  if (
    isHistoryReadBeforeHostCreation(threadId, [
      itemsResult,
      turnsResult,
      contextResult,
      latestGoalResult,
    ])
  ) {
    return AWAITING_HOST;
  }

  if (itemsResult.status === "fulfilled") {
    runtimeHistoryBoundary(threadId).cursor = itemsResult.value.nextCursor;
    notifyRuntimeHistoryBoundaryChanged();
  }
  if (itemsResult.status === "fulfilled" && itemsResult.value.items.length > 0) {
    installHydratedRuntimeItems(threadId, itemsResult.value.items, itemsResult.value.nextCursor, {
      provisional: options.provisional,
    });
  } else if (itemsResult.status === "rejected") {
    console.warn(
      "[chat] failed to hydrate runtime items for thread %s",
      threadId,
      itemsResult.reason,
    );
    captureRendererException(itemsResult.reason, { featureArea: "runtime-persistence" });
  }

  // Goal rows are hidden from the timeline but still drive the composer dock.
  // Re-pin the latest one when paged hydration omits it.
  if (latestGoalResult.status === "fulfilled" && latestGoalResult.value) {
    pinOutOfWindowGoalItem(threadId, latestGoalResult.value);
  } else if (latestGoalResult.status === "rejected") {
    console.warn(
      "[chat] failed to read the latest goal item for thread %s",
      threadId,
      latestGoalResult.reason,
    );
    captureRendererException(latestGoalResult.reason, { featureArea: "runtime-persistence" });
  }

  if (turnsResult.status === "fulfilled" && turnsResult.value.length > 0) {
    const records: CompletedTurnRecord[] = turnsResult.value.flatMap((row) => {
      const startedAt = new Date(row.startedAt).getTime();
      const endedAt = new Date(row.endedAt).getTime();
      if (!Number.isFinite(startedAt) || !Number.isFinite(endedAt)) return [];
      return [{ startedAt, endedAt, anchorItemId: row.anchorItemId }];
    });
    // Bounded visible window: keep only the most recent records so a
    // thousands-of-turns thread cannot accumulate anchor metadata forever.
    useAppStore
      .getState()
      .hydrateThreadCompletedTurns(threadId, records.slice(-MAX_CACHED_COMPLETED_TURN_RECORDS));
  } else if (turnsResult.status === "rejected") {
    console.warn(
      "[chat] failed to hydrate completed turns for thread %s",
      threadId,
      turnsResult.reason,
    );
    captureRendererException(turnsResult.reason, { featureArea: "runtime-persistence" });
  }

  if (contextResult.status === "fulfilled" && contextResult.value) {
    useAppStore.getState().hydrateThreadContextUsage(threadId, contextResult.value);
  } else if (contextResult.status === "rejected") {
    console.warn(
      "[chat] failed to hydrate context usage for thread %s",
      threadId,
      contextResult.reason,
    );
    captureRendererException(contextResult.reason, { featureArea: "runtime-persistence" });
  }

  return (
    itemsResult.status !== "rejected" &&
    turnsResult.status !== "rejected" &&
    contextResult.status !== "rejected" &&
    latestGoalResult.status !== "rejected"
  );
}

/**
 * Persisted rows can contain raw tool runs or legacy synthetic summaries;
 * normalize both forms during hydration. An existing transcript keeps the
 * already-loaded prefix and prepends only the disjoint part.
 */
function installHydratedRuntimeItems(
  threadId: string,
  persistedItems: readonly PersistedRuntimeItem[],
  cursor: number | null,
  options: { readonly provisional?: boolean } = {},
): void {
  const items = persistedItems.map(toRuntimeChatItem);
  const boundary = runtimeHistoryBoundary(threadId);
  const firstOrdinary = items.findIndex(isRuntimeHistoryAnchor);
  const leading =
    cursor !== null ? items.slice(0, firstOrdinary < 0 ? items.length : firstOrdinary) : [];
  for (const item of leading) if (item.type === "goal") boundary.sparseControlIds.add(item.id);
  const state = useAppStore.getState();
  const existingItemIds = state.runtimeItemIdsByThread[threadId] ?? [];
  if (existingItemIds.length === 0) {
    state.hydrateThreadRuntimeItems(threadId, compactRuntimeItemsForHydration(items));
  } else {
    const existingItemIdSet = new Set(existingItemIds);
    const overlapIndex = items.findIndex(
      (item) => isRuntimeHistoryAnchor(item) && existingItemIdSet.has(item.id),
    );
    const persistedPrefix = overlapIndex < 0 ? items : items.slice(0, overlapIndex);
    state.prependThreadRuntimeItems(
      threadId,
      compactRuntimeItemsForHydration(persistedPrefix),
      boundary.sparseControlIds,
    );
  }
  // Any sub-agent tool_call that was mid-flight when the prior session ended
  // will hydrate here as still "running" and show up in the active sub-agent
  // dock forever. Reconcile in place so those rows render as terminated
  // immediately instead of waiting for a live event that will never come.
  // Crossagent rows are kept whole against the local backend (see
  // hydrationReconcileOptions); a run whose start this renderer never saw then
  // stays running until its authoritative settle tile, and one mis-terminated
  // against a non-local source self-heals on its next live progress frame.
  // Cached rows describe last-known work, not an authoritative orphan verdict.
  // The host refresh reconciles them after reconnect.
  if (!options.provisional) {
    useAppStore.getState().reconcileStaleSubAgents(threadId, hydrationReconcileOptions(threadId));
  }
}

/**
 * Prepends the thread's latest persisted goal item when the loaded window has
 * none. The item is older than everything in the tail window, so prepending
 * keeps insertion order; later older-page loads that contain the same item id
 * are deduped by `prependThreadRuntimeItems`, and live `item.updated` events
 * for the goal keep landing on the pinned row.
 */
function pinOutOfWindowGoalItem(threadId: string, goalItem: PersistedRuntimeItem): void {
  const state = useAppStore.getState();
  const itemIds = state.runtimeItemIdsByThread[threadId];
  if (!itemIds) return;
  const itemsById = state.runtimeItemsByIdByThread[threadId];
  if (itemIds.some((itemId) => itemsById?.[itemId]?.type === "goal")) return;
  runtimeHistoryBoundary(threadId).sparseControlIds.add(goalItem.id);
  state.prependThreadRuntimeItems(threadId, [toRuntimeChatItem(goalItem)]);
}

function evictInactiveThreadRuntimeItems(): void {
  const state = useAppStore.getState();
  // Authoritative resets can clear a window independently of cache eviction.
  // Retire empty ownership entries without issuing another history invalidation.
  for (const threadId of inactiveThreadRuntimeLru) {
    if (state.runtimeItemIdsByThread[threadId] === undefined)
      inactiveThreadRuntimeLru.delete(threadId);
  }
  for (const threadId of selectInactiveRuntimeEvictions(state, inactiveThreadRuntimeLru)) {
    evictThreadRuntimeItems(threadId);
  }
}

function evictThreadRuntimeItems(threadId: string): void {
  inactiveThreadRuntimeLru.delete(threadId);
  hydratedThreadRuntimeIds.delete(threadId);
  forgetRecentRuntimeWireInterest(threadId);

  // Evicting the cached window does not retire its reducer recovery owner.
  if (!pendingThreadRuntimeHydrations.get(threadId)?.beforeInstall)
    cancelPendingThreadRuntimeHydration(threadId);
  cancelPendingOlderRuntimePage(threadId);
  // The transcript is gone: its non-item older-history continuation must not
  // survive to feed a future hydration with pre-eviction cursors.
  olderThreadHistoryInvalidation?.(threadId);
  forgetThreadRuntimeWindow(threadId);
  clearRuntimeItemStoreSelectorCacheForThread(threadId);
  useAppStore.getState().evictThreadRuntimeItems(threadId);
}

/** Whether a live (not superseded) pane read still owns this thread's
 * hydration status. A remote open that installed its own history clears a
 * leftover "pending" only when none does. */
export function hasPendingThreadRuntimeHydration(threadId: string): boolean {
  const pending = pendingThreadRuntimeHydrations.get(threadId);
  return pending !== undefined && !pending.controller.signal.aborted;
}

/**
 * WS6 P1-10: a `thread-reset` (loss-range rebuild) wipes the in-memory
 * transcript. Without clearing the hydration marker, the next ChatPane mount
 * early-returns "already hydrated" and the transcript would stay empty.
 * Re-seeds the thread from the local DB, which still holds the events the
 * live stream lost (the backend persists them before broadcast).
 */
export function invalidateThreadRuntimeHydration(threadId: string): void {
  forgetThreadRuntimeWindow(threadId);
  hydratedThreadRuntimeIds.delete(threadId);
  forgetRecentRuntimeWireInterest(threadId);

  // An in-flight older page from before the reset must not prepend across the
  // reset boundary or write back its stale cursor after the fresh read.
  cancelPendingOlderRuntimePage(threadId);
  // Same for an in-flight FIRST hydration: awaiting it would adopt the
  // pre-reset read — installing pre-reset rows, re-seeding the pre-reset
  // cursor, and marking the thread hydrated. Supersede it so a fresh read
  // serves the rebuilt transcript instead.
  cancelPendingThreadRuntimeHydration(threadId);
  // The non-item older level (bounded completed turns) follows the same reset.
  olderThreadHistoryInvalidation?.(threadId);
}

export async function rehydrateThreadRuntimeItemsAfterReset(
  threadId: string,
  options?: RuntimeHydrationOptions,
): Promise<boolean> {
  invalidateThreadRuntimeHydration(threadId);
  return ensureThreadRuntimeItemsHydrated(threadId, options);
}

function cancelPendingOlderRuntimePage(threadId: string): void {
  const pending = pendingOlderRuntimePages.get(threadId);
  if (pending) {
    pending.controller.abort();
    setRuntimeWindowPaging(threadId, false);
  }
}

function cancelPendingThreadRuntimeHydration(threadId: string): void {
  pendingThreadRuntimeHydrations.get(threadId)?.controller.abort();
}

function cancelPendingControlAlignment(threadId: string): void {
  const pending = pendingControlAlignments.get(threadId);
  if (!pending) return;
  pending.controller.abort();
  if (pendingControlAlignments.get(threadId) === pending) pendingControlAlignments.delete(threadId);
  releaseRuntimeWindowPagingIfIdle(threadId);
}

export function evictOversizedInactiveThreadRuntimeItems(threadIds: readonly string[]): void {
  for (const threadId of threadIds) {
    if (retainedThreadRuntimeCounts.has(threadId)) continue;
    const state = useAppStore.getState();
    const itemCount = state.runtimeItemIdsByThread[threadId]?.length ?? 0;
    if (state.runtimeItemIdsByThread[threadId] !== undefined)
      inactiveThreadRuntimeLru.add(threadId);
    else inactiveThreadRuntimeLru.delete(threadId);
    if (
      itemCount > MAX_CACHED_THREAD_RUNTIME_ITEMS ||
      estimateInactiveThreadRuntimeBytes(state, threadId) > MAX_INACTIVE_THREAD_ESTIMATED_BYTES
    )
      evictThreadRuntimeItems(threadId);
  }
  // Background updates can grow several individually admitted closed windows.
  // Enforce their aggregate budget as well as their existing count/row limits.
  evictInactiveThreadRuntimeItems();
}
