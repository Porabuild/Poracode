import {
  dbAppendUsageEvents,
  dbDeleteProject,
  dbDeleteThread,
  dbGetProjectNotes,
  dbGetProjects,
  dbGetState,
  dbGetTraySnapshot,
  dbGetThreadCompletedTurns,
  dbGetThreadContextUsage,
  dbGetThreadTokenUsage,
  dbGetThreadRuntimeItems,
  dbGetThreadRuntimeItemsPage,
  dbGetLatestThreadGoalItem,
  dbGetThreadPromptIndex,
  dbGetThreads,
  dbGetThreadsPage,
  dbListScheduleRuns,
  dbReplaceThreadCompletedTurns,
  dbReplaceThreadRuntimeItems,
  dbReplaceThreadRuntimeSnapshot,
  dbCompareAndSetProjectNotes,
  dbSetProjectNotes,
  dbSetState,
  dbSyncAll,
  dbSyncChanges,
  dbTruncateThreadRuntimeAfter,
  dbUpsertProject,
  dbUpsertReplicaThread,
} from "@/host/db";
import type { ProjectNotesSaveResult } from "@/shared/contracts";
import type { BackendDatabaseCall } from "@/shared/backendHostProtocol";
import { handleMemoryCommand } from "@/host/memory/runtime";
import { isAsyncDatabaseWritesReady, tryExecuteAsyncDatabaseOp } from "./asyncWrites";
import { dbAssertNoRunningCheckpointRevert } from "./checkpointRevertOperations";
import { bumpProfileDataGeneration } from "./connection";
import { notifyThreadsDeleted } from "./deletedThreadNotifications";
import { forgetMainCreatedThread } from "./mainCreatedThreads";
import { notifyMemoryThreadDeleting } from "./memoryDeleteHook";
import { notifyProjectThreadDataChanged } from "./projectThreadChanges";
import { dbDiscardThreadRuntimeWrites } from "./runtimeItems";
import { forgetRuntimeThreadDurableGap } from "./runtimePersistenceRuntime";
import { readDatabaseAsync, readTraySnapshotAsync } from "./asyncReads";

/**
 * Route one Cluster 1 catalog/state write through `poracode-hostdb-writer --serve`
 * when a writer child owns this database. `false` means the synchronous SQLite
 * store ran instead: no writer is ready (in-memory and test databases) or the
 * writer disappeared before taking the op.
 */
async function routeClusterOneWrite(
  op: string,
  params: Record<string, unknown>,
  fallback: () => void,
): Promise<boolean> {
  const routed = await tryExecuteAsyncDatabaseOp(op, params);
  if (!routed.routed) {
    fallback();
    return false;
  }
  return true;
}

/**
 * Runs the renderer-persistence subset on the backend host's SQLite connection.
 *
 * Async by contract: ordered-transcript reads and content mutations go through
 * the runtime persistence fence/mutation gate, so the reply arrives only after
 * the read is exact or the mutation applied (or with the typed busy/degraded/
 * contaminated refusal). The request/response ENVELOPES are unchanged; only
 * reply latency moves from synchronous to awaited. The backend request handler
 * already runs on an async path and simply returns this promise.
 */
