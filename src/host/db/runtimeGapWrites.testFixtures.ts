import type Database from "@/shared/sqliteCompat";
import { randomUUID } from "node:crypto";
import { bindGapFixture, bindEvidence, type NoticeRow, type GapRow } from "./runtimeGapBinding";

const EPOCH_ROW_ID = 1;
const DELETE_GAP_BY_EPISODE =
  "DELETE FROM thread_runtime_gaps WHERE thread_id = ? AND episode_id = ?";
const DELETE_FOREIGN_TOUCHES =
  "DELETE FROM thread_runtime_epoch_touches WHERE thread_id = ? AND epoch != ?";
const UPSERT_NOTICE = `INSERT INTO thread_runtime_gap_notices
     (thread_id, acknowledged_token, source, reason, refused_events, refused_bytes,
      acknowledged_count, first_acknowledged_at, last_acknowledged_at)
   VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
 ON CONFLICT(thread_id) DO UPDATE SET
   acknowledged_token = excluded.acknowledged_token,
   source = excluded.source,
   reason = excluded.reason,
   refused_events = thread_runtime_gap_notices.refused_events + excluded.refused_events,
   refused_bytes = thread_runtime_gap_notices.refused_bytes + excluded.refused_bytes,
   acknowledged_count = thread_runtime_gap_notices.acknowledged_count + 1,
   last_acknowledged_at = excluded.last_acknowledged_at`;

/** Internal rollback signal for the (single-threaded) episode-change guard. */
class EpisodeChangedRollback extends Error {}

const SELECT_NOTICE_ROW =
  "SELECT acknowledged_token, source, reason, refused_events, refused_bytes, acknowledged_count, first_acknowledged_at, last_acknowledged_at FROM thread_runtime_gap_notices WHERE thread_id = ?";
const SELECT_NOTICE_EXISTS = "SELECT 1 AS ok FROM thread_runtime_gap_notices WHERE thread_id = ?";
const SELECT_GAP_ROW =
  "SELECT reason, refused_events, refused_bytes, epoch, created_at, episode_id FROM thread_runtime_gaps WHERE thread_id = ?";
const SELECT_THREAD_ROW = "SELECT 1 AS ok FROM threads WHERE id = ?";

