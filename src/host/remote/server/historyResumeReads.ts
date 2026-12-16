import {
  historyResumeQuerySchema,
  historyResumeResponseSchema,
} from "@/shared/remote/historyResume";
import { queryCodecsForRoute, decodeQueryValue } from "@/shared/remote/contract/queryCodecs";
import { encodeCompletedTurnCursor } from "@/shared/remote/historyReadContract";
import { readDatabaseAsync } from "@/host/db/asyncReads";
import { runtimeHistoryRevision } from "@/host/db/runtimeHistoryRevision";
import { readRuntimeFenceAsync } from "@/host/db/runtimePersistenceRuntime";
import {
  beginRuntimeFence,
  flushHistoryFenceOrThrow,
  mapHistoryPersistenceRefusal,
} from "./historyReadFence";
import { parseHistoryReadNegotiation } from "./historyReadNegotiation";
import { readRuntimeHistoryNoticeForRead } from "./runtimeHistoryNoticeGate";
import { buildBoundedThreadSnapshot } from "./historyReadBuilders";
import { catalogSizesFit, measureCatalogBody } from "./catalogPageBudget";
import { requirePathParam, type HttpRouteCall } from "./httpRouteHandlers.shared";
import { writeBoundedHistoryResponse } from "./historyReadHandlers";
import { RemoteHttpError } from "../auth";

/** A replay carries full rows; a larger gap falls back to the bounded tail. */
const HISTORY_RESUME_REPLAY_MAX_WIRE_BYTES = 1024 * 1024;

/** One response: thread-local replay, or a normal-sized authoritative tail after expiry/reset. */
export async function handleThreadHistoryResume(call: HttpRouteCall): Promise<void> {
  await writeBoundedHistoryResponse(call, () => readThreadHistoryResume(call));
}

async function readThreadHistoryResume(call: HttpRouteCall): Promise<string> {
  const { ctx, url } = call;
  const threadId = requirePathParam(call.params, "threadId");
  const decoded: Record<string, unknown> = {};
  try {
    for (const codec of queryCodecsForRoute("thread-history-changes")) {
      const raw = url.searchParams.get(codec.name);
      if (raw !== null) decoded[codec.name] = decodeQueryValue(codec.kind, raw);
    }
  } catch {
    throw new RemoteHttpError("invalid_reads_request", "Invalid history resume query.", 400);
  }
  const parsed = historyResumeQuerySchema.safeParse(decoded);
  if (!parsed.success)
    throw new RemoteHttpError("invalid_reads_request", "Invalid history resume query.", 400);
  const negotiation = parseHistoryReadNegotiation(url);
  const fallback = async () => {
    // Reserve the additive wrapper inside the same negotiated hard budget.
    const snapshot = await buildBoundedThreadSnapshot(
      ctx,
      threadId,
      {
        ...negotiation,
        caps: {
          ...negotiation.caps,
          maxWireBytes: Math.max(1, negotiation.caps.maxWireBytes - 64),
          maxDecodeBytes: Math.max(1, negotiation.caps.maxDecodeBytes - 128),
        },
      },
      {
        ...(parsed.data.omitScrollback ? { omitScrollback: true } : {}),
        ...(parsed.data.targetTimelineEntryCount !== undefined
          ? { targetTimelineEntryCount: parsed.data.targetTimelineEntryCount }
          : {}),
      },
    );
    return `{"kind":"snapshot","snapshot":${snapshot.trim()}}`;
  };
  if (!(await readDatabaseAsync("thread", [threadId])))
    throw new RemoteHttpError("thread_not_found", "Thread not found.", 404);
  const token = beginRuntimeFence(threadId);
  const snapshotSeq = ctx.seq;
  const revision = runtimeHistoryRevision(threadId);
  const replay = ctx.threadHistoryReplay.read(
    threadId,
    parsed.data.cursor,
    snapshotSeq,
    parsed.data.afterSeq,
    revision,
  );
  await flushHistoryFenceOrThrow(threadId, token);
  let body: string | null;
  try {
    body = await readRuntimeFenceAsync(token, async () => {
      const runtimeNotice = readRuntimeHistoryNoticeForRead(ctx, threadId, true);
      if (
        runtimeNotice ||
        revision !== runtimeHistoryRevision(threadId) ||
        !replay ||
        !ctx.threadHistoryReplay.isCurrent(threadId, replay)
      )
        return null;
      const { thread, turns, more, contextUsage } = await readDatabaseAsync("historyResume", [
        threadId,
        negotiation.completedTurnsLimit,
        negotiation.caps,
      ]);
      // A reset or a new gap can invalidate the replay while storage is reading.
      if (
        revision !== runtimeHistoryRevision(threadId) ||
        !ctx.threadHistoryReplay.isCurrent(threadId, replay) ||
        readRuntimeHistoryNoticeForRead(ctx, threadId, true)
      )
        return null;
      const oldest = turns.at(-1);
      const completedTurnsNextCursor =
        more && oldest ? encodeCompletedTurnCursor(oldest.idx) : null;
      return JSON.stringify(
        historyResumeResponseSchema.parse({
          kind: "events",
          snapshotSeq,
          runtimeResumeCursor: replay.cursor,
          batches: replay.batches,
          ...ctx.threadLiveReadState.projectSnapshotRuntime(
            ctx.sessionConfigInventory.enrichThreadRow(thread),
          ),
          completedTurns: turns
            .reverse()
            .map(({ startedAt, endedAt, anchorItemId }) => ({ startedAt, endedAt, anchorItemId })),
          completedTurnsNextCursor,
          contextUsage,
          backgroundTasks: [...(ctx.backgroundTasksByThread.get(threadId) ?? [])],
          followUpQueue: ctx.threadLiveReadState.queueFor(threadId) ?? null,
          ...(runtimeNotice ? { runtimeNotice } : {}),
        }),
      );
    });
  } catch (error) {
    throw mapHistoryPersistenceRefusal(error);
  }
  if (
    body === null ||
    Buffer.byteLength(body, "utf8") > HISTORY_RESUME_REPLAY_MAX_WIRE_BYTES ||
    !catalogSizesFit(measureCatalogBody(body), negotiation.caps)
  )
    return fallback();
  return body;
}
