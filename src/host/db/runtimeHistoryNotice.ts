import { requireEvidence, type NoticeRow } from "./runtimeGapBinding";
import { requireGapFixture } from "./runtimeGapBinding";
import { z } from "zod";
import type { ProfileConnection } from "./profileConnection";
import {
  isRuntimeHistoryEpisodeId,
  parseRuntimeHistoryNoticeToken,
  runtimeHistoryNoticeExactToken,
  runtimeHistoryNoticeTokensEqual,
  type RuntimeHistoryGapAcknowledgeResult,
  type RuntimeHistoryGapDescriptor,
  type RuntimeHistoryNotice,
  type RuntimeHistoryNoticeLookup,
  type RuntimeHistoryNoticeSource,
} from "@/shared/runtimeHistoryNotice";
import { isKnownContaminationReason, type RuntimeDurableGapResolution } from "./runtimeDurableGap";
import {
  RuntimePersistenceDurableStateUnavailableError,
  RuntimePersistenceGapIdentityError,
} from "./runtimePersistenceTypes";

/**
 * Cohesive notice/acknowledgement half of the B1 durable-gap evidence: the
 * read-only descriptor and notice projections, the acknowledgement
 * transaction for managed and offline connections, and the bounded derived notice-lookup cache
 * used by live/replay scoping.
 *
 * The boot-generation half (arm/touch/persistGap) stays in
 * `runtimeDurableGap.ts`; this module never arms and never touches. It reads
 * the current episode through the injected `resolve` port (the same ordering
 * the admission path uses) and, for the acknowledgement precondition, compares
 * the opaque exact token before any write. Legacy suspect notices remain
 * readable when they recorded refused events.
 *
 * Acknowledgement transaction (one SQL transaction):
 * - exact token: `DELETE FROM thread_runtime_gaps WHERE thread_id AND
 *   episode_id` — exactly one row, else the whole transaction rolls back;
 * - `DELETE FROM thread_runtime_epoch_touches WHERE thread_id AND epoch
 *   != <current boot epoch>` — the current boot's touch is preserved so a live
 *   producer stays covered;
 * - upsert the one-row-per-thread notice, accumulating counters (refused
 *   evidence plus folded pending-obligation and accepted-superseded counts).
 * No statement in this module can touch `thread_runtime_items`: committed
 * transcript bytes are never rewritten by an acknowledgement.
 *
 * The lookup cache is a bounded LRU of derived positive/negative lookups tied
 * to this store instance (and therefore to the bound database identity, since
 * every bind constructs a new store). Eviction, deletion, ack, and database
 * rebinding invalidate entries; a miss always re-queries the durable notice
 * table, so the cache can over-warn but can never produce a false clean answer.
 */

export const RUNTIME_HISTORY_NOTICE_LOOKUP_CACHE_MAX_ENTRIES = 4_096;

export interface RuntimeHistoryNoticeStoreOptions {
  now(): number;
  /** Current armed boot epoch, or null when this connection never armed. */
  currentEpoch(): number | null;
  /** Bounded read-only resolution over the gap/touch evidence. */
  resolve(threadId: string): RuntimeDurableGapResolution;
  /** Drop the shared derived resolution cache (stale after a rolled-back ack). */
  invalidateResolution(threadId: string): void;
  lookupCacheMaxEntries?: number;
}

export type { RuntimeHistoryNoticeLookup };

export interface RuntimeHistoryGapAcknowledgeExtras {
  /**
   * Pending (not yet durable) exact-gap obligation counts for this thread,
   * folded into the notice counters so the notice never undercounts loss.
   */
  pendingEvents: number;
  pendingBytes: number;
  /**
   * Accepted-but-uncommitted canonical events superseded by this applied
   * acknowledgement (counted before the transaction, discarded after it).
   */
  acceptedEvents: number;
  acceptedBytes: number;
}

export type PostGapAcknowledgement = (params: {
  threadId: string;
  episodeId: string;
  currentEpoch: number;
  reason: RuntimeHistoryGapDescriptor["reason"];
  refusedEvents: number;
  refusedBytes: number;
  extraEvents: number;
  extraBytes: number;
  now: number;
}) => Promise<unknown>;

const noticeCounters = z
  .object({
    refusedEvents: z.number().int().nonnegative(),
    refusedBytes: z.number().int().nonnegative(),
    acknowledgedCount: z.number().int().positive(),
    firstAcknowledgedAt: z.number().int(),
  })
  .nullable();

