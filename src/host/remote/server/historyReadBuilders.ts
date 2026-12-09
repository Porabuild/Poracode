import { createHash } from "node:crypto";
import { isThreadTurnActive } from "@/shared/contracts";
import { readDatabaseAsync } from "@/host/db/asyncReads";
import { getSqlite } from "@/host/db/connection";
import { readHistoryCacheRevision } from "@/host/db/historyCacheRevision";
import {
  readBoundedCompletedTurnPage,
  readBoundedHistorySnapshotData,
  readBoundedHistoryItems,
} from "./boundedHistoryDatabaseReads";
import {
  CATALOG_READS_CAPABILITY,
  HISTORY_TIMELINE_ENTRY_DEFAULT,
  encodeCompletedTurnCursor,
} from "@/shared/remote/historyReadContract";
import type { RemoteRuntimeHistoryNotice } from "@/shared/remote";
import { HISTORY_DETAILS_PROJECTION } from "@/shared/remote/historyPresentation";
import { dbGetThread } from "@/host/db/projectsThreads";
import { runtimeHistoryRevision } from "@/host/db/runtimeHistoryRevision";
import { readRuntimeFenceAsync } from "@/host/db/runtimePersistenceRuntime";
import { RemoteHttpError } from "../auth";
import {
  catalogSizesFit,
  measureCatalogBody,
  type CatalogEffectiveCaps,
} from "./catalogPageBudget";
import type { RemoteServerContext } from "./context";
import {
  historyEnvelopeTooLarge,
  historyItemTooLarge,
  maxFittingCount,
  trimHistoryPrefixToCaps,
} from "./historyReadBudget";
import {
  beginRuntimeFence,
  flushHistoryFenceOrThrow,
  mapHistoryPersistenceRefusal,
} from "./historyReadFence";
import type { HistoryReadNegotiation } from "./historyReadNegotiation";
import { boundedThreadSnapshotSchema } from "./historyReadSchemas";
import { projectRuntimeItemsImageRefs } from "./imageRefProjection";
import { readRuntimeHistoryNoticeForRead } from "./runtimeHistoryNoticeGate";
import { withStableUpdatedAt } from "./stableUpdatedAt";

/**
 * B4 bounded-history page builders. Each builder owns the fence lifecycle: the
 * intake prefix and `ctx.seq` are captured in the same synchronous turn before
 * the awaited flush, and phase 1 + phase 2 run inside the held fence. Bodies
 * are exact-measured against the negotiated caps before they are returned.
 */

export interface BoundedHistorySnapshotOptions {
  readonly omitScrollback?: boolean;
  readonly targetTimelineEntryCount?: number;
  readonly historyCache?: { readonly revision?: string };
}

/**
 * Bounded `thread-history`: the same snapshot shape as the legacy route, but
 * the runtime tail and completed-turn tail are phase-1 packed, fetched by key,
 * and exact-measured against the negotiated caps. `runtimeNextCursor` remains
 * the oldest returned item position and `completedTurnsNextCursor` is the
 * `ct1.<idx>` of the oldest returned turn, so continuation is exact.
 */
