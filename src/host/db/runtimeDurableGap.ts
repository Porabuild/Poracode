import { toError } from "@/shared/errorMessage";
import { requireGapFixture, requireEvidence } from "./runtimeGapBinding";
import type Database from "@/shared/sqliteCompat";
import { isManagedProfileConnection, type ProfileConnection } from "./profileConnection";
import { RUNTIME_HISTORY_NOTICE_REASONS } from "@/shared/runtimeHistoryNotice";
import {
  RuntimePersistenceUnknownThreadError,
  type RuntimeContaminationReason,
} from "./runtimePersistenceTypes";

/**
 * Durable canonical-gap reads and derived caches. Synchronous writes require an explicit test fixture.
 * Managed hosts adopt the epoch committed by hostd on its private connection.
 *
 * Contract (see `docs/versioning-history.md`, B1 ratification):
 * - `arm()` commits the boot's root epoch with `armed = 1` before any canonical
 *   event can be admitted; `touch(T)` commits one row per thread per boot
 *   before the first accepted event of that thread in that boot.
 * - `resolve(T)` is bounded and read-only: one indexed lookup. It never
 *   writes or arms, and ignores restart markers without a recorded refusal.
 * - `persistGap` writes exact refusal evidence and throws on storage failure;
 *   the connection owner turns that into a bounded pending obligation. The
 *   first insert of a gap row allocates a persisted random UUID `episode_id`;
 *   accumulation preserves it, so a new episode after acknowledgment, reset, or
 *   delete always gets a fresh identity even under a frozen/backward clock.
 * - `disarmAfterCleanClose` deletes only this boot's touches and clears the
 *   armed flag in one transaction. It is a no-op when this boot never armed:
 *   a boot that could not arm must not erase the prior unclean state.
 * - A surviving touch alone does not prove lost history. Only an exact gap
 *   row blocks transcript reads or admission after a restart.
 */

const EPOCH_ROW_ID = 1;

export type RuntimeDurableGapDatabase = ProfileConnection;

const SELECT_EPOCH_ROW = "SELECT epoch, armed FROM runtime_persistence_epoch WHERE id = ?";

/** Derived resolution cache bound; entries are recomputable, never evidence. */
export const RUNTIME_DURABLE_GAP_RESOLUTION_CACHE_MAX_ENTRIES = 4_096;
/** Pending-obligation reserve bounds (evidence, never evicted). */
export const RUNTIME_DURABLE_GAP_PENDING_MAX_THREADS = 4_096;
export const RUNTIME_DURABLE_GAP_PENDING_MAX_BYTES = 1024 * 1024;
export const RUNTIME_DURABLE_GAP_PENDING_ENTRY_OVERHEAD_BYTES = 64;

/**
 * Persisted-reason classification, built from the shared reason tuple so a new
 * reason cannot be added to the wire vocabulary while this parser stays stale.
 * The tuple-derived union makes coverage exhaustive by construction.
 */
const KNOWN_CONTAMINATION_REASONS: ReadonlySet<string> = new Set(RUNTIME_HISTORY_NOTICE_REASONS);

export function isKnownContaminationReason(value: string): value is RuntimeContaminationReason {
  return KNOWN_CONTAMINATION_REASONS.has(value);
}

export interface RuntimeDurableGapBoot {
  /** Persisted epoch after bind (before this boot's arm). */
  readonly epoch: number;
  /** The prior boot did not cleanly close. */
  readonly priorArmed: boolean;
  readonly priorEpoch: number;
}

export interface RuntimeDurableGapBindResult {
  readonly boot: RuntimeDurableGapBoot;
  /** Root arm committed for this boot. `bind` itself never arms. */
  readonly armed: boolean;
  readonly error?: unknown;
}

