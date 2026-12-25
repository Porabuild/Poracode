import { describe, expect, it } from "vitest";
import { projectRepositoriesSchema, type ProjectRepositories } from "./contracts/repositories";
import { resolveRepositoryArguments } from "./repositoryArgs";

const repository = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  location: { kind: "posix", path: `/work/${id}` },
  source: "found",
  submodule: false,
  state: "ready",
  hidden: false,
  ...extra,
});
const project = (
  repositories: unknown[],
  layout: ProjectRepositories["layout"] = "folder",
): ProjectRepositories => projectRepositoriesSchema.parse({ projectId: "p", layout, repositories });
const ADDED = "added:00000000-0000-4000-8000-000000000001";
const several = project([
  repository("", "workspace", { source: "root" }),
  repository("api", "api"),
  repository("libs/api", "api"),
  repository("web-app", "web-app"),
  repository("web-app@next", "web-app@next"),
  repository(ADDED, "design-tokens", { source: "added" }),
  repository("old", "old", { hidden: true }),
  repository("gone", "gone", { state: "missing" }),
]);
const resolve = (...values: string[]) => resolveRepositoryArguments(values, several).repositories;

describe("resolveRepositoryArguments", () => {
  it("matches names and ids and splits the base branch", () => {
    expect(
      resolve("web-app@release/2@x", "./api", "libs/api@main", `${ADDED}@main`, ".@dev"),
    ).toEqual([
      { repositoryId: "web-app", baseBranch: "release/2@x" },
      { repositoryId: "api" },
      { repositoryId: "libs/api", baseBranch: "main" },
      { repositoryId: ADDED, baseBranch: "main" },
      { repositoryId: "", baseBranch: "dev" },
    ]);
    expect(resolve("web-app@next")).toEqual([{ repositoryId: "web-app@next" }]);
    expect(resolve("web-app@next@main")).toEqual([
      { repositoryId: "web-app@next", baseBranch: "main" },
    ]);
    expect(resolve("design-tokens")).toEqual([{ repositoryId: ADDED }]);
  });

  it.each([
    ["api", "matches 2 repositories. Use an id: ./api, ./libs/api"],
    ["api@main", "matches 2 repositories"],
    ["mobile", `Known repositories: workspace (.), api, api (./libs/api), web-app`],
    ["old", "no repository old"],
    ["gone", "folder of repository gone is missing"],
    ["web-app@", 'no branch after "@"'],
    ["@main", "requires a repository name or id"],
    ["", "requires a repository name or id"],
  ])("refuses %j", (value, message) => {
    expect(() => resolve(value)).toThrow(message);
  });

  it("refuses a repository named twice and a project with one repository", () => {
    expect(() => resolve("web-app", "./web-app@main")).toThrow("web-app more than once");
    const single = project([repository("", "api", { source: "root" })], "single");
    expect(() => resolveRepositoryArguments(["api"], single)).toThrow("has one repository");
  });
});
