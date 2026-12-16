import { readDatabaseAsync } from "@/host/db/asyncReads";

import { bindNativeStorage } from "@/host/db/nativeStorage";
import { readMemoryRepoKey } from "./repoKeyReader";
import {
  remoteMemoryCatalogResultSchema,
  type RemoteMemoryCatalogCommand,
  type RemoteMemoryCatalogResult,
} from "@/shared/memory";
import { msg } from "@/shared/messages";
import { handleMemoryCommand, prepareUserMemory } from "./runtime";

export class MemoryCatalogError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export async function runMemoryCatalogCommand(
  command: RemoteMemoryCatalogCommand,
): Promise<RemoteMemoryCatalogResult> {
  const projectId =
    command.action === "save"
      ? command.entry.projectId
      : "projectId" in command
        ? command.projectId
        : undefined;
  if (command.action === "save" || command.action === "delete") {
    const now = new Date().toISOString();
    const input =
      command.action === "save"
        ? prepareUserMemory(command.entry, now)
        : { id: command.id, projectId, repoKey: readMemoryRepoKey(projectId), deletedAt: now };
    const result = await bindNativeStorage().request("edit_memory_catalog", {
      action: command.action,
      ...input,
    });
    if (result && typeof result === "object" && "refusal" in result) {
      switch (result.refusal) {
        case "project_not_found":
          throw new MemoryCatalogError(result.refusal, msg("remote.project.notFound"), 404);
        case "memory_not_found":
          throw new MemoryCatalogError(result.refusal, "Memory not found.", 404);
        case "memory_scope_conflict":
          throw new MemoryCatalogError(result.refusal, "The memory scope has changed.", 409);
        case "invalid_memory_scope":
          throw new MemoryCatalogError(result.refusal, "Choose a valid memory scope.", 400);
      }
    }
    return remoteMemoryCatalogResultSchema.parse({ action: command.action, result });
  }
  if (projectId && !(await readDatabaseAsync("project", [projectId]))) {
    throw new MemoryCatalogError("project_not_found", msg("remote.project.notFound"), 404);
  }
  return remoteMemoryCatalogResultSchema.parse({
    action: command.action,
    result: await handleMemoryCommand(command),
  });
}
