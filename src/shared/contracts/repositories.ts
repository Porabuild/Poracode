import { z } from "zod";
import { projectLocationSchema } from "./common";
import { projectSchema } from "./project";

/**
 * Repositories of a project. The Rust host owns discovery and storage
 * (`native/hostd/src/repositories`); clients show what it returns and pass the
 * returned `location` to the ordinary git procedures. Rules that JSON Schema
 * cannot state are checked by the host, because the native bindings are
 * generated from these schemas.
 */

/**
 * Empty for the repository at the project folder. Clients treat every other
 * value as opaque.
 */
export const repositoryIdSchema = z.string().max(4096);
export const ROOT_REPOSITORY_ID = "";

const pathSchema = z.string().min(1).max(4096);
/** The host refuses names that Git would read as an option. */
const branchNameSchema = z.string().min(1).max(1024);
/** Identifies one attempt, so a retry continues it instead of starting another. */
const operationKeySchema = z.string().min(1).max(200);

/**
 * - `single`: only the project folder. Every surface behaves as before.
 * - `superproject`: a repository with others inside it or added to it.
 * - `folder`: a plain folder that holds repositories.
 * - `separate`: no repository at the project folder; all of them were added.
 */
export const repositoryLayoutSchema = z.enum(["single", "superproject", "folder", "separate"]);
export type RepositoryLayout = z.infer<typeof repositoryLayoutSchema>;

export const repositorySourceSchema = z.enum(["root", "found", "added"]);
export type RepositorySource = z.infer<typeof repositorySourceSchema>;

export const projectRepositoryStateSchema = z.enum(["ready", "missing", "not_downloaded"]);
export type ProjectRepositoryState = z.infer<typeof projectRepositoryStateSchema>;

/** Gitignore-style patterns for ignored files to copy into new worktrees. */
const copyPatternsSchema = z.array(z.string().min(1));

export const projectRepositorySchema = z.object({
  id: repositoryIdSchema,
  name: z.string(),
  location: projectLocationSchema,
  source: repositorySourceSchema,
  submodule: z.boolean(),
  state: projectRepositoryStateSchema,
  /** Absent for a detached HEAD and for a repository that is not ready. */
  currentBranch: z.string().optional(),
  description: z.string().optional(),
  baseBranch: z.string().optional(),
  hidden: z.boolean(),
  setupScript: z.string().optional(),
  copyPatterns: z.array(z.string()).optional(),
});
export type ProjectRepository = z.infer<typeof projectRepositorySchema>;

export const projectRepositoriesSchema = z.object({
  projectId: z.string().min(1),
  layout: repositoryLayoutSchema,
  repositories: z.array(projectRepositorySchema),
  /** The repositories the last thread used. Absent before the first one. */
  lastSelection: z.array(repositoryIdSchema).optional(),
  /** The folder is too large to search completely. */
  truncated: z.boolean().optional(),
});
export type ProjectRepositories = z.infer<typeof projectRepositoriesSchema>;

/** An absent key keeps the setting; `null` clears it. */
export const projectRepositoryPatchSchema = z
  .object({
    description: z.string().max(2000).nullable().optional(),
    baseBranch: branchNameSchema.nullable().optional(),
    hidden: z.boolean().optional(),
    setupScript: z.string().nullable().optional(),
    copyPatterns: copyPatternsSchema.nullable().optional(),
  })
  .strict();
export type ProjectRepositoryPatch = z.infer<typeof projectRepositoryPatchSchema>;

export const listProjectRepositoriesPayloadSchema = z.object({
  projectId: z.string().min(1),
  /** Search the folder again even if it looks unchanged. */
  refresh: z.boolean().optional(),
});
export type ListProjectRepositoriesPayload = z.infer<typeof listProjectRepositoriesPayloadSchema>;

export const updateProjectRepositoryPayloadSchema = z.object({
  projectId: z.string().min(1),
  repositoryId: repositoryIdSchema,
  patch: projectRepositoryPatchSchema,
});
export type UpdateProjectRepositoryPayload = z.infer<typeof updateProjectRepositoryPayloadSchema>;

export const addProjectRepositoryPayloadSchema = z.object({
  projectId: z.string().min(1),
  /** Absolute path of the repository's top folder on the project's system. */
  path: pathSchema,
});
export type AddProjectRepositoryPayload = z.infer<typeof addProjectRepositoryPayloadSchema>;

export const removeProjectRepositoryPayloadSchema = z.object({
  projectId: z.string().min(1),
  /** Only an added repository can be removed. Its folder is not touched. */
  repositoryId: repositoryIdSchema,
});
export type RemoveProjectRepositoryPayload = z.infer<typeof removeProjectRepositoryPayloadSchema>;

export const worktreeRepositoryStateSchema = z.enum(["creating", "ready", "removing"]);
export type WorktreeRepositoryState = z.infer<typeof worktreeRepositoryStateSchema>;

export const worktreeRepositorySchema = z.object({
  repositoryId: repositoryIdSchema,
  name: z.string(),
  location: projectLocationSchema,
  /** The thread's branch in this repository. */
  branch: z.string(),
  /** The branch checked out now. Absent for a detached HEAD or a missing checkout. */
  currentBranch: z.string().optional(),
  /** The checkout is no longer on disk. */
  missing: z.boolean().optional(),
  baseRef: z.string().optional(),
  baseCommit: z.string().optional(),
  /** Nothing without this may be deleted from disk. */
  createdByUs: z.boolean(),
  state: worktreeRepositoryStateSchema,
});
export type WorktreeRepository = z.infer<typeof worktreeRepositorySchema>;
export const worktreeRepositoriesSchema = z.array(worktreeRepositorySchema);