export type RuntimeDurableGapResolution =
  | { kind: "clean" }
  | {
      kind: "exact";
      reason: RuntimeContaminationReason;
      refusedEvents: number;
      refusedBytes: number;
      epoch: number;
      unknownReason: boolean;
      /**
       * Persisted random UUID episode identity. `null` only for corrupt state
       * (a row predating the migration that was never backfilled): descriptor
       * readers refuse typed instead of minting an unverifiable token, while
       * admission still treats the row as exact evidence.
       */
      episodeId: string | null;
      createdAt: number;
    }
  | { kind: "error"; error: unknown };

/**
 * Decider-facing port. `runtimePersistenceAdmission` owns the ordering
 * (resolve -> touch -> enqueue); the store owns every SQL statement. A port
 * with no bound database is inert, which keeps direct controller unit harnesses
 * (an injected writer, no SQLite) behaviorally unchanged.
 */
export interface RuntimeDurableGapPort {
  /** Arm the boot if needed, then commit `touch(T)`; throws on storage failure. */
  armThread(threadId: string): void;
  /** Bounded read-only resolution, cached per boot; never throws. */
  resolve(threadId: string): RuntimeDurableGapResolution;
  /** Exact refusal evidence; never throws (records a pending obligation instead). */
  recordGap(
    threadId: string,
    reason: RuntimeContaminationReason,
    refusedEvents: number,
    refusedBytes: number,
    renewEpisode?: boolean,
  ): void;
  /** Classified health failure for a port operation that could not commit. */
  reportFailure(error: unknown): void;
}

export interface RuntimeDurableGapStoreOptions {
  now?: () => number;
  resolutionCacheMaxEntries?: number;
}

export class RuntimeDurableGapStore {
  private readonly now: () => number;
  private readonly resolutionCacheMaxEntries: number;
  private readonly resolutionCache = new Map<string, RuntimeDurableGapResolution>();
  /** Threads whose current-epoch touch committed in this boot (derived cache). */
  private readonly touchedThreads = new Set<string>();
  private sqlite: ProfileConnection | null = null;
  private bindError: unknown;
  private boot: RuntimeDurableGapBoot = { epoch: 0, priorArmed: false, priorEpoch: 0 };
  /** Boot epoch used by read-only resolution before/without an arm. */
  private virtualEpoch: number | null = null;
  private currentEpoch: number | null = null;
  private armed = false;

  constructor(options: RuntimeDurableGapStoreOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.resolutionCacheMaxEntries =
      options.resolutionCacheMaxEntries ?? RUNTIME_DURABLE_GAP_RESOLUTION_CACHE_MAX_ENTRIES;
  }

  /**
   * Read the singleton epoch row for a connection. Never throws and never
   * writes: a read failure is reported so the owner can enter the typed
   * degraded state while reads still resolve durably where possible.
   */
  bind(sqlite: ProfileConnection): RuntimeDurableGapBindResult {
    this.sqlite = sqlite;
    this.bindError = undefined;
    this.currentEpoch = null;
    this.armed = false;
    this.resolutionCache.clear();
    this.touchedThreads.clear();
    try {
      if (isManagedProfileConnection(sqlite)) {
        if (!sqlite.open) throw new Error("Runtime profile connection is closed.");
        const epoch = sqlite.epoch.epoch;
        this.boot = { epoch, priorArmed: true, priorEpoch: epoch };
        this.virtualEpoch = epoch;
        return { boot: this.boot, armed: false };
      }
      const row = sqlite.prepare(SELECT_EPOCH_ROW).get(EPOCH_ROW_ID) as
        | { epoch: number; armed: number }
        | undefined;
      const epoch = row?.epoch ?? 0;
      const priorArmed = (row?.armed ?? 0) === 1;
      this.boot = { epoch, priorArmed, priorEpoch: epoch };
      // Attribute a gap recorded before this connection arms to its next boot
      // epoch when the prior boot did not cleanly close. Binding never writes.
      this.virtualEpoch = priorArmed ? epoch + 1 : epoch;
      return { boot: this.boot, armed: false };
    } catch (error) {
      this.bindError = error;
      this.boot = { epoch: 0, priorArmed: false, priorEpoch: 0 };
      this.virtualEpoch = null;
      return { boot: this.boot, armed: false, error };
    }
  }