export function attachEvidenceFixture(sqlite: InstanceType<typeof Database>) {
  bindEvidence(sqlite, {
    gap: (id) => sqlite.prepare(SELECT_GAP_ROW).get(id) as GapRow | undefined,
    notice: (id) => sqlite.prepare(SELECT_NOTICE_ROW).get(id) as NoticeRow | undefined,
    hasNotice: (id) => sqlite.prepare(SELECT_NOTICE_EXISTS).get(id) !== undefined,
    hasThread: (id) => sqlite.prepare(SELECT_THREAD_ROW).get(id) !== undefined,
  });
}
export function attachGapFixture(sqlite: InstanceType<typeof Database>) {
  attachEvidenceFixture(sqlite);
  bindGapFixture(sqlite, {
    arm(now) {
      withScopedBusyTimeout(sqlite, () =>
        sqlite.transaction(() => {
          sqlite
            .prepare(
              `INSERT INTO runtime_persistence_epoch (id, epoch, armed, armed_at)
                 VALUES (?, 1, 1, ?)
               ON CONFLICT(id) DO UPDATE SET epoch = epoch + 1, armed = 1, armed_at = excluded.armed_at`,
            )
            .run(EPOCH_ROW_ID, now);
        })(),
      );
    },
    touch(threadId, epoch, now) {
      withScopedBusyTimeout(sqlite, () => {
        sqlite
          .prepare(
            `INSERT INTO thread_runtime_epoch_touches (thread_id, epoch, touched_at)
             VALUES (?, ?, ?)
           ON CONFLICT(thread_id, epoch) DO NOTHING`,
          )
          .run(threadId, epoch, now);
      });
    },
    persist(threadId, reason, refusedEvents, refusedBytes, epoch, now, renewEpisode) {
      withScopedBusyTimeout(sqlite, () => {
        sqlite
          .prepare(
            `INSERT INTO thread_runtime_gaps
             (thread_id, reason, refused_events, refused_bytes, epoch, created_at, episode_id)
             VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(thread_id) DO UPDATE SET
             reason = excluded.reason,
             refused_events = thread_runtime_gaps.refused_events + excluded.refused_events,
             refused_bytes = thread_runtime_gaps.refused_bytes + excluded.refused_bytes,
             episode_id = CASE WHEN ? THEN excluded.episode_id ELSE thread_runtime_gaps.episode_id END,
             epoch = excluded.epoch`,
          )
          .run(
            threadId,
            reason,
            refusedEvents,
            refusedBytes,
            epoch,
            now,
            randomUUID(),
            Number(renewEpisode),
          );
      });
    },
    disarm(epoch) {
      withScopedBusyTimeout(sqlite, () => {
        sqlite.transaction(() => {
          sqlite.prepare("DELETE FROM thread_runtime_epoch_touches WHERE epoch = ?").run(epoch);
          sqlite
            .prepare("UPDATE runtime_persistence_epoch SET armed = 0, armed_at = NULL WHERE id = ?")
            .run(EPOCH_ROW_ID);
        })();
      });
    },
    acknowledge(
      { threadId, descriptor, episodeId, currentEpoch, now, refusedEvents, refusedBytes },
      read,
    ) {
      try {
        return withScopedBusyTimeout(sqlite, () =>
          sqlite.transaction(() => {
            const deleted = sqlite.prepare(DELETE_GAP_BY_EPISODE).run(threadId, episodeId).changes;
            if (deleted !== 1) throw new EpisodeChangedRollback();
            sqlite.prepare(DELETE_FOREIGN_TOUCHES).run(threadId, currentEpoch);
            sqlite
              .prepare(UPSERT_NOTICE)
              .run(
                threadId,
                descriptor.token,
                descriptor.source,
                descriptor.reason,
                refusedEvents,
                refusedBytes,
                now,
                now,
              );
            return read();
          })(),
        );
      } catch (error) {
        if (error instanceof EpisodeChangedRollback) return null;
        throw error;
      }
    },
  });
}

/**
 * Join an authoritative-rebase transaction that the caller already owns. Exact
 * gap evidence is always cleared; this boot's touch is preserved when it
 * existed before the transaction so a live producer stays covered (the parent's
 * stronger invariant), while touches from the crashed/older epochs are
 * removed. `currentEpoch` is the runtime owner's armed boot epoch, or null when
 * no boot has armed (clear every touch).
 */
export function clearThreadDurableGapRowsInTransaction(
  sqlite: InstanceType<typeof Database>,
  threadId: string,
  currentEpoch: number | null,
): void {
  withScopedBusyTimeout(sqlite, () => {
    sqlite.prepare("DELETE FROM thread_runtime_gaps WHERE thread_id = ?").run(threadId);
    sqlite
      .prepare(
        "DELETE FROM thread_runtime_epoch_touches WHERE thread_id = ? AND (? IS NULL OR epoch != ?)",
      )
      .run(threadId, currentEpoch, currentEpoch);
  });
}

/**
 * Run a durable write with a short scoped busy timeout and restore the
 * connection's previous value. The host is single-threaded and synchronous, so
 * no other writer observes the temporary value; admission can then refuse
 * typed on contention instead of blocking a producer batch for the full
 * connection patience. Exported so the notice/acknowledgement store shares the
 * exact same write-contention policy.
 */
export function withScopedBusyTimeout<T>(
  sqlite: InstanceType<typeof Database>,
  operation: () => T,
): T {
  let previous: number | undefined;
  try {
    const read = sqlite.pragma("busy_timeout", { simple: true });
    previous = typeof read === "number" ? read : undefined;
  } catch {
    previous = undefined;
  }
  try {
    sqlite.pragma("busy_timeout = 0");
    return operation();
  } finally {
    if (previous !== undefined) {
      try {
        sqlite.pragma(`busy_timeout = ${previous}`);
      } catch {
        // The connection is gone; nothing to restore.
      }
    }
  }
}
