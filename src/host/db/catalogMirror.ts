import { refreshWatchesAfterCascade } from "./watchTimerRefresh";
import { UnconfirmedDatabaseWrite } from "./unconfirmedDatabaseWrite";
import type { BackendDatabaseCall } from "@/shared/backendHostProtocol";
import { getAsyncDatabaseWrites } from "./asyncWrites";
import { ThreadCheckpointRevertActiveError } from "./checkpointRevertOperations";
import { notifyThreadsDeleted } from "./deletedThreadNotifications";
import { memorySpoolAt } from "@/host/memory/settingsReader";
import { notifyProjectThreadDataChanged } from "./projectThreadChanges";
import { dbDiscardThreadRuntimeWrites } from "./runtimeItems";
import { forgetRuntimeThreadDurableGap } from "./runtimePersistenceRuntime";

type CatalogCall = Extract<
  BackendDatabaseCall,
  {
    name:
      | "dbSyncAll"
      | "dbSyncChanges"
      | "dbDeleteProject"
      | "dbDeleteThread"
      | "dbUpsertThread"
      | "dbUpsertProject";
  }
>;
const catalogOperations = {
  dbSyncAll: "sync_all",
  dbSyncChanges: "sync_changes",
  dbDeleteProject: "delete_project_reviewed",
  dbDeleteThread: "delete_thread_reviewed",
} as const;
type CatalogReceipt =
  | { blockedIds: string[]; operationKeys: string[] }
  | { deletedIds: string[]; repaired?: boolean };

export function requireWriter() {
  const writer = getAsyncDatabaseWrites();
  if (!writer) throw new Error("Native host unavailable for renderer write.");
  return writer;
}

type Writer = ReturnType<typeof requireWriter>;

export async function write<T = unknown>(
  writer: Writer,
  op: string,
  params: Record<string, unknown>,
): Promise<T> {
  // A queued snapshot or capture retry belongs to its original profile.
  if (writer !== getAsyncDatabaseWrites())
    throw new Error("Native host changed during catalog write.");
  const reviewed = op === "delete_thread_reviewed" || op === "delete_project_reviewed";
  const receipt = reviewed
    ? await writer.executeOp<T>(op, params, (cause) => new UnconfirmedDatabaseWrite(cause))
    : await writer.executeOp<T>(op, params);
  if (writer !== getAsyncDatabaseWrites()) {
    const error = new Error("Native host changed during catalog write.");
    throw reviewed ? new UnconfirmedDatabaseWrite(error) : error;
  }
  return receipt;
}

// A save that needs pre-delete capture must finish before a newer renderer
// snapshot can overtake it. A refusal only rejects the affected save.
let catalogTail = Promise.resolve();
export function enqueueCatalog(call: CatalogCall): Promise<boolean | undefined> {
  const writer = requireWriter();
  const result = catalogTail.then(() => commitCatalog(writer, call));
  catalogTail = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

async function commitCatalog(writer: Writer, call: CatalogCall): Promise<boolean | undefined> {
  if (call.name === "dbUpsertProject" || call.name === "dbUpsertThread") {
    if (call.name === "dbUpsertProject") {
      await write(writer, "upsert_project", { project: call.payload, sortOrder: 0 });
    } else {
      await write(writer, "upsert_thread", { thread: call.payload, sortOrder: 0, replica: true });
    }
    notifyProjectThreadDataChanged();
    return undefined;
  }
  const explicitDelete = call.name === "dbDeleteProject" || call.name === "dbDeleteThread";
  const result = await write<CatalogReceipt>(writer, catalogOperations[call.name], {
    ...call.payload,
    memorySpoolAt: memorySpoolAt(),
  });
  if ("blockedIds" in result)
    throw new ThreadCheckpointRevertActiveError(result.blockedIds, result.operationKeys);
  if (
    call.name === "dbDeleteProject" ||
    call.name === "dbSyncAll" ||
    (call.name === "dbSyncChanges" && call.payload.deletedProjectIds.length)
  ) {
    const refresh = refreshWatchesAfterCascade(writer);
    if (refresh) await refresh;
  }
  notifyThreadsDeleted(result.deletedIds);
  for (const id of result.deletedIds) {
    dbDiscardThreadRuntimeWrites(id);
    if (explicitDelete) forgetRuntimeThreadDurableGap(id);
  }
  if (
    call.name !== "dbSyncChanges" ||
    call.payload.projects.length ||
    call.payload.threads.length ||
    call.payload.deletedProjectIds.length ||
    call.payload.deletedThreadIds.length ||
    call.payload.projectOrder ||
    call.payload.threadOrder
  )
    notifyProjectThreadDataChanged();
  return call.name === "dbSyncAll" ? result.repaired : undefined;
}