  /** Read-only boot metadata (diagnostics/tests). */
  getBindResult(): RuntimeDurableGapBindResult {
    return {
      boot: this.boot,
      armed: this.armed,
      ...(this.bindError !== undefined ? { error: this.bindError } : {}),
    };
  }

  isArmed(): boolean {
    return this.armed;
  }

  getCurrentEpoch(): number | null {
    return this.armed ? this.currentEpoch : null;
  }

  /**
   * Commit this boot's epoch with `armed = 1`. One UPSERT per boot. Throws on
   * storage failure; the caller keeps the boot unarmed so no canonical event
   * can be accepted.
   */
  arm(): void {
    const sqlite = this.requireBound();
    const now = this.now();
    requireGapFixture(sqlite).arm(now);
    const row = sqlite.prepare(SELECT_EPOCH_ROW).get(EPOCH_ROW_ID) as
      | { epoch: number; armed: number }
      | undefined;
    if (!row || row.armed !== 1) {
      throw new Error("Runtime durable-gap epoch arm did not commit.");
    }
    this.rememberArm(row.epoch);
  }

  adoptNativeEpoch(epoch: number): void {
    const sqlite = this.requireProfileConnection();
    if (this.boot.epoch !== epoch || !this.boot.priorArmed)
      throw new Error("Runtime epoch receipt does not match the active database.");
    if (isManagedProfileConnection(sqlite) && sqlite.epoch.epoch !== epoch)
      throw new Error("Runtime epoch receipt does not match the managed profile.");
    this.rememberArm(epoch);
  }

  private rememberArm(epoch: number): void {
    this.boot = { epoch, priorArmed: false, priorEpoch: epoch };
    this.currentEpoch = epoch;
    this.armed = true;
    this.resolutionCache.clear();
    this.touchedThreads.clear();
  }

  /** Arm the boot if it is not armed yet; a retry is safe and idempotent. */
  ensureArmed(): void {
    if (this.armed) return;
    this.arm();
  }

  /**
   * Commit `touch(T, currentEpoch)` before the thread's first accepted event.
   * Requires an armed boot: the caller must have armed first, so acceptance
   * can never precede the epoch row. A thread with no `threads` row is refused
   * typed before any write: canonical evidence cannot be attached to a thread
   * that does not exist, and a gap row could never commit for it.
   */
  touch(threadId: string): void {
    const sqlite = this.requireBound();
    const epoch = this.requireArmedEpoch();
    // One write per thread per boot: the committed touch is the evidence, so a
    // later admission in the same boot is a cache hit and adds no SQL. The
    // existence probe also runs at most once per thread per boot.
    if (this.touchedThreads.has(threadId)) return;
    this.assertKnownThread(threadId);
    requireGapFixture(sqlite).touch(threadId, epoch, this.now());
    this.touchedThreads.add(threadId);
    this.resolutionCache.delete(threadId);
  }

  /**
   * Bounded, read-only resolution for one thread. Only recorded refusal
   * evidence blocks history; surviving touches alone do not prove a gap.
   */
  resolve(threadId: string): RuntimeDurableGapResolution {
    const cached = this.resolutionCache.get(threadId);
    if (cached) {
      this.resolutionCache.delete(threadId);
      this.resolutionCache.set(threadId, cached);
      return cached;
    }
    const sqlite = this.sqlite;
    if (!sqlite || this.bindError !== undefined) {
      return {
        kind: "error",
        error: this.bindError ?? new Error("Runtime durable-gap store is not bound."),
      };
    }
    try {
      const gap = requireEvidence(sqlite).gap(threadId);
      let resolution: RuntimeDurableGapResolution;
      if (gap) {
        resolution = {
          kind: "exact",
          reason: isKnownContaminationReason(gap.reason) ? gap.reason : "degraded",
          refusedEvents: gap.refused_events,
          refusedBytes: gap.refused_bytes,
          epoch: gap.epoch,
          unknownReason: !isKnownContaminationReason(gap.reason),
          episodeId: gap.episode_id,
          createdAt: gap.created_at,
        };
      } else {
        resolution = { kind: "clean" };
      }
      this.cacheResolution(threadId, resolution);
      return resolution;
    } catch (error) {
      return { kind: "error", error };
    }
  }

