import { describe, expect, it } from "vitest";
import type { ProjectLocation } from "@/shared/contracts";
import { testRepository, workspaceProject } from "@/renderer/testUtils/repositories";
import {
  joinRepositoryPath,
  owningProject,
  isRepositoryFolder,
  owningProjectPath,
  owningWorktreePath,
  repositoryCheckoutProject,
  repositoryProject,
} from "./repositoryScope";

const posix = (path: string): ProjectLocation => ({ kind: "posix", path });
const windows = (path: string): ProjectLocation => ({ kind: "windows", path });

describe("repositoryProject", () => {
  it("leaves the project's own repository untouched", () => {
    expect(repositoryProject(workspaceProject, testRepository(""))).toBe(workspaceProject);
    expect(owningProjectPath(workspaceProject, "src/a.ts")).toBe("src/a.ts");
  });

  it("keeps two repositories apart and leads back to their project", () => {
    const api = repositoryProject(workspaceProject, testRepository("api"));
    const web = repositoryProject(workspaceProject, testRepository("web-app"));
    expect(new Set([api.id, web.id, workspaceProject.id]).size).toBe(3);
    expect(api.location).toEqual(posix("/work/acme-workspace/api"));
    expect(owningProject(api)).toBe(workspaceProject);
    expect(owningProjectPath(api, "src/a.ts")).toBe("api/src/a.ts");
    expect(owningProjectPath(web, "src/a.ts")).toBe("web-app/src/a.ts");
  });
});

it("leads a checkout in a thread's worktree back to the thread's folder", () => {
  const tree = "/work/.trees/fix-login";
  const api = repositoryCheckoutProject(workspaceProject, tree, {
    repositoryId: "api",
    name: "api",
    location: posix(`${tree}/api`),
    branch: "fix-login",
    createdByUs: true,
    state: "ready",
  });
  // Git surfaces get no worktree path for it: its own location says where it is.
  expect(owningWorktreePath(api, undefined)).toBe(tree);
  expect(owningWorktreePath(workspaceProject, tree)).toBe(tree);
  expect(owningWorktreePath(workspaceProject, undefined)).toBeUndefined();
});

it("recognizes a repository's own folder however the host writes it", () => {
  const at = (location: ProjectLocation) => ({ ...workspaceProject, location });
  expect(isRepositoryFolder(at(posix("/work/api")), "/work/api/")).toBe(true);
  expect(isRepositoryFolder(at(posix("/work/api")), "/work/API")).toBe(false);
  expect(isRepositoryFolder(at(windows("C:\\Work\\api")), "c:/work/api")).toBe(true);
  const wsl = { kind: "wsl", distro: "Ubuntu", linuxPath: "/srv/api", uncPath: "" } as const;
  expect(isRepositoryFolder(at(wsl), "/srv/api")).toBe(true);
});

describe("joinRepositoryPath", () => {
  it.each([
    ["inside", posix("/work"), posix("/work/api"), "api/a.ts"],
    ["the same folder", posix("/work"), posix("/work/"), "a.ts"],
    ["beside, with a shared prefix", posix("/work"), posix("/work-2"), "/work-2/a.ts"],
    ["Windows, other letter case", windows("C:\\Work"), windows("c:\\work\\api"), "api/a.ts"],
    ["another Windows drive", windows("C:\\Work"), windows("D:\\api"), "D:/api/a.ts"],
  ])("%s", (_name, owner, repository, expected) => {
    expect(joinRepositoryPath(owner, repository, "a.ts")).toBe(expected);
  });
});