export class RuntimeHistoryNoticeStore {
  private readonly options: RuntimeHistoryNoticeStoreOptions;
  private readonly acknowledging = new Set<string>();
  private readonly lookupCache = new Map<string, boolean>();
  private readonly lookupCacheMaxEntries: number;

  constructor(
    private readonly sqlite: ProfileConnection,
    options: RuntimeHistoryNoticeStoreOptions,
  ) {
    this.options = options;
    this.lookupCacheMaxEntries =
      options.lookupCacheMaxEntries ?? RUNTIME_HISTORY_NOTICE_LOOKUP_CACHE_MAX_ENTRIES;
  }

  /**
   * Ordinary SELECT-only descriptor read of the current unacknowledged
   * episode, or `null` when the thread is clean. Missing/malformed persisted
   * identity refuses typed instead of minting a token.
   */
  readDescriptor(threadId: string): RuntimeHistoryGapDescriptor | null {
    const resolution = this.options.resolve(threadId);
    if (resolution.kind === "error") {
      throw new RuntimePersistenceDurableStateUnavailableError(
        threadId,
        "gap-descriptor",
        resolution.error,
      );
    }
    if (resolution.kind === "clean") return null;
    if (!isRuntimeHistoryEpisodeId(resolution.episodeId)) {
      throw new RuntimePersistenceGapIdentityError(
        threadId,
        "the persisted gap row has no valid episode UUID",
      );
    }
    return {
      threadId,
      token: runtimeHistoryNoticeExactToken(resolution.episodeId),
      source: "exact",
      reason: resolution.reason,
      refusedEvents: resolution.refusedEvents,
      refusedBytes: resolution.refusedBytes,
      createdAt: resolution.createdAt,
    };
  }

  /** Ordinary SELECT-only notice read; one row per thread. */
  readNotice(threadId: string): RuntimeHistoryNotice | null {
    const row = requireEvidence(this.sqlite).notice(threadId);
    if (!row) return null;
    return this.noticeFromRow(threadId, row);
  }

  /**
   * Bounded derived lookup for live/replay scoping. A cache miss consults the
   * committed evidence; a read failure is returned as `error` so the caller
   * can fail closed (treat as notice) instead of assuming clean.
   */
  lookupNotice(threadId: string): RuntimeHistoryNoticeLookup {
    if (this.acknowledging.has(threadId)) return { kind: "notice" };
    const cached = this.lookupCache.get(threadId);
    if (cached !== undefined) {
      this.lookupCache.delete(threadId);
      this.lookupCache.set(threadId, cached);
      return cached ? { kind: "notice" } : { kind: "clean" };
    }
    try {
      const hasNotice = requireEvidence(this.sqlite).hasNotice(threadId);
      this.cacheLookup(threadId, hasNotice);
      return hasNotice ? { kind: "notice" } : { kind: "clean" };
    } catch (error) {
      return { kind: "error", error };
    }
  }

  /** Drop one derived lookup (delete/cascade/rebase re-reads the durable row). */
  invalidateNotice(threadId: string): void {
    this.lookupCache.delete(threadId);
  }

  /** Drop every derived lookup (sync/bulk change/rebind). */
  invalidateAllNotices(): void {
    this.lookupCache.clear();
  }

  private prepareAcknowledgement(
    threadId: string,
    requestedToken: string,
  ):
    | Exclude<RuntimeHistoryGapAcknowledgeResult, { outcome: "applied" }>
    | {
        outcome: "ready";
        descriptor: RuntimeHistoryGapDescriptor;
        currentEpoch: number;
        episodeId: string;
      } {
    const currentEpoch = this.options.currentEpoch();
    if (currentEpoch === null) {
      // Fail closed: an unarmed connection cannot preserve "the current boot's
      // touch" and must not write acknowledgement state.
      throw new RuntimePersistenceDurableStateUnavailableError(threadId, "acknowledge");
    }
    const existing = this.readNotice(threadId);
    // Idempotent retry: the stored token is the ack this request replays. It
    // wins over the current episode so a later episode B is never disturbed by
    // a retry of A. Compared by normalized identity, not raw bytes.
    if (existing && runtimeHistoryNoticeTokensEqual(existing.acknowledgedToken, requestedToken)) {
      return { outcome: "already", notice: existing };
    }
    const descriptor = this.readDescriptor(threadId);
    const requested = parseRuntimeHistoryNoticeToken(requestedToken);
    if (
      requested?.kind !== "exact" ||
      descriptor === null ||
      !runtimeHistoryNoticeTokensEqual(descriptor.token, requestedToken)
    ) {
      return { outcome: "stale", current: descriptor };
    }
    return { outcome: "ready", descriptor, currentEpoch, episodeId: requested.episodeId };
  }

