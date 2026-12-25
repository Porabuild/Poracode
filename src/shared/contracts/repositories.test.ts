// @vitest-environment node

import { describe, expect, it } from "vitest";
import {
  addProjectRepositoryPayloadSchema,
  addWorktreeRepositoriesPayloadSchema,
  createProjectFromFoldersPayloadSchema,
  createRepositoryWorktreePayloadSchema,
  createRepositoryWorktreeResultSchema,
  inspectWorktreeRemovalResultSchema,
  listProjectRepositoriesPayloadSchema,
  projectRepositoriesSchema,
  removeProjectRepositoryPayloadSchema,
  restoreRepositoryBranchPayloadSchema,
  ROOT_REPOSITORY_ID,
  updateProjectRepositoryPayloadSchema,
} from "./repositories";

const root = {
  id: ROOT_REPOSITORY_ID,
  name: "acme-workspace",
  location: { kind: "posix", path: "/work/acme-workspace" },
  source: "root",
  submodule: false,
  state: "ready",
  hidden: false,
};

describe("repository contracts", () => {
  it("accepts every layout and a repository on WSL that is not downloaded", () => {
    const submodule = {
      ...root,
      id: "api",
      source: "found",
      submodule: true,
      state: "not_downloaded",
      location: {
        kind: "wsl",
        distro: "Ubuntu",
        linuxPath: "/work/acme-workspace/api",
        uncPath: "\\\\wsl.localhost\\Ubuntu\\work\\acme-workspace\\api",
      },
      setupScript: "bun install",
      copyPatterns: [".env"],
    };
    for (const layout of ["single", "superproject", "folder", "separate"]) {
      const value = { projectId: "p1", layout, repositories: [root, submodule] };
      expect(projectRepositoriesSchema.parse(value)).toEqual(value);
    }
    expect(
      projectRepositoriesSchema.safeParse({
        projectId: "p1",
        layout: "single",
        repositories: [{ ...root, state: "unknown" }],
      }).success,
    ).toBe(false);
  });

  it("addresses the root by an empty id and tells clearing from keeping", () => {
    const patch = { description: null, hidden: false, setupScript: "make" };
    expect(
      updateProjectRepositoryPayloadSchema.parse({ projectId: "p1", repositoryId: "", patch })
        .patch,
    ).toEqual(patch);
    expect(
      updateProjectRepositoryPayloadSchema.safeParse({
        projectId: "p1",
        repositoryId: "api",
        patch: { location: root.location },
      }).success,
    ).toBe(false);
  });

  it("requires a project and a path", () => {
    expect(listProjectRepositoriesPayloadSchema.safeParse({ projectId: "" }).success).toBe(false);
    expect(addProjectRepositoryPayloadSchema.safeParse({ projectId: "p1", path: "" }).success).toBe(
      false,
    );
    expect(removeProjectRepositoryPayloadSchema.safeParse({ projectId: "p1" }).success).toBe(false);
  });

  it("describes a thread folder and its moved or missing checkouts", () => {
    const selections = [{ repositoryId: "", baseBranch: "main" }];
    const worktree = {
      repositoryId: "",
      name: "acme-workspace",
      location: { kind: "posix", path: "/trees/fix" },
      branch: "fix",
      createdByUs: true,
      state: "creating",
    };
    const base = { projectId: "p1", worktreePath: "/trees/fix" };
    expect(
      createRepositoryWorktreePayloadSchema.safeParse({
        projectId: "p1",
        selections,
        operationKey: "k",
      }).success,
    ).toBe(true);
    expect(
      createRepositoryWorktreePayloadSchema.safeParse({
        projectId: "p1",
        selections: [],
        operationKey: "k",
      }).success,
    ).toBe(false);
    expect(addWorktreeRepositoriesPayloadSchema.safeParse({ ...base, selections }).success).toBe(
      false,
    );
    expect(
      createRepositoryWorktreeResultSchema.safeParse({
        worktreePath: "/trees/fix",
        branch: "fix",
        repositories: [worktree, { ...worktree, currentBranch: "other", missing: true }],
      }).success,
    ).toBe(true);
    expect(
      inspectWorktreeRemovalResultSchema.safeParse([
        { repositoryId: "", name: "api", uncommitted: 1, unpushed: -1 },
      ]).success,
    ).toBe(false);
    expect(
      restoreRepositoryBranchPayloadSchema.safeParse({ ...base, repositoryId: "" }).success,
    ).toBe(true);
    expect(createProjectFromFoldersPayloadSchema.safeParse({ name: "a", paths: [] }).success).toBe(
      false,
    );
  });
});
