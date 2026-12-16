import { z } from "zod";
import type { RuntimeEvent } from "@/shared/contracts";
import { msg } from "@/shared/messages";
import { notifyRuntimeItemsCommitted } from "@/host/db/runtimeItemCommitListeners";
import {
  RuntimePersistenceBusyError,
  RuntimePersistenceContaminatedError,
} from "@/host/db/runtimePersistenceTypes";
import { getAsyncDatabaseWrites, type AsyncDatabaseWrites } from "@/host/db/asyncWrites";
import {
  getRuntimeDurableGapRebaseEpoch,
  pendingRuntimeItemPayloadEvents,
  runNativeTruncate,
} from "@/host/db/runtimePersistenceRuntime";

export type DelegatedAgentSettlementRefusal = "busy" | "storage" | "gap";

export function delegatedAgentSettlementRefusal(error: unknown): DelegatedAgentSettlementRefusal {
  if (error instanceof RuntimePersistenceBusyError) return "busy";
  if (error instanceof RuntimePersistenceContaminatedError) return "gap";
  return "storage";
}

export interface DelegatedAgentBootSettleReport {
  /** Threads that had orphaned delegated-agent rows settled. */
  threads: number;
  /** Total delegated-agent rows settled. */
  items: number;
  /** Committed events for the caller to publish to clients. */
  settledBatches: Array<{ threadId: string; events: RuntimeEvent[] }>;
  /** Exact retired-generation IDs whose mutation was refused. */
  deferredBatches?: Array<{
    threadId: string;
    itemIds: string[];
    refusal: DelegatedAgentSettlementRefusal;
    error: unknown;
  }>;
}

export const captures = z.array(z.object({ threadId: z.string(), itemIds: z.array(z.string()) }));
const completions = z.array(
  z.object({
    type: z.literal("item.completed"),
    threadId: z.string(),
    itemId: z.string(),
    payload: z.looseObject({ status: z.literal("error") }),
  }),
);

export function inventory(includeLegacyCompleted: boolean) {
  return { includeLegacyCompleted, pending: pendingRuntimeItemPayloadEvents() };
}

export function settlement(threadId: string, itemIds: ReadonlySet<string>) {
  return {
    threadId,
    itemIds: [...itemIds],
    message: msg("runtime.delegatedAgentInterrupted"),
    currentEpoch: getRuntimeDurableGapRebaseEpoch(),
  };
}

export function committed(
  threadId: string,
  itemIds: ReadonlySet<string>,
  response: unknown,
): RuntimeEvent[] {
  const events = completions.parse(response);
  if (events.some((event) => event.threadId !== threadId || !itemIds.has(event.itemId)))
    throw new Error("Unexpected recovery receipt.");
  if (events.length) notifyRuntimeItemsCommitted(threadId, events);
  return events;
}

export function settleNative(
  writer: AsyncDatabaseWrites,
  threadId: string,
  itemIds: ReadonlySet<string>,
  isActive: () => boolean,
): Promise<RuntimeEvent[]> {
  // Flush the retired prefix first. Rust checks the captured rows again
  // inside the same write transaction that commits their completion.
  return runNativeTruncate(threadId, async () => {
    if (!isActive()) return [];
    const request = settlement(threadId, itemIds);
    if (request.currentEpoch === null || getAsyncDatabaseWrites() !== writer)
      throw new Error("Settlement owner changed.");
    const events = await writer.executeOp("settle_delegated_runs", request);
    if (getAsyncDatabaseWrites() !== writer) throw new Error("Settlement owner changed.");
    return committed(threadId, itemIds, events);
  });
}

export function settlementReport() {
  const report: DelegatedAgentBootSettleReport = { threads: 0, items: 0, settledBatches: [] };
  return {
    report,
    applied(threadId: string, events: RuntimeEvent[]) {
      if (!events.length) return;
      report.settledBatches.push({ threadId, events });
      report.threads++;
      report.items += events.length;
    },
    refused(threadId: string, itemIds: Set<string>, error: unknown) {
      (report.deferredBatches ??= []).push({
        threadId,
        itemIds: [...itemIds],
        refusal: delegatedAgentSettlementRefusal(error),
        error,
      });
    },
  };
}

export async function settleManagedDelegatedAgentRuns(
  writer: AsyncDatabaseWrites,
  includeLegacyCompleted: boolean,
): Promise<DelegatedAgentBootSettleReport> {
  if (!writer.required || getAsyncDatabaseWrites() !== writer)
    throw new Error("Missing managed settlement owner.");
  const result = settlementReport();
  const rows = captures.parse(
    await writer.executeOp("capture_delegated_runs", inventory(includeLegacyCompleted)),
  );
  if (getAsyncDatabaseWrites() !== writer) throw new Error("Settlement owner changed.");
  for (const row of rows) {
    const threadId = row.threadId;
    const itemIds = new Set(row.itemIds);
    try {
      result.applied(threadId, await settleNative(writer, threadId, itemIds, () => true));
    } catch (error) {
      result.refused(threadId, itemIds, error);
    }
  }
  return result.report;
}
