import * as c from "../../contracts";
import { definePayloadProcedure } from "../core";

/** Repositories of a project. The Rust host finds, stores and checks them. */
export const repositoriesProcedures = {
  listProjectRepositories: definePayloadProcedure<
    c.ListProjectRepositoriesPayload,
    c.ProjectRepositories,
    "supervisor"
  >(
    "listProjectRepositories",
    "supervisor",
    c.listProjectRepositoriesPayloadSchema,
    c.projectRepositoriesSchema,
  ),
  updateProjectRepository: definePayloadProcedure<
    c.UpdateProjectRepositoryPayload,
    c.ProjectRepositories,
    "supervisor"
  >(
    "updateProjectRepository",
    "supervisor",
    c.updateProjectRepositoryPayloadSchema,
    c.projectRepositoriesSchema,
  ),
  addProjectRepository: definePayloadProcedure<
    c.AddProjectRepositoryPayload,
    c.ProjectRepositories,
    "supervisor"
  >(
    "addProjectRepository",
    "supervisor",
    c.addProjectRepositoryPayloadSchema,
    c.projectRepositoriesSchema,
  ),
  removeProjectRepository: definePayloadProcedure<
    c.RemoveProjectRepositoryPayload,
    c.ProjectRepositories,
    "supervisor"
  >(
    "removeProjectRepository",
    "supervisor",
    c.removeProjectRepositoryPayloadSchema,
    c.projectRepositoriesSchema,
  ),
  createProjectFromFolders: definePayloadProcedure<
    c.CreateProjectFromFoldersPayload,
    c.Project,
    "supervisor"
  >(
    "createProjectFromFolders",
    "supervisor",
    c.createProjectFromFoldersPayloadSchema,
    c.createProjectFromFoldersResultSchema,
  ),
  listWorktreeRepositories: definePayloadProcedure<
    c.ListWorktreeRepositoriesPayload,
    c.WorktreeRepository[],
    "supervisor"
  >(
    "listWorktreeRepositories",
    "supervisor",
    c.listWorktreeRepositoriesPayloadSchema,
    c.worktreeRepositoriesSchema,
  ),
  createRepositoryWorktree: definePayloadProcedure<
    c.CreateRepositoryWorktreePayload,
    c.CreateRepositoryWorktreeResult,
    "supervisor"
  >(
    "createRepositoryWorktree",
    "supervisor",
    c.createRepositoryWorktreePayloadSchema,
    c.createRepositoryWorktreeResultSchema,
  ),
  addWorktreeRepositories: definePayloadProcedure<
    c.AddWorktreeRepositoriesPayload,
    c.WorktreeRepository[],
    "supervisor"
  >(
    "addWorktreeRepositories",
    "supervisor",
    c.addWorktreeRepositoriesPayloadSchema,
    c.worktreeRepositoriesSchema,
  ),
  moveThreadToRepositoryWorktree: definePayloadProcedure<
    c.MoveThreadToRepositoryWorktreePayload,
    c.MoveThreadToRepositoryWorktreeResult,
    "supervisor"
  >(
    "moveThreadToRepositoryWorktree",
    "supervisor",
    c.moveThreadToRepositoryWorktreePayloadSchema,
    c.moveThreadToRepositoryWorktreeResultSchema,
  ),
  inspectWorktreeRemoval: definePayloadProcedure<
    c.InspectWorktreeRemovalPayload,
    c.WorktreeRemovalRepository[],
    "supervisor"
  >(
    "inspectWorktreeRemoval",
    "supervisor",
    c.inspectWorktreeRemovalPayloadSchema,
    c.inspectWorktreeRemovalResultSchema,
  ),
  restoreRepositoryBranch: definePayloadProcedure<
    c.RestoreRepositoryBranchPayload,
    c.WorktreeRepository,
    "supervisor"
  >(
    "restoreRepositoryBranch",
    "supervisor",
    c.restoreRepositoryBranchPayloadSchema,
    c.worktreeRepositorySchema,
  ),
} as const;