  /**
   * Commit exact gap evidence. One UPSERT per refusal; counts accumulate while
   * the same gap survives, and the first insert allocates the persisted random
   * UUID episode identity. A concurrent zero-count reset loss renews that identity. Throws on storage
   * failure (the caller owns the bounded pending obligation).
   */
  persistGap(
    threadId: string,
    reason: RuntimeContaminationReason,
    refusedEvents: number,
    refusedBytes: number,
    renewEpisode = false,
  ): void {
    const sqlite = this.requireBound();
    const epoch = this.armed ? (this.currentEpoch ?? 0) : (this.virtualEpoch ?? 0);
    requireGapFixture(sqlite).persist(
      threadId,
      reason,
      refusedEvents,
      refusedBytes,
      epoch,
      this.now(),
      renewEpisode,
    );
    this.resolutionCache.delete(threadId);
  }

  /**
   * Clean-close finalize: delete this boot's touches and clear the armed flag in
   * one transaction. No-op when this boot never armed (the prior unclean state
   * must survive a boot that could not itself arm).
   */
  disarmAfterCleanClose(): void {
    if (!this.armed || this.currentEpoch === null) return;
    const sqlite = this.requireBound();
    const epoch = this.currentEpoch;
    requireGapFixture(sqlite).disarm(epoch);
    this.armed = false;
    this.currentEpoch = null;
    this.resolutionCache.clear();
    this.touchedThreads.clear();
  }

  assertKnownThread(threadId: string): void {
    if (!requireEvidence(this.requireProfileConnection()).hasThread(threadId))
      throw new RuntimePersistenceUnknownThreadError(threadId);
  }

  /** After an applied authoritative rebase: drop only the derived cache entry. */
  forgetThread(threadId: string): void {
    this.resolutionCache.delete(threadId);
    this.touchedThreads.delete(threadId);
  }

  /** True when the resolution cache currently holds the thread (tests). */
  hasCachedResolution(threadId: string): boolean {
    return this.resolutionCache.has(threadId);
  }

  private cacheResolution(threadId: string, resolution: RuntimeDurableGapResolution): void {
    this.resolutionCache.set(threadId, resolution);
    while (this.resolutionCache.size > this.resolutionCacheMaxEntries) {
      const oldest = this.resolutionCache.keys().next().value;
      if (oldest === undefined) break;
      this.resolutionCache.delete(oldest);
    }
  }

  private requireBound(): InstanceType<typeof Database> {
    const profile = this.requireProfileConnection();
    if (isManagedProfileConnection(profile))
      throw new Error("Managed runtime evidence requires the native host.");
    return profile;
  }

  private requireProfileConnection(): ProfileConnection {
    if (!this.sqlite || this.bindError !== undefined) {
      throw toError(this.bindError ?? new Error("Runtime durable-gap store is not bound."));
    }
    if (!this.sqlite.open) throw new Error("Runtime profile connection is closed.");
    return this.sqlite;
  }

  private requireArmedEpoch(): number {
    if (!this.armed || this.currentEpoch === null) {
      throw new Error(
        "Runtime durable-gap boot is not armed; a touch requires the root arm first.",
      );
    }
    return this.currentEpoch;
  }
}

/**
 * Ownership identity for pending obligations. Same file path (including the
 * in-memory sentinel) is the same durable root: an obligation recorded on one
 * handle may be flushed into a later handle for the same root, but a process-
 * global reserve must never write one root's obligation into another root that
 * happens to reuse a thread id.
 */
export function identityOfRuntimeDatabase(sqlite: ProfileConnection): unknown {
  const name = (sqlite as { name?: unknown }).name;
  return typeof name === "string" && name.length > 0 ? name : sqlite;
}
