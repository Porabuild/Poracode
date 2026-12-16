import { clearThreadDurableGapRowsInTransaction } from "./runtimeGapWrites.testFixtures";
import type Database from "@/shared/sqliteCompat";
import type { ThreadContextUsage } from "@/shared/contracts";
import type { PersistedCompletedTurn, PersistedRuntimeItem } from "./runtimeItems";
import { getSqlite } from "./connection";
import { clearThreadStreamChunks, writeItemStreams } from "./runtimeStreamStore";
import {
  externalizeRuntimeItemPayload,
  syncRuntimeItemInlineImageRefs,
} from "./runtimeInlineImages";
import {
  getRuntimeDurableGapRebaseEpoch,
  runThreadRuntimeMutation,
} from "./runtimePersistenceRuntime";
import {
  applyRuntimeEventBatchesNow,
  applyThreadRuntimeEventsNow,
  replaceThreadContextUsageInSqlite,
  threadExistsInSqlite,
  withRuntimeBusyTimeout,
} from "./runtimeItemsWriter.testFixtures";
import { bindRuntimeWriterForTests } from "./runtimeWriteBinding";

/** Only explicitly seeded standalone test connections get this reference writer. */
export function attachRuntimeFixture(sqlite: InstanceType<typeof Database>) {
  bindRuntimeWriterForTests(sqlite, {
    write: applyThreadRuntimeEventsNow,
    batch: applyRuntimeEventBatchesNow,
    replaceItems: dbReplaceThreadRuntimeItems,
    clear: dbClearThreadRuntimeItems,
    replaceSnapshot: dbReplaceThreadRuntimeSnapshot,
  });
}

/**
 * Wholesale runtime replacement. This is an authoritative rebase: the gate
 * commits the accepted prefix for a clean thread, applies the replacement, and
 * records an explicit supersede for a contaminated thread (the rebase is that
 * thread's recovery).
 */
async function dbReplaceThreadRuntimeItems(
  threadId: string,
  items: PersistedRuntimeItem[],
): Promise<void> {
  await runThreadRuntimeMutation(threadId, "replace", () => {
    const sqlite = getSqlite();
    withRuntimeBusyTimeout(() => {
      sqlite
        .transaction(() => {
          if (!threadExistsInSqlite(sqlite, threadId)) return;
          replaceThreadRuntimeItemsInSqlite(sqlite, threadId, items);
        })
        .immediate();
    });
  });
}

function replaceThreadRuntimeItemsInSqlite(
  sqlite: InstanceType<typeof Database>,
  threadId: string,
  items: PersistedRuntimeItem[],
): void {
  // Authoritative rebase: clear exact gap evidence and older-epoch touches in
  // the SAME transaction as the transcript replacement. The current boot's
  // touch is preserved when it existed, so a live producer that was launched
  // in this boot stays covered across the rebase (it re-enters through the
  // mandatory admission touch, which is a no-op while that row survives).
  clearThreadDurableGapRowsInTransaction(sqlite, threadId, getRuntimeDurableGapRebaseEpoch());
  // A wholesale replace supplies each item's complete stream text, so any
  // append-only tail left from streaming is stale and must go with it.
  const replace = sqlite.prepare(
    `INSERT INTO thread_runtime_items (thread_id, item_id, position, type, state, payload, streams, parent_item_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(thread_id, item_id) DO UPDATE SET
       position = excluded.position,
       type = excluded.type,
       state = excluded.state,
       payload = excluded.payload,
       streams = excluded.streams,
       parent_item_id = excluded.parent_item_id`,
  );
  clearThreadStreamChunks(sqlite, threadId);
  const incomingIds = new Set(items.map((it) => it.id));
  const existing = sqlite
    .prepare("SELECT item_id FROM thread_runtime_items WHERE thread_id = ?")
    .all(threadId) as Array<{ item_id: string }>;
  const removeStmt = sqlite.prepare(
    "DELETE FROM thread_runtime_items WHERE thread_id = ? AND item_id = ?",
  );
  for (const row of existing) {
    if (!incomingIds.has(row.item_id)) {
      removeStmt.run(threadId, row.item_id);
    }
  }
  for (let i = 0; i < items.length; i++) {
    const it = items[i]!;
    const { persistedPayloadJson, refs } = externalizeRuntimeItemPayload(sqlite, it.payload);
    replace.run(
      threadId,
      it.id,
      i,
      it.type,
      it.state,
      persistedPayloadJson,
      "{}",
      it.parentItemId ?? null,
    );
    syncRuntimeItemInlineImageRefs(sqlite, threadId, it.id, refs);
    writeItemStreams(sqlite, threadId, it.id, it.streams ?? {});
  }
}

/**
 * Deletion is an authoritative rebase: the gate cancels any active fence (its
 * reader settles `cancelled`), explicitly discards the thread's buffered
 * writes, and deletes the rows in one mutation. Contamination is cleared
 * because the rows are gone.
 */
