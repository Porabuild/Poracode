import { z } from "zod";
import { getAsyncDatabaseWrites } from "./asyncWrites";
import { ThreadCheckpointRevertActiveError } from "./checkpointRevertOperations";
import { memorySpoolAt } from "@/host/memory/settingsReader";
import { notifyThreadsDeleted } from "./deletedThreadNotifications";
import { notifyProjectThreadDataChanged } from "./projectThreadChanges";
import {
  discardRuntimeWrites,
  forgetRuntimeThreadDurableGap,
  getRuntimeDurableGapRebaseEpoch,
  runtimePersistenceController,
} from "./runtimePersistenceRuntime";

const ids = z.array(z.string());
const inspection = z.object({
  revision: z.string(),
  raw: z.string().nullable(),
  identity: z.string().nullable(),
});
const deletion = z.union([
  z.object({ blockedIds: ids, operationKeys: ids }),
  z.object({ deletedIds: ids }),
]);

/** Bind the entire sweep to one owner. Never resume on a replacement profile. */
export function managedThreadHousekeeping(cancelled: () => boolean) {
  const writer = getAsyncDatabaseWrites();
  if (!writer?.required) throw new Error("Housekeeping requires the native host.");
  const currentEpoch = getRuntimeDurableGapRebaseEpoch();
  if (currentEpoch === null) throw new Error("Housekeeping requires an armed owner.");
  const request = async (op: string, params: Record<string, unknown>) => {
    if (cancelled() || getAsyncDatabaseWrites() !== writer)
      throw new Error("Housekeeping owner retired.");
    return writer.executeOp(op, params);
  };
  return {
    async inspect(threadId?: string, cutoff?: string) {
      return inspection.parse(
        await request(
          "inspect_thread_housekeeping",
          threadId === undefined ? {} : { threadId, cutoff },
        ),
      );
    },
    async archive(input: { now: string; cutoff: string }, revision: string) {
      const changed = ids.parse(
        await request("archive_done_threads", { ...input, revision, currentEpoch }),
      );
      if (changed.length) notifyProjectThreadDataChanged();
      return changed;
    },
    async candidates(cutoff: string) {
      return ids.parse(await request("select_purge_candidate_thread_ids", { cutoff }));
    },
    async purge(threadId: string, cutoff: string, revision: string, identity: string) {
      await runtimePersistenceController.runNativeRebase(threadId, "delete", async () => {
        const receipt = deletion.parse(
          await request("delete_thread_reviewed", {
            threadId,
            housekeeping: { currentEpoch, revision, cutoff, identity },
            memorySpoolAt: memorySpoolAt(),
          }),
        );
        if ("blockedIds" in receipt)
          throw new ThreadCheckpointRevertActiveError(receipt.blockedIds, receipt.operationKeys);
        if (receipt.deletedIds.length !== 1 || receipt.deletedIds[0] !== threadId)
          throw new Error("Unexpected purge receipt.");
      });
      notifyThreadsDeleted([threadId]);
      discardRuntimeWrites(threadId);
      forgetRuntimeThreadDurableGap(threadId);
      notifyProjectThreadDataChanged();
    },
    async reclaim() {
      await request("reclaim_database_space", {});
    },
  };
}
