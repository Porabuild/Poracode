import { readDatabaseAsync } from "@/host/db/asyncReads";
import type { RemoteThreadCommand, Thread } from "@/shared/contracts";
import {
  normalizeProviderRuntimeSelection,
  providerRuntimeSelectionRefusal,
} from "@/shared/providerRuntimeSelection";
import { msg } from "@/shared/messages";
import { dbUpsertThread, type CatalogIntentCommittedSignal } from "@/host/db";
import { assertPersistedThreadGroupChangeSafe } from "../experimentOwnership";
import { RemoteHttpError } from "../auth";

/** Metadata-only creation. Runtime launch and worktree preparation remain separate intents. */
export async function createRemoteThread(
  command: Extract<RemoteThreadCommand, { kind: "create" }>,
  onCatalogCommitted?: CatalogIntentCommittedSignal,
): Promise<void> {
  command = normalizeProviderRuntimeSelection(command);
  const refusal = providerRuntimeSelectionRefusal(command);
  if (refusal) throw new RemoteHttpError("unsupported_runtime_selection", refusal, 400);
  if (!(await readDatabaseAsync("project", [command.projectId]))) {
    throw new RemoteHttpError("project_not_found", msg("remote.project.notFound"), 404);
  }
  if (await readDatabaseAsync("thread", [command.threadId])) {
    throw new RemoteHttpError("thread_already_exists", msg("thread.alreadyExists"), 409);
  }
  await assertPersistedThreadGroupChangeSafe(undefined, command.groupId);
  const { kind: _kind, threadId, ...metadata } = command;
  const now = new Date().toISOString();
  const presentationMode = command.presentationMode ?? "terminal";
  const thread: Thread = {
    ...metadata,
    id: threadId,
    presentationMode,
    ...(presentationMode !== "terminal" ? { threadStatusSource: "server" } : {}),
    status: "inactive",
    attention: "none",
    canResumeWithConfig: false,
    archived: false,
    done: false,
    starred: false,
    createdAt: now,
    updatedAt: now,
  };
  await dbUpsertThread(thread, -Date.now(), onCatalogCommitted);
}