export const repositorySelectionSchema = z.object({
  repositoryId: repositoryIdSchema,
  baseBranch: branchNameSchema,
});
export type RepositorySelection = z.infer<typeof repositorySelectionSchema>;

/**
 * The repositories of a thread that no client prepares: started remotely, by a
 * schedule or by another agent. Without `baseBranch` the host uses the
 * repository's saved base branch. Whoever sends it knows the ids from this
 * host, so an older host, which would ignore the field, never gets it.
 */
export const launchRepositoriesSchema = z
  .array(z.object({ repositoryId: repositoryIdSchema, baseBranch: branchNameSchema.optional() }))
  .min(1);
export type LaunchRepositories = z.infer<typeof launchRepositoriesSchema>;

/** The host refuses a repository that is listed twice. */
const repositorySelectionsSchema = z.array(repositorySelectionSchema).min(1);

export const createProjectFromFoldersPayloadSchema = z.object({
  name: z.string().min(1),
  paths: z.array(pathSchema).min(1),
  workspaceId: z.string().min(1).optional(),
});
export type CreateProjectFromFoldersPayload = z.infer<typeof createProjectFromFoldersPayloadSchema>;
export const createProjectFromFoldersResultSchema = projectSchema;

export const listWorktreeRepositoriesPayloadSchema = z.object({
  projectId: z.string().min(1),
  worktreePath: pathSchema,
});
export type ListWorktreeRepositoriesPayload = z.infer<typeof listWorktreeRepositoriesPayloadSchema>;

export const createRepositoryWorktreePayloadSchema = z.object({
  projectId: z.string().min(1),
  branch: branchNameSchema.optional(),
  selections: repositorySelectionsSchema,
  operationKey: operationKeySchema,
  transferUncommitted: z.boolean().optional(),
  keepChangesInSource: z.boolean().optional(),
});
export type CreateRepositoryWorktreePayload = z.infer<typeof createRepositoryWorktreePayloadSchema>;

export const createRepositoryWorktreeResultSchema = z.object({
  worktreePath: z.string().min(1),
  branch: z.string().min(1),
  repositories: worktreeRepositoriesSchema,
});
export type CreateRepositoryWorktreeResult = z.infer<typeof createRepositoryWorktreeResultSchema>;

export const addWorktreeRepositoriesPayloadSchema = z.object({
  projectId: z.string().min(1),
  worktreePath: pathSchema,
  selections: repositorySelectionsSchema,
  operationKey: operationKeySchema,
});
export type AddWorktreeRepositoriesPayload = z.infer<typeof addWorktreeRepositoriesPayloadSchema>;

/**
 * Moves a thread from the main checkout into a new folder. The host stops the
 * agent, starts it again there and cleans the sources last. The client runs the
 * setup scripts, as after creating a worktree.
 */
export const moveThreadToRepositoryWorktreePayloadSchema = z.object({
  threadId: z.string().min(1),
  selections: repositorySelectionsSchema,
  withChanges: z.boolean(),
  operationKey: operationKeySchema,
});
export type MoveThreadToRepositoryWorktreePayload = z.infer<
  typeof moveThreadToRepositoryWorktreePayloadSchema
>;

export const moveThreadToRepositoryWorktreeResultSchema = z.object({
  threadId: z.string().min(1),
  worktreePath: z.string().min(1),
  branch: z.string().min(1),
  /** Absent when there was nothing to transfer. */
  changesTransferred: z.boolean().optional(),
  /** Names of repositories edited meanwhile. Their main checkout kept its changes too. */
  changesKeptIn: z.array(z.string()).optional(),
});
export type MoveThreadToRepositoryWorktreeResult = z.infer<
  typeof moveThreadToRepositoryWorktreeResultSchema
>;

export const inspectWorktreeRemovalPayloadSchema = listWorktreeRepositoriesPayloadSchema;
export type InspectWorktreeRemovalPayload = z.infer<typeof inspectWorktreeRemovalPayloadSchema>;

export const worktreeRemovalRepositorySchema = z.object({
  repositoryId: repositoryIdSchema,
  name: z.string(),
  /** Files with changes that are not committed. */
  uncommitted: z.number().int().nonnegative(),
  /** Commits that exist nowhere else. */
  unpushed: z.number().int().nonnegative(),
  /** Its folder and branch stay, because Poracode did not make that worktree. */
  kept: z.boolean().optional(),
});
export type WorktreeRemovalRepository = z.infer<typeof worktreeRemovalRepositorySchema>;
export const inspectWorktreeRemovalResultSchema = z.array(worktreeRemovalRepositorySchema);

/**
 * The entries of `inspectWorktreeRemoval` that the user agreed to lose. The host
 * checks again and refuses with `repository_work_at_risk` if a repository holds
 * more by then; one without an entry counts as confirmed with nothing. An id may
 * appear only once.
 */
export const confirmedRepositoryWorkSchema = z
  .array(worktreeRemovalRepositorySchema.omit({ name: true, kept: true }))
  .max(500);
export type ConfirmedRepositoryWork = z.infer<typeof confirmedRepositoryWorkSchema>;

export const restoreRepositoryBranchPayloadSchema = z.object({
  projectId: z.string().min(1),
  worktreePath: pathSchema,
  repositoryId: repositoryIdSchema,
});
export type RestoreRepositoryBranchPayload = z.infer<typeof restoreRepositoryBranchPayloadSchema>;