export async function callDatabaseRpc(call: BackendDatabaseCall): Promise<unknown> {
  switch (call.name) {
    case "dbGetProjects":
      return readDatabaseAsync("projects", [], dbGetProjects);
    case "dbGetThreads":
      return readDatabaseAsync("threads", [], dbGetThreads);
    case "dbGetTraySnapshot":
      // M2: the tray wants a narrow projection, not the full catalog. The Rust
      // writer answers its two indexed scans; the owner connection is the
      // direct fallback when no writer owns the database.
      return readTraySnapshotAsync(() => dbGetTraySnapshot());
    case "dbGetState":
      // A primary-key lookup on the owner connection, like `dbSetState`. The
      // read workers are for catalog and transcript queries; routing this one
      // through them made desktop startup wait ~250 ms for a worker to boot
      // before main could read the window bounds and create the window.
      return dbGetState(call.payload);
    case "dbSetState":
      await routeClusterOneWrite("set_state", call.payload, () =>
        dbSetState(call.payload.key, call.payload.value),
      );
      return undefined;
    case "dbUpsertProject": {
      const routed = await routeClusterOneWrite(
        "upsert_project",
        { project: call.payload, sortOrder: 0 },
        () => dbUpsertProject(call.payload, 0),
      );
      if (routed) notifyProjectThreadDataChanged();
      return undefined;
    }
    case "dbUpsertThread": {
      const routed = await routeClusterOneWrite(
        "upsert_thread",
        { thread: call.payload, sortOrder: 0, replica: true },
        () => dbUpsertReplicaThread(call.payload, 0),
      );
      if (routed) notifyProjectThreadDataChanged();
      return undefined;
    }
    case "dbDeleteThread": {
      const { threadId } = call.payload;
      // Decide before publishing the pre-delete notice: the readiness check and
      // the routing decision happen in one synchronous turn, so a ready writer
      // cannot turn this into a second synchronous notification.
      if (!isAsyncDatabaseWritesReady()) {
        dbDeleteThread(threadId);
        return undefined;
      }
      dbAssertNoRunningCheckpointRevert([threadId]);
      notifyMemoryThreadDeleting(threadId);
      const routed = await tryExecuteAsyncDatabaseOp("delete_thread", { threadId });
      if (!routed.routed) {
        dbDeleteThread(threadId);
        return undefined;
      }
      notifyThreadsDeleted([threadId]);
      dbDiscardThreadRuntimeWrites(threadId);
      forgetRuntimeThreadDurableGap(threadId);
      forgetMainCreatedThread(threadId);
      notifyProjectThreadDataChanged();
      return undefined;
    }
    case "dbDeleteProject": {
      const { projectId } = call.payload;
      if (!isAsyncDatabaseWritesReady()) {
        dbDeleteProject(projectId);
        return undefined;
      }
      // The writer's cascade removes these rows; capture the ids first so the
      // postcommit announcements and runtime-write discard still see them.
      const threadIds = dbGetThreads()
        .filter((thread) => thread.projectId === projectId)
        .map((thread) => thread.id);
      dbAssertNoRunningCheckpointRevert(threadIds);
      for (const threadId of threadIds) notifyMemoryThreadDeleting(threadId);
      const routed = await tryExecuteAsyncDatabaseOp("delete_project", { projectId });
      if (!routed.routed) {
        dbDeleteProject(projectId);
        return undefined;
      }
      notifyThreadsDeleted(threadIds);
      for (const threadId of threadIds) {
        dbDiscardThreadRuntimeWrites(threadId);
        forgetRuntimeThreadDurableGap(threadId);
      }
      notifyProjectThreadDataChanged();
      return undefined;
    }
    case "dbSyncAll":
      return dbSyncAll(call.payload.projects, call.payload.threads, call.payload.viewJson);
    case "dbSyncChanges":
      return dbSyncChanges(call.payload);
    case "dbGetThreadRuntimeItems":
      return dbGetThreadRuntimeItems(call.payload.threadId);
    case "dbGetThreadRuntimeItemsPage":
      return dbGetThreadRuntimeItemsPage(
        call.payload.threadId,
        call.payload.beforePosition,
        call.payload.limit,
        call.payload.targetTimelineEntryCount,
      );
    case "dbGetThreadsPage": {
      const { limit, cursor, projectId } = call.payload;
      const input = {
        limit,
        ...(cursor !== undefined ? { cursor } : {}),
        ...(projectId !== undefined ? { projectId } : {}),
      };
      return readDatabaseAsync("threadsPage", [input], () => dbGetThreadsPage(input));
    }
    case "dbGetLatestThreadGoalItem":
      return dbGetLatestThreadGoalItem(call.payload.threadId);
    case "dbGetThreadPromptIndex":
      return dbGetThreadPromptIndex(call.payload.threadId);
    case "dbTruncateThreadRuntimeAfter":
      // Mutation metadata is internal; preserve the public RPC's void response.
      dbTruncateThreadRuntimeAfter(call.payload.threadId, call.payload.itemId);
      return undefined;
    case "dbReplaceThreadRuntimeItems":
      return dbReplaceThreadRuntimeItems(call.payload.threadId, call.payload.items);
    case "dbGetThreadCompletedTurns":
      return readDatabaseAsync("completedTurns", [call.payload.threadId], () =>
        dbGetThreadCompletedTurns(call.payload.threadId),
      );
    case "dbReplaceThreadCompletedTurns":
      return dbReplaceThreadCompletedTurns(call.payload.threadId, call.payload.turns);
    case "dbReplaceThreadRuntimeSnapshot":
      return dbReplaceThreadRuntimeSnapshot(
        call.payload.threadId,
        call.payload.items,
        call.payload.turns,
        call.payload.contextUsage,
      );
    case "dbGetThreadContextUsage":
      return readDatabaseAsync("contextUsage", [call.payload.threadId], () =>
        dbGetThreadContextUsage(call.payload.threadId),
      );
    case "dbGetThreadTokenUsage":
      return readDatabaseAsync("tokenUsage", [call.payload.threadId], () =>
        dbGetThreadTokenUsage(call.payload.threadId),
      );
    case "dbGetProjectNotes":
      return readDatabaseAsync("notes", [call.payload.projectId], () =>
        dbGetProjectNotes(call.payload.projectId),
      );
    case "dbSetProjectNotes": {
      const payload = call.payload;
      if ("replacement" in payload) {
        const routed = await tryExecuteAsyncDatabaseOp<ProjectNotesSaveResult>(
          "compare_and_set_project_notes",
          payload,
        );
        return routed.routed ? routed.result : dbCompareAndSetProjectNotes(payload);
      }
      await routeClusterOneWrite("set_project_notes", { notes: payload }, () =>
        dbSetProjectNotes(payload),
      );
      return undefined;
    }
    case "memoryCommand":
      return handleMemoryCommand(call.payload);
    case "getScheduleRuns":
      return readDatabaseAsync("scheduleRuns", [call.payload.id], () =>
        dbListScheduleRuns(call.payload.id),
      );
    case "appendUsageEvents": {
      // Cluster 6: durable usage_events appends run on the Rust writer when a
      // writer child owns this database. The sync store stays the fallback for
      // in-memory/test databases, and both paths advance profile generation so
      // cached profile stats invalidate.
      const routed = await tryExecuteAsyncDatabaseOp("append_usage_events", {
        events: call.payload.events,
      });
      if (!routed.routed) return dbAppendUsageEvents(call.payload.events);
      if (call.payload.events.length > 0) bumpProfileDataGeneration();
      return undefined;
    }
  }
}
