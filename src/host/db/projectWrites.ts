import { isDeepStrictEqual } from "node:util";
import { projectSchema, type Project } from "@/shared/contracts/project";
import { writeCatalog } from "./catalogIntents";
import { enqueueCatalog } from "./catalogMirror";

/** A concurrent registration returns its existing row instead of inserting a duplicate. */
export function dbRegisterProject(project: Project, sortOrder: number) {
  return writeCatalog(
    "register_project",
    { project, sortOrder },
    projectSchema.nullable(),
    (winner) => winner === null,
  );
}

const fields = [
  "name",
  "icon",
  "location",
  "scripts",
  "searchSettings",
  "worktreeLocation",
  "mcpServers",
  "ghAccount",
  "worktreeBaseBranch",
  "pinnedBranches",
  "pluginOverrides",
  "workspaceId",
  "disabled",
] as const satisfies readonly (keyof Project)[];

/** Only the settings the caller actually edited cross the write boundary.
 * The writer checks the original values under the same lock as the update. */
export function dbUpdateProject(next: Project, previous: Project) {
  if (
    next.id !== previous.id ||
    next.createdAt !== previous.createdAt ||
    !isDeepStrictEqual(previous.lastDraftConfig, next.lastDraftConfig)
  ) {
    throw new Error("Project identity and drafts cannot be changed by a settings edit.");
  }
  const changes: Record<string, { before: unknown; after: unknown }> = {};
  for (const field of fields) {
    if (isDeepStrictEqual(next[field], previous[field])) continue;
    changes[field] = { before: previous[field] ?? null, after: next[field] ?? null };
  }
  const { id, createdAt } = previous;
  return writeCatalog(
    "patch_project",
    { id, createdAt, changes },
    projectSchema.refine((row) => row.id === id && row.createdAt === createdAt),
    () => Object.keys(changes).length > 0,
  );
}

export async function dbDeleteProject(projectId: string) {
  await enqueueCatalog({ name: "dbDeleteProject", payload: { projectId } });
}