export async function buildBoundedThreadSnapshot(
  ctx: RemoteServerContext,
  threadId: string,
  negotiation: HistoryReadNegotiation,
  options: BoundedHistorySnapshotOptions = {},
): Promise<string> {
  const initialThread = dbGetThread(threadId);
  if (!initialThread) {
    throw new RemoteHttpError("thread_not_found", "Thread not found.", 404);
  }
  const readsTerminal = initialThread.presentationMode !== "gui";
  // Asynchronous committed-prefix fence: pin the intake prefix and capture the
  // published cursor in the SAME synchronous turn, then commit the prefix in
  // chunks, then read phase 1 + phase 2 behind the held fence. Content is
  // exactly the published canonical domain at or below `snapshotSeq`.
  const fenceToken = beginRuntimeFence(threadId);
  const snapshotSeq = ctx.seq;
  const runtimeResumeCursor = ctx.threadHistoryReplay.cursor(
    threadId,
    snapshotSeq,
    runtimeHistoryRevision(threadId),
  );
  await flushHistoryFenceOrThrow(threadId, fenceToken);

  const caps = negotiation.caps;
  const targetTimelineEntryCount =
    options.targetTimelineEntryCount ?? HISTORY_TIMELINE_ENTRY_DEFAULT;

  let fenced;
  try {
    fenced = await readRuntimeFenceAsync(fenceToken, async () => {
      const runtimeNotice = readRuntimeHistoryNoticeForRead(
        ctx,
        threadId,
        negotiation.noticesDeclared,
      );
      const currentThread = dbGetThread(threadId) ?? initialThread;
      const liveThreadStatus =
        ctx.threadLiveReadState.projectSnapshotRuntime(currentThread).thread.status;
      const input = {
        compactDetails: negotiation.compactDetails === true,
        deferFileChangeBodies: negotiation.deferFileChangeBodies === true,
        deferUnsettledFileChanges:
          negotiation.deferFileChangeBodies === true && !isThreadTurnActive(liveThreadStatus),
        includeTerminalScrollback: readsTerminal && !options.omitScrollback,
        completedTurnsLimit: negotiation.completedTurnsLimit,
        targetTimelineEntryCount,
        caps,
      };
      const revision =
        options.historyCache && !readsTerminal
          ? readHistoryCacheRevision(getSqlite(), threadId)
          : undefined;
      // hc2 versions the projected payload and its selection (bumped from hc1 so
      // pre-fix cached tails that cut deferred file_change groups never validate
      // as unchanged). A changed bound, projection or thread incarnation must
      // never validate a different tail.
      const cacheRevision =
        revision === undefined
          ? undefined
          : `hc2.${revision}.${createHash("sha256").update(JSON.stringify(input)).digest("hex")}`;
      const unchanged =
        cacheRevision !== undefined && options.historyCache?.revision === cacheRevision;
      const data = unchanged
        ? null
        : await readDatabaseAsync("boundedSnapshot", [threadId, input], () =>
            readBoundedHistorySnapshotData(threadId, input),
          );
      return { data, runtimeNotice, cacheRevision };
    });
  } catch (error) {
    throw mapHistoryPersistenceRefusal(error);
  }

  // Stored history and latest host-projected controls are independent of
  // supervisor/agent readiness. Live terminal contents arrive through the
  // separately subscribed terminal watch; a cold snapshot uses its durable tail.
  const terminalScrollback = fenced.data?.terminalScrollback || undefined;
  const backgroundTasks = [...(ctx.backgroundTasksByThread.get(threadId) ?? [])];
  const followUpQueue = readsTerminal ? null : ctx.threadLiveReadState.queueFor(threadId);

  const thread = dbGetThread(threadId);
  if (!thread) {
    throw new RemoteHttpError("thread_not_found", "Thread not found.", 404);
  }

  const controls = {
    snapshotSeq,
    runtimeResumeCursor,
    ...ctx.threadLiveReadState.projectSnapshotRuntime(
      ctx.sessionConfigInventory.enrichThreadRow(thread),
    ),
    reads: CATALOG_READS_CAPABILITY,
    ...(negotiation.compactDetails ? { historyProjection: HISTORY_DETAILS_PROJECTION } : {}),
    backgroundTasks,
    ...(terminalScrollback ? { terminalScrollback } : {}),
    ...(followUpQueue !== undefined ? { followUpQueue } : {}),
    ...(fenced.runtimeNotice ? { runtimeNotice: fenced.runtimeNotice } : {}),
    ...(fenced.cacheRevision
      ? { historyCache: { revision: fenced.cacheRevision, unchanged: fenced.data === null } }
      : {}),
  };
  if (fenced.data === null) {
    const body = JSON.stringify(
      boundedThreadSnapshotSchema.parse(
        withStableUpdatedAt(`thread:${threadId}`, {
          ...controls,
          runtimeItems: [],
          runtimeNextCursor: null,
          completedTurns: [],
          completedTurnsNextCursor: null,
          contextUsage: null,
        }),
      ),
    );
    const sizes = measureCatalogBody(body);
    if (!catalogSizesFit(sizes, caps)) throw historyEnvelopeTooLarge(sizes, caps);
    return `${body}\n`;
  }
  const data = fenced.data;

  const projectedDesc = data.projectedDesc;
  const goalInPage = data.goal !== null && projectedDesc.some((item) => item.id === data.goal!.id);
  const projectedGoal =
    data.goal !== null && !goalInPage
      ? projectRuntimeItemsImageRefs(threadId, [data.goal])[0]!
      : null;
  const pageItemsAsc = [...projectedDesc].reverse();
  const itemCountAvailable = pageItemsAsc.length;
  const turnsAsc = [...data.turnsMeta].reverse();
  const turnsTotal = turnsAsc.length;

  const nextRuntimeCursor = (count: number): number | null => {
    const omitted = data.itemsOmitted || count < itemCountAvailable;
    if (!omitted) return null;
    if (count > 0) return data.keptMeta[count - 1]!.position;
    if (data.newestCandidatePosition !== undefined) return data.newestCandidatePosition + 1;
    return null;
  };
  const nextTurnsCursor = (count: number): string | null => {
    const omitted = data.turnsOmitted || count < turnsTotal;
    if (!omitted) return null;
    if (count > 0) return encodeCompletedTurnCursor(turnsAsc[turnsTotal - count]!.idx);
    if (turnsTotal > 0) return encodeCompletedTurnCursor(turnsAsc[turnsTotal - 1]!.idx + 1);
    return null;
  };
  const turnSlice = (count: number) =>
    turnsAsc
      .slice(turnsTotal - count)
      .map(({ startedAt, endedAt, anchorItemId }) => ({ startedAt, endedAt, anchorItemId }));

  const serialize = (itemCount: number, turnCount: number): string =>
    `${JSON.stringify(
      boundedThreadSnapshotSchema.parse(
        withStableUpdatedAt(`thread:${threadId}`, {
          ...controls,
          runtimeItems: projectedGoal
            ? [projectedGoal, ...pageItemsAsc.slice(itemCountAvailable - itemCount)]
            : pageItemsAsc.slice(itemCountAvailable - itemCount),
          runtimeNextCursor: nextRuntimeCursor(itemCount),
          completedTurns: turnSlice(turnCount),
          completedTurnsNextCursor: nextTurnsCursor(turnCount),
          contextUsage: data.contextUsage,
        }),
      ),
    )}\n`;

  const fits = (itemCount: number, turnCount: number): boolean =>
    catalogSizesFit(measureCatalogBody(serialize(itemCount, turnCount)), caps);
  const fullBody = serialize(itemCountAvailable, turnsTotal);
  if (catalogSizesFit(measureCatalogBody(fullBody), caps)) {
    return fullBody;
  }
  const emptySizes = measureCatalogBody(serialize(0, 0));
  if (!catalogSizesFit(emptySizes, caps)) {
    throw historyEnvelopeTooLarge(emptySizes, caps);
  }
  const trimmed = trimHistoryPrefixToCaps({
    rows: data.keptMeta,
    serialize: (count) => serialize(count, 0),
    caps,
  });
  if ("singleSizes" in trimmed) {
    if (itemCountAvailable > 0) {
      throw historyItemTooLarge(
        "runtime_item",
        data.keptMeta[0]!.itemId,
        trimmed.singleSizes,
        caps,
      );
    }
    if (turnsTotal > 0) {
      throw historyItemTooLarge(
        "turn",
        String(turnsAsc[turnsTotal - 1]!.idx),
        measureCatalogBody(serialize(0, 1)),
        caps,
      );
    }
    throw historyEnvelopeTooLarge(emptySizes, caps);
  }
  const maxTurns = maxFittingCount(0, turnsTotal, (count) => fits(trimmed.count, count)) ?? 0;
  return serialize(trimmed.count, maxTurns);
}

