import type { Thread } from "@/shared/contracts";
import { threadSchema } from "@/shared/contracts/thread";
import { normalizeProviderRuntimeSelection } from "@/shared/providerRuntimeSelection";
import { writeCatalog, type CatalogIntentCommittedSignal } from "./catalogIntents";
import { enqueueCatalog } from "./catalogMirror";
import { readDatabaseAsync } from "./asyncReads";

function save(
  kind: "launch" | "retarget",
  thread: Thread,
  expected: Thread | null,
  sortOrder?: number,
  onCommitted?: CatalogIntentCommittedSignal,
) {
  return writeCatalog(
    "catalog_save_thread",
    { kind, thread, expected, sortOrder },
    threadSchema.refine((row) => row.id === thread.id && row.projectId === thread.projectId),
    () => true,
    onCommitted,
  );
}

/** Creation is insert-only. Relaunch must explicitly supply its admitted row. */
export async function dbUpsertThread(
  thread: Thread,
  sortOrder: number,
  onCommitted?: CatalogIntentCommittedSignal,
  expected: Thread | null = null,
): Promise<void> {
  await save("launch", thread, expected, sortOrder, onCommitted);
}

/** The provider policy evaluates an immutable snapshot. Rust checks that
 * projection again under the write lock before replacing a saved owner. */
export async function dbRetargetThread(
  threadId: string,
  update: (current: Thread) => Thread | undefined,
) {
  const current = await readDatabaseAsync("thread", [threadId]);
  if (!current) return;
  const replacement = update(current);
  if (!replacement) return;
  return save("retarget", normalizeProviderRuntimeSelection(replacement), current);
}
export async function dbDeleteThread(threadId: string) {
  await enqueueCatalog({ name: "dbDeleteThread", payload: { threadId } });
}
