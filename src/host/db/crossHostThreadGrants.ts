import { parseCrossHostThreadReference } from "@/shared/contracts/appCrossHostThreadRead";
import { getSqlite } from "./connection";

/** Durable, exact-reference grants for user prompt deliveries. No connection credentials are stored. */
export function dbGrantCrossHostThreadReads(
  receivingThreadId: string,
  references: readonly string[],
  sourceItemId: string,
  grantId: string,
): void {
  const sqlite = getSqlite();
  const insert = sqlite.prepare(`
    INSERT OR IGNORE INTO thread_cross_host_read_grants
      (receiving_thread_id, foreign_thread_ref, source_host_id, source_thread_id, source_item_id, grant_id, state, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)
  `);
  sqlite
    .transaction(() => {
      const localThread = sqlite.prepare("SELECT 1 FROM threads WHERE id = ?");
      for (const reference of references) {
        const source = parseCrossHostThreadReference(reference);
        if (!source) throw new Error("Invalid cross-host thread reference.");
        if (localThread.get(reference)) continue;
        insert.run(
          receivingThreadId,
          reference,
          source.sourceHostId,
          source.sourceThreadId,
          sourceItemId,
          grantId,
          new Date().toISOString(),
        );
      }
    })
    .immediate();
}

/** Promote only the exact pending attempt after the provider or PTY admits it. */
export function dbActivateCrossHostThreadReads(receivingThreadId: string, grantId: string): void {
  getSqlite()
    .prepare(
      "UPDATE thread_cross_host_read_grants SET state = 'active' WHERE receiving_thread_id = ? AND grant_id = ? AND state = 'pending'",
    )
    .run(receivingThreadId, grantId);
}

/** Revoke only one undelivered attempt, retaining active grants. */
export function dbRevokeCrossHostThreadReads(receivingThreadId: string, grantId: string): void {
  getSqlite()
    .prepare(
      "DELETE FROM thread_cross_host_read_grants WHERE receiving_thread_id = ? AND grant_id = ? AND state = 'pending'",
    )
    .run(receivingThreadId, grantId);
}

/** Pending deliveries are never carried across an owner restart or retirement. */
export function dbDiscardPendingCrossHostThreadReads(receivingThreadId?: string): void {
  const sqlite = getSqlite();
  if (receivingThreadId === undefined)
    sqlite.prepare("DELETE FROM thread_cross_host_read_grants WHERE state = 'pending'").run();
  else
    sqlite
      .prepare(
        "DELETE FROM thread_cross_host_read_grants WHERE receiving_thread_id = ? AND state = 'pending'",
      )
      .run(receivingThreadId);
}

export function dbHasPendingCrossHostThreadReadGrant(
  receivingThreadId: string,
  reference: string,
): boolean {
  return (
    getSqlite()
      .prepare(
        "SELECT 1 FROM thread_cross_host_read_grants WHERE receiving_thread_id = ? AND foreign_thread_ref = ? AND state = 'pending' LIMIT 1",
      )
      .get(receivingThreadId, reference) !== undefined
  );
}

export function dbHasCrossHostThreadReadGrant(
  receivingThreadId: string,
  reference: string,
): boolean {
  return (
    getSqlite()
      .prepare(`
    SELECT 1 FROM thread_cross_host_read_grants
    WHERE receiving_thread_id = ? AND foreign_thread_ref = ? AND state = 'active' LIMIT 1
  `)
      .get(receivingThreadId, reference) !== undefined
  );
}
