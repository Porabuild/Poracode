import { z } from "zod";
import type { Thread } from "@/shared/contracts";
import { threadSchema } from "@/shared/contracts/thread";
import { requestCatalogWrite, writeCatalog } from "./catalogIntents";
import { notifyThreadsDeleted } from "./deletedThreadNotifications";
import { bindNativeStorage } from "./nativeStorage";
import { notifyProjectThreadDataChanged } from "./projectThreadChanges";
import { dbDiscardThreadRuntimeWrites } from "./runtimeItems";
import { forgetRuntimeThreadDurableGap } from "./runtimePersistenceRuntime";

export async function inspectSessionImport(
  input: Pick<
    import("@/shared/contracts/sessionImport").AppSessionImportInput,
    "projectId" | "agentKind" | "path" | "providerSessionId"
  >,
  threadId?: string,
) {
  const { projectId, agentKind, path, providerSessionId } = input;
  return z
    .strictObject({
      projectExists: z.boolean(),
      threadExists: z.boolean(),
      existing: z
        .strictObject({ id: z.string().min(1), projectId: z.string().min(1), pending: z.boolean() })
        .nullable(),
    })
    .parse(
      await bindNativeStorage().request("inspect_session_import", {
        projectId,
        agentKind,
        path,
        providerSessionId,
        threadId,
      }),
    );
}

/** The marker and provisional row are inserted together. Keep completion
 * bound to this writer and incarnation across the transcript replay. */
export async function beginSessionImport(thread: Thread) {
  const storage = bindNativeStorage();
  storage.assertOwner();
  const { owner } = await writeCatalog(
    "catalog_save_thread",
    { kind: "import", thread, expected: null, sortOrder: -Date.now() },
    z.strictObject({
      owner: z.string().regex(/^[0-9a-f]{32}$/),
      thread: threadSchema.refine(
        (row) =>
          row.id === thread.id &&
          row.projectId === thread.projectId &&
          row.createdAt === thread.createdAt,
      ),
    }),
    () => true,
  );
  storage.assertOwner();
  return async function settle(action: "complete" | "abort") {
    storage.assertOwner();
    const { deleted } = await requestCatalogWrite(
      "settle_session_import",
      { threadId: thread.id, owner, action },
      z
        .strictObject({ deleted: z.boolean() })
        .refine((result) => action === "abort" || !result.deleted),
    );
    if (deleted) {
      notifyThreadsDeleted([thread.id]);
      dbDiscardThreadRuntimeWrites(thread.id);
      forgetRuntimeThreadDurableGap(thread.id);
      notifyProjectThreadDataChanged();
    }
  };
}