async function dbClearThreadRuntimeItems(threadId: string): Promise<void> {
  await runThreadRuntimeMutation(threadId, "delete", () => {
    const sqlite = getSqlite();
    withRuntimeBusyTimeout(() => {
      sqlite
        .transaction(() => {
          sqlite.prepare("DELETE FROM thread_runtime_items WHERE thread_id = ?").run(threadId);
          // Authoritative rebase: durable gap evidence goes with the transcript
          // in the same transaction.
          clearThreadDurableGapRowsInTransaction(
            sqlite,
            threadId,
            getRuntimeDurableGapRebaseEpoch(),
          );
        })
        .immediate();
    });
  });
}

export function dbAppendThreadCompletedTurn(threadId: string, turn: PersistedCompletedTurn): void {
  // Idempotent control write (dedupe by turn timestamps); runs through the
  // controller's retrying control queue, never as a synchronous flush.
  const sqlite = getSqlite();
  withRuntimeBusyTimeout(() => {
    sqlite
      .transaction(() => {
        if (!threadExistsInSqlite(sqlite, threadId)) return;
        const duplicate = sqlite
          .prepare(
            `SELECT 1 AS ok
             FROM thread_completed_turns
             WHERE thread_id = ? AND started_at = ? AND ended_at = ?
             LIMIT 1`,
          )
          .get(threadId, turn.startedAt, turn.endedAt) as { ok: number } | undefined;
        if (duplicate) return;
        const row = sqlite
          .prepare(
            "SELECT COALESCE(MAX(idx), -1) + 1 AS idx FROM thread_completed_turns WHERE thread_id = ?",
          )
          .get(threadId) as { idx: number };
        sqlite
          .prepare(
            `INSERT INTO thread_completed_turns
             (thread_id, idx, started_at, ended_at, anchor_item_id)
           VALUES (?, ?, ?, ?, ?)`,
          )
          .run(threadId, row.idx, turn.startedAt, turn.endedAt, turn.anchorItemId);
      })
      .immediate();
  });
}

export function dbReplaceThreadCompletedTurns(
  threadId: string,
  turns: PersistedCompletedTurn[],
): void {
  const sqlite = getSqlite();
  withRuntimeBusyTimeout(() => {
    sqlite
      .transaction(() => {
        if (!threadExistsInSqlite(sqlite, threadId)) return;
        replaceThreadCompletedTurnsInSqlite(sqlite, threadId, turns);
      })
      .immediate();
  });
}

/**
 * Apply a snapshot replacement without the per-thread gate. Only the
 * controller's mutation gate may call this, from inside a granted `replace`/
 * `reset` mutation, because the gate already committed the accepted prefix (or
 * explicitly superseded it for a contaminated rebase).
 */
export function replaceThreadRuntimeSnapshotUnchecked(
  threadId: string,
  items: PersistedRuntimeItem[],
  turns: PersistedCompletedTurn[],
  contextUsage: ThreadContextUsage | null | undefined,
): void {
  const sqlite = getSqlite();
  withRuntimeBusyTimeout(() => {
    sqlite
      .transaction(() => {
        if (!threadExistsInSqlite(sqlite, threadId)) return;
        replaceThreadRuntimeItemsInSqlite(sqlite, threadId, items);
        replaceThreadCompletedTurnsInSqlite(sqlite, threadId, turns);
        if (contextUsage !== undefined) {
          replaceThreadContextUsageInSqlite(sqlite, threadId, contextUsage);
        }
      })
      .immediate();
  });
}

/**
 * Snapshot replacement. This is an authoritative rebase: the gate commits the
 * accepted prefix for a clean thread, applies the replacement, and records an
 * explicit supersede for a contaminated thread (the reset is that thread's
 * recovery). A failed replacement keeps both the pending prefix and the
 * contamination.
 */
async function dbReplaceThreadRuntimeSnapshot(
  threadId: string,
  items: PersistedRuntimeItem[],
  turns: PersistedCompletedTurn[],
  contextUsage: ThreadContextUsage | null | undefined,
): Promise<void> {
  await runThreadRuntimeMutation(threadId, "replace", () =>
    replaceThreadRuntimeSnapshotUnchecked(threadId, items, turns, contextUsage),
  );
}

function replaceThreadCompletedTurnsInSqlite(
  sqlite: InstanceType<typeof Database>,
  threadId: string,
  turns: PersistedCompletedTurn[],
): void {
  const insert = sqlite.prepare(
    `INSERT INTO thread_completed_turns (thread_id, idx, started_at, ended_at, anchor_item_id)
       VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(thread_id, idx) DO UPDATE SET
       started_at = excluded.started_at,
       ended_at = excluded.ended_at,
       anchor_item_id = excluded.anchor_item_id`,
  );
  const remove = sqlite.prepare(
    "DELETE FROM thread_completed_turns WHERE thread_id = ? AND idx >= ?",
  );
  remove.run(threadId, turns.length);
  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i]!;
    insert.run(threadId, i, turn.startedAt, turn.endedAt, turn.anchorItemId ?? null);
  }
}
