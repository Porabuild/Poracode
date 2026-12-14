// Synchronous reference implementation for offline parity and fault tests.
import { getSqlite } from "./connection";
import { tryRunThreadRuntimeMutation } from "./runtimePersistenceRuntime";
import { withRuntimeBusyTimeout } from "./runtimeItemsWriter.testFixtures";
import { notifyProjectThreadDataChanged } from "./projectThreadChanges";
export function dbTruncateThreadRuntimeAfter(
  threadId: string,
  itemId: string,
): {
  truncated: boolean;
  removedCompletedTurnAnchors: string[];
} {
  return tryRunThreadRuntimeMutation(threadId, "truncate", () => {
    const sqlite = getSqlite();
    let truncated = false;
    let clearedInterruptedTurn = false;
    let removedCompletedTurnAnchors: string[] = [];
    withRuntimeBusyTimeout(() => {
      sqlite
        .transaction(() => {
          const checkpoint = sqlite
            .prepare(
              "SELECT position FROM thread_runtime_items WHERE thread_id = ? AND item_id = ?",
            )
            .get(threadId, itemId) as { position: number } | undefined;
          if (!checkpoint) return;
          // Select and delete anchored turns before deleting their tail items;
          // the shared subquery keeps both metadata and deletion scoped to this tail.
          const removedTurnAnchors = (
            sqlite
              .prepare(
                `SELECT anchor_item_id FROM thread_completed_turns
             WHERE thread_id = ?
               AND anchor_item_id IN (
                 SELECT item_id FROM thread_runtime_items
                 WHERE thread_id = ? AND position > ?
               )`,
              )
              .all(threadId, threadId, checkpoint.position) as Array<{ anchor_item_id: string }>
          ).map((row) => row.anchor_item_id);
          sqlite
            .prepare(
              `DELETE FROM thread_completed_turns
           WHERE thread_id = ? AND anchor_item_id IN (
             SELECT item_id FROM thread_runtime_items
             WHERE thread_id = ? AND position > ?
           )`,
            )
            .run(threadId, threadId, checkpoint.position);
          const deletedItems = sqlite
            .prepare("DELETE FROM thread_runtime_items WHERE thread_id = ? AND position > ?")
            .run(threadId, checkpoint.position);
          truncated = deletedItems.changes > 0;
          removedCompletedTurnAnchors = [...new Set(removedTurnAnchors)];
          if (!truncated) return;
          // A cut-off turn is always the latest one, so the rewind removed it.
          clearedInterruptedTurn =
            sqlite
              .prepare(
                "UPDATE threads SET interrupted_turn = NULL WHERE id = ? AND interrupted_turn IS NOT NULL",
              )
              .run(threadId).changes > 0;
        })
        .immediate();
    });
    if (clearedInterruptedTurn) notifyProjectThreadDataChanged();
    return { truncated, removedCompletedTurnAnchors };
  });
}
