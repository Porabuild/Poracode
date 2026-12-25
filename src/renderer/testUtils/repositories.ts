import type {
  GitStatusResult,
  Project,
  ProjectRepositories,
  ProjectRepository,
} from "@/shared/contracts";

/** A project folder that holds two repositories, for tests. */
export const workspaceProject: Project = {
  id: "project-1",
  name: "acme-workspace",
  createdAt: "2026-12-01T00:00:00.000Z",
  location: { kind: "posix", path: "/work/acme-workspace" },
};

export function testRepository(
  id: string,
  overrides: Partial<ProjectRepository> = {},
): ProjectRepository {
  return {
    id,
    name: id || workspaceProject.name,
    location: {
      kind: "posix",
      path: id ? `/work/acme-workspace/${id}` : "/work/acme-workspace",
    },
    source: id ? "found" : "root",
    submodule: false,
    state: "ready",
    currentBranch: "main",
    hidden: false,
    ...overrides,
  };
}

export function testRepositories(
  layout: ProjectRepositories["layout"],
  repositories: ProjectRepository[],
  overrides: Partial<ProjectRepositories> = {},
): ProjectRepositories {
  return { projectId: workspaceProject.id, layout, repositories, ...overrides };
}

/** A full status whose unstaged files are `paths`, one added line each. */
export function testStatus(
  paths: readonly string[] = [],
  overrides: Partial<GitStatusResult> = {},
): GitStatusResult {
  return {
    isRepo: true,
    branch: "main",
    tracking: "origin/main",
    hasRemote: true,
    remoteInfo: null,
    ahead: 0,
    behind: 0,
    staged: [],
    unstaged: paths.map((path) => ({
      path,
      status: "M",
      staged: false,
      insertions: 1,
      deletions: 0,
    })),
    totalInsertions: paths.length,
    totalDeletions: 0,
    detail: "full",
    ...overrides,
  };
}
