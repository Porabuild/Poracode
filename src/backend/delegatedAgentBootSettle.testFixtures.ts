// Offline tests exercise the same Rust operations without a managed daemon.
import type { RuntimeEvent } from "@/shared/contracts";
import { getSqlite } from "@/host/db/connection";
import { runRustWriterBatchSync } from "@/host/db/rustWriter";
import { getAsyncDatabaseWrites } from "@/host/db/asyncWrites";
import {
  runThreadRuntimeMutation,
  tryRunThreadRuntimeMutation,
} from "@/host/db/runtimePersistenceRuntime";
import {
  captures,
  committed,
  inventory,
  settlement,
  settlementReport,
  type DelegatedAgentBootSettleReport,
} from "./delegatedAgentBootSettle";

// Only for direct database harnesses. Use the same Rust operations via the
// batch transport, never opening a second writer for a managed connection.
function direct(op: string, params: Record<string, unknown>) {
  if (getAsyncDatabaseWrites()) throw new Error("Cannot open a second recovery writer.");
  const db = getSqlite();
  if (
    db.memory ||
    db.inTransaction ||
    (op === "settle_delegated_runs" && (db.readonly || db.pragma("query_only", { simple: true })))
  )
    throw new Error("Recovery requires a writable, committed file database.");
  return runRustWriterBatchSync(db.name, [{ op, params }])[0];
}

function settleCapturedRows(threadId: string, itemIds: ReadonlySet<string>): RuntimeEvent[] {
  return committed(
    threadId,
    itemIds,
    direct("settle_delegated_runs", settlement(threadId, itemIds)),
  );
}

export function settleOrphanedDelegatedAgentRuns(
  includeLegacyCompleted = true,
): DelegatedAgentBootSettleReport {
  const result = settlementReport();
  const rows = captures.parse(direct("capture_delegated_runs", inventory(includeLegacyCompleted)));
  for (const row of rows) {
    const threadId = row.threadId;
    const itemIds = new Set(row.itemIds);
    try {
      result.applied(
        threadId,
        tryRunThreadRuntimeMutation(threadId, "truncate", () =>
          settleCapturedRows(threadId, itemIds),
        ),
      );
    } catch (error) {
      result.refused(threadId, itemIds, error);
    }
  }
  return result.report;
}

/** Queue behind existing access owners, retaining the scheduler's bounded wait. */
export function settleDeferredDelegatedAgentRuns(
  threadId: string,
  itemIds: ReadonlySet<string>,
  isActive: () => boolean,
): Promise<RuntimeEvent[]> {
  return runThreadRuntimeMutation(threadId, "truncate", () =>
    isActive() ? settleCapturedRows(threadId, itemIds) : [],
  );
}
