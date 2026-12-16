import { attachRuntimeFixture } from "./runtimeMutations.testFixtures";
import type { Thread } from "@/shared/contracts";
import { normalizeProviderRuntimeSelection } from "@/shared/providerRuntimeSelection";
import { getSqlite } from "./connection";
import { dbAssertNoRunningCheckpointRevert } from "./checkpointAdmission.testFixtures";
import { forgetMainCreatedThread, noteMainCreatedThread } from "./mainCreatedThreads.testFixtures";
import { notifyProjectThreadDataChanged } from "./projectThreadChanges";
import { notifyThreadsDeleted } from "./deletedThreadNotifications";
import type { CatalogIntentCommittedSignal } from "./catalogIntents";
import { rowToThread, type ThreadRow } from "./rowMappers";
import { dbDiscardThreadRuntimeWrites } from "./runtimeItems";
import { forgetRuntimeThreadDurableGap } from "./runtimePersistenceRuntime";
import { prepareThreadUpsertStatement, runThreadUpsert } from "./upsertStatements";

export function dbUpsertThread(
  thread: Thread,
  sortOrder: number,
  onCatalogCommitted?: CatalogIntentCommittedSignal,
  /**
   * Host-owned cut-off marker, committed with the row so a crash cannot keep
   * one without the other. Absent leaves the stored marker alone.
   */
  interruptedTurn?: Thread["interruptedTurn"] | "stopped" | null,
): void {
  const sqlite = getSqlite();
  attachRuntimeFixture(sqlite);
  sqlite
    .transaction(() => {
      // A row main inserts on its own is invisible to the renderer's store until the
      // forwarded command reaches it, so shield it from `dbSyncAll`'s delete pass
      // (see mainCreatedThreads). Keep the row and ownership marker atomic across
      // the desktop/backend-host database connections.
      const isNewRow =
        sqlite.prepare("SELECT 1 FROM threads WHERE id = ?").get(thread.id) === undefined;
      const options = {
        writeThreadStatusSource: true,
        writeErrorMessage: true,
      };
      runThreadUpsert(prepareThreadUpsertStatement(sqlite, options), thread, sortOrder, options);
      if (isNewRow) noteMainCreatedThread(thread.id);
      if (interruptedTurn !== undefined) {
        updateThreadInterruptedTurn(sqlite, thread.id, interruptedTurn);
      }
    })
    .immediate();
  onCatalogCommitted?.();
  notifyProjectThreadDataChanged();
}

/** Only the host's provider switch may replace a saved owner, including a retired one. */
export function dbRetargetThread(
  threadId: string,
  update: (current: Thread) => Thread | undefined,
): Thread | undefined {
  const sqlite = getSqlite();
  const changed = sqlite
    .transaction(() => {
      const row = sqlite.prepare("SELECT * FROM threads WHERE id = ?").get(threadId) as
        | ThreadRow
        | undefined;
      if (!row) return undefined;
      const replacement = update(rowToThread(row));
      if (!replacement) return undefined;
      const thread = normalizeProviderRuntimeSelection(replacement);
      const options = {
        runtimeOwner: "retarget",
        writeThreadStatusSource: true,
        writeErrorMessage: true,
      } as const;
      runThreadUpsert(
        prepareThreadUpsertStatement(sqlite, options),
        thread,
        row.sort_order,
        options,
      );
      updateThreadInterruptedTurn(sqlite, threadId, null);
      return thread;
    })
    .immediate();
  if (changed) notifyProjectThreadDataChanged();
  return changed;
}

function updateThreadInterruptedTurn(
  sqlite: ReturnType<typeof getSqlite>,
  threadId: string,
  value: Thread["interruptedTurn"] | "stopped" | null,
): boolean {
  const result = sqlite
    .prepare("UPDATE threads SET interrupted_turn = ? WHERE id = ? AND interrupted_turn IS NOT ?")
    .run(value ?? null, threadId, value ?? null);
  return result.changes > 0;
}

export function dbDeleteThread(threadId: string): void {
  // A running compound checkpoint revert holds the per-thread mutation lock
  // and its journal row is that claim's durable form: deleting mid-revert
  // would let the revert's file-restore phase run into a deleted project, so
  // the delete refuses loudly until the operation settles.
  dbAssertNoRunningCheckpointRevert([threadId]);
  getSqlite().prepare("DELETE FROM threads WHERE id = ?").run(threadId);
  // The single-statement delete has committed; announce it so the composition's
  // reclaimer can retire the thread's attachment directory. A later bookkeeping
  // failure must not suppress the notification.
  notifyThreadsDeleted([threadId]);
  dbDiscardThreadRuntimeWrites(threadId);
  // The delete cascades the durable gap/touch rows; drop the in-memory
  // contamination, touch decision, and pending obligation too so a reused
  // thread id cannot inherit stale evidence.
  forgetRuntimeThreadDurableGap(threadId);
  forgetMainCreatedThread(threadId);
  notifyProjectThreadDataChanged();
}