export interface BoundedHistoryItemsInput {
  readonly threadId: string;
  readonly beforePosition?: number;
  readonly limit: number;
  readonly targetTimelineEntryCount?: number;
  readonly conversationOnly?: boolean;
}

/** Bounded `thread-history-items`: older items pages stay position-cursored and
 * gain the phase-1/phase-2 byte budget. `nextCursor` is the oldest returned
 * position; a byte cut moves it to the last included row, never a hole. The
 * caller reads + gates the durable notice synchronously (`notices=v1`) and
 * passes its wire projection here, so both paths of the route carry it. */
export async function buildBoundedThreadHistoryItems(
  input: BoundedHistoryItemsInput,
  caps: CatalogEffectiveCaps,
  runtimeNotice?: RemoteRuntimeHistoryNotice,
  compactDetails = false,
  deferFileChangeBodies = false,
  threadTurnActive?: boolean,
): Promise<string> {
  if (!dbGetThread(input.threadId)) {
    throw new RemoteHttpError("thread_not_found", "Thread not found.", 404);
  }
  const fenceToken = beginRuntimeFence(input.threadId);
  await flushHistoryFenceOrThrow(input.threadId, fenceToken);
  try {
    return await readRuntimeFenceAsync(fenceToken, () =>
      readDatabaseAsync(
        "boundedItems",
        [input, caps, runtimeNotice, compactDetails, deferFileChangeBodies, threadTurnActive],
        () =>
          readBoundedHistoryItems(
            input,
            caps,
            runtimeNotice,
            compactDetails,
            deferFileChangeBodies,
            threadTurnActive,
          ),
      ),
    );
  } catch (error) {
    throw mapHistoryPersistenceRefusal(error);
  }
}

/**
 * Bounded `thread-turns`: older completed turns ascending by `idx` with the
 * exact next `ct1.` cursor. Turns without an `anchor_item_id` are included;
 * the cursor is exclusive (`idx < cursor`), so continuation has no holes.
 * Read committed-only like the other completed-turn projections.
 */
export { readBoundedCompletedTurnPage as buildBoundedCompletedTurnPage };

export async function readCompletedTurnHistory(
  input: Parameters<typeof readBoundedCompletedTurnPage>[0],
  readNotice: () => RemoteRuntimeHistoryNotice | undefined,
): Promise<{ body: string; runtimeNotice: RemoteRuntimeHistoryNotice | undefined }> {
  const body = await readDatabaseAsync("completedTurnPage", [input], () =>
    readBoundedCompletedTurnPage(input),
  );
  // An acknowledgement can create a notice during the worker read.
  return { body, runtimeNotice: readNotice() };
}
