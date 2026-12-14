import { nativeSchedules } from "./scheduleRuns";
import {
  dbGetThreadRuntimeItems,
  dbGetThreadRuntimeItemsPage,
  dbGetLatestThreadGoalItem,
  dbGetThreadPromptIndex,
} from "@/host/db";
import { nativeProjectNotes } from "./nativeProjectNotes";
import type { BackendDatabaseCall } from "@/shared/backendHostProtocol";
import { handleMemoryCommand } from "@/host/memory/runtime";
import { bumpProfileDataGeneration } from "./profileConnection";
import { readDatabaseAsync } from "./asyncReads";

import { enqueueCatalog, requireWriter, write } from "./catalogMirror";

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
      return readDatabaseAsync("projects", []);
    case "dbGetThreads":
      return readDatabaseAsync("threads", []);
    case "dbGetTraySnapshot":
      return readDatabaseAsync("traySnapshot", []);
    case "dbGetState":
      return readDatabaseAsync("state", [call.payload]);
    case "dbSetState":
      await write(requireWriter(), "set_state", call.payload);
      return undefined;
    case "dbUpsertProject":
    case "dbUpsertThread":
    case "dbDeleteThread":
    case "dbDeleteProject":
    case "dbSyncAll":
    case "dbSyncChanges":
      return enqueueCatalog(call);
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
      return readDatabaseAsync("threadsPage", [input]);
    }
    case "dbGetLatestThreadGoalItem":
      return dbGetLatestThreadGoalItem(call.payload.threadId);
    case "dbGetThreadPromptIndex":
      return dbGetThreadPromptIndex(call.payload.threadId);
    case "dbTruncateThreadRuntimeAfter":
    case "dbReplaceThreadRuntimeItems":
    case "dbReplaceThreadCompletedTurns":
    case "dbReplaceThreadRuntimeSnapshot":
      // backend/index.ts intercepts truncation and rejects wholesale replacement.
      throw new Error("Runtime mutations require the backend host mutation owner.");
    case "dbGetThreadCompletedTurns":
      return readDatabaseAsync("completedTurns", [call.payload.threadId]);
    case "dbGetThreadContextUsage":
      return readDatabaseAsync("contextUsage", [call.payload.threadId]);
    case "dbGetThreadTokenUsage":
      return readDatabaseAsync("tokenUsage", [call.payload.threadId]);
    case "dbGetProjectNotes":
      return nativeProjectNotes().read(call.payload.projectId, false);
    case "dbSetProjectNotes": {
      const store = nativeProjectNotes();
      return "replacement" in call.payload
        ? store.compareAndSet(call.payload)
        : store.setLegacy(call.payload);
    }
    case "memoryCommand":
      return handleMemoryCommand(call.payload);
    case "getScheduleRuns":
      return nativeSchedules().history(call.payload.id);
    case "appendUsageEvents": {
      await write(requireWriter(), "append_usage_events", { events: call.payload.events });
      if (call.payload.events.length > 0) bumpProfileDataGeneration();
      return undefined;
    }
  }
}