  async acknowledgeNative(
    threadId: string,
    token: string,
    extras: RuntimeHistoryGapAcknowledgeExtras,
    post: PostGapAcknowledgement,
  ): Promise<RuntimeHistoryGapAcknowledgeResult> {
    const prepared = this.prepareAcknowledgement(threadId, token);
    if (prepared.outcome !== "ready") return prepared;
    const { descriptor, currentEpoch, episodeId } = prepared;
    const now = this.options.now();
    // During the commit a stale negative must never let canonical events
    // through. Invalidate again on settlement in case another lookup raced.
    this.acknowledging.add(threadId);
    let counters;
    try {
      counters = noticeCounters.parse(
        await post({
          threadId,
          currentEpoch,
          episodeId,
          reason: descriptor.reason,
          refusedEvents: descriptor.refusedEvents,
          refusedBytes: descriptor.refusedBytes,
          extraEvents: extras.pendingEvents + extras.acceptedEvents,
          extraBytes: extras.pendingBytes + extras.acceptedBytes,
          now,
        }),
      );
    } finally {
      this.acknowledging.delete(threadId);
      this.options.invalidateResolution(threadId);
      this.invalidateNotice(threadId);
    }
    if (!counters) return { outcome: "stale", current: this.readDescriptor(threadId) };
    this.cacheLookup(threadId, true);
    return {
      outcome: "applied",
      descriptor,
      supersededAcceptedEvents: extras.acceptedEvents,
      notice: {
        threadId,
        acknowledgedToken: descriptor.token,
        source: "exact",
        reason: descriptor.reason,
        lastAcknowledgedAt: now,
        ...counters,
      },
    };
  }

  /** Synchronous transaction for an offline connection without a managed writer. */
  acknowledge(
    threadId: string,
    requestedToken: string,
    extras: RuntimeHistoryGapAcknowledgeExtras,
  ): RuntimeHistoryGapAcknowledgeResult {
    const prepared = this.prepareAcknowledgement(threadId, requestedToken);
    if (prepared.outcome !== "ready") return prepared;
    const { descriptor, currentEpoch, episodeId } = prepared;
    const now = this.options.now();
    const refusedEvents = descriptor.refusedEvents + extras.pendingEvents + extras.acceptedEvents;
    const refusedBytes = descriptor.refusedBytes + extras.pendingBytes + extras.acceptedBytes;
    const notice = requireGapFixture(this.sqlite).acknowledge(
      { threadId, descriptor, episodeId, currentEpoch, now, refusedEvents, refusedBytes },
      () => {
        const row = this.readNotice(threadId);
        if (!row) throw new Error("Missing acknowledgement receipt");
        return row;
      },
    );
    if (!notice) {
      this.options.invalidateResolution(threadId);
      return { outcome: "stale", current: this.readDescriptor(threadId) };
    }
    this.cacheLookup(threadId, true);
    return {
      outcome: "applied",
      notice,
      descriptor,
      supersededAcceptedEvents: extras.acceptedEvents,
    };
  }

  /** The current derived-cache size (tests/diagnostics). */
  lookupCacheSize(): number {
    return this.lookupCache.size;
  }

  private noticeFromRow(threadId: string, row: NoticeRow): RuntimeHistoryNotice {
    const parsed = parseRuntimeHistoryNoticeToken(row.acknowledged_token);
    if (!parsed) {
      throw new RuntimePersistenceGapIdentityError(
        threadId,
        "the persisted notice token does not decode",
      );
    }
    if (row.source !== "exact" && row.source !== "suspect") {
      throw new RuntimePersistenceGapIdentityError(
        threadId,
        `the persisted notice source "${row.source}" is not a known source`,
      );
    }
    return {
      threadId,
      acknowledgedToken: row.acknowledged_token,
      source: row.source as RuntimeHistoryNoticeSource,
      reason: isKnownContaminationReason(row.reason) ? row.reason : "degraded",
      refusedEvents: row.refused_events,
      refusedBytes: row.refused_bytes,
      acknowledgedCount: row.acknowledged_count,
      firstAcknowledgedAt: row.first_acknowledged_at,
      lastAcknowledgedAt: row.last_acknowledged_at,
    };
  }

  private cacheLookup(threadId: string, hasNotice: boolean): void {
    this.lookupCache.delete(threadId);
    this.lookupCache.set(threadId, hasNotice);
    while (this.lookupCache.size > this.lookupCacheMaxEntries) {
      const oldest = this.lookupCache.keys().next().value;
      if (oldest === undefined) break;
      this.lookupCache.delete(oldest);
    }
  }
}
