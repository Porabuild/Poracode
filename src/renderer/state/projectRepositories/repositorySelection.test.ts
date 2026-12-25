import { describe, expect, it } from "vitest";
import type { GitBranchListResult } from "@/shared/contracts";
import { testRepositories, testRepository } from "@/renderer/testUtils/repositories";
import {
  choosableRepositories,
  defaultSelection,
  launchRepositories,
  namesLabel,
  repositoryControlKind,
  resolveRepositoryBase,
  sharedBranches,
} from "./repositorySelection";

function branches(...names: string[]): GitBranchListResult {
  return {
    current: names[0] ?? "",
    branches: names.map((name) => ({ name, isRemote: false })),
  } as unknown as GitBranchListResult;
}

const many = (count: number) =>
  Array.from({ length: count }, (_, index) => testRepository(`repo-${index}`));

describe("repositoryControlKind", () => {
  it.each([
    ["a single repository", testRepositories("single", [testRepository("")]), "none"],
    [
      "a superproject with a downloaded one",
      testRepositories("superproject", [testRepository(""), testRepository("api")]),
      "choose",
    ],
    [
      "a superproject with nothing downloaded",
      testRepositories("superproject", [
        testRepository(""),
        testRepository("api", { state: "not_downloaded" }),
      ]),
      "none",
    ],
    ["a folder with one", testRepositories("folder", [testRepository("api")]), "branch-only"],
    ["a folder with two", testRepositories("folder", many(2)), "choose"],
    ["separate folders", testRepositories("separate", many(1)), "choose"],
  ] as const)("%s", (_name, data, kind) => {
    expect(repositoryControlKind(data)).toBe(kind);
  });
});

describe("defaultSelection", () => {
  it("takes all of up to 8 repositories and none of more", () => {
    expect(defaultSelection(testRepositories("folder", many(8)))).toHaveLength(8);
    expect(defaultSelection(testRepositories("folder", many(9)))).toEqual([]);
  });

  it("takes what the last thread used and is still usable", () => {
    const data = testRepositories(
      "folder",
      [testRepository("api"), testRepository("web-app", { state: "missing" }), ...many(9)],
      { lastSelection: ["web-app", "api", "gone"] },
    );
    expect(defaultSelection(data)).toEqual(["api"]);
  });

  it("never takes the project's own repository or a hidden one", () => {
    const data = testRepositories("superproject", [
      testRepository(""),
      testRepository("api"),
      testRepository("docs", { hidden: true }),
    ]);
    expect(defaultSelection(data)).toEqual(["api"]);
  });
});

describe("the repository at the project folder", () => {
  const ids = (repositories: readonly { id: string }[]) => repositories.map((entry) => entry.id);
  const added = testRepository("api", { source: "added" });
  const peers = testRepositories("superproject", [added, testRepository("")]);
  const holder = testRepositories("superproject", [testRepository(""), testRepository("api")]);

  it("leads the list only when the others were added next to it", () => {
    expect(ids(choosableRepositories(peers))).toEqual(["", "api"]);
    expect(ids(choosableRepositories(holder))).toEqual(["api"]);
    const hiddenFound = testRepository("vendor", { hidden: true });
    expect(
      ids(choosableRepositories({ ...peers, repositories: [...peers.repositories, hiddenFound] })),
    ).toEqual(["", "api"]);
  });

  it("is always used when it is listed, and can be used alone", () => {
    expect(ids(launchRepositories(peers, ["api"]))).toEqual(["", "api"]);
    expect(ids(launchRepositories(peers, []))).toEqual([""]);
    expect(ids(launchRepositories(holder, ["api"]))).toEqual(["api"]);
    expect(ids(launchRepositories(holder, []))).toEqual([""]);
    expect(launchRepositories(testRepositories("folder", many(2)), [])).toEqual([]);
    expect(launchRepositories(testRepositories("separate", many(2)), [])).toEqual([]);
  });

  it("stays alone after a thread that used it alone", () => {
    expect(defaultSelection({ ...peers, lastSelection: [""] })).toEqual([]);
    expect(defaultSelection({ ...peers, lastSelection: ["", "api"] })).toEqual(["api"]);
    expect(defaultSelection(peers)).toEqual(["api"]);
    // The others it used are gone, which is not a choice of the root alone.
    expect(defaultSelection({ ...peers, lastSelection: ["", "gone"] })).toEqual(["api"]);
    expect(defaultSelection({ ...holder, lastSelection: ["", "gone"] })).toEqual(["api"]);
    expect(defaultSelection({ ...holder, lastSelection: [""] })).toEqual([]);
  });
});

describe("resolveRepositoryBase", () => {
  const input = {
    repository: testRepository("api", { baseBranch: "develop" }),
    chosen: undefined,
    branches: branches("main", "develop"),
    hasReadError: false,
    currentBranch: "topic",
    withChanges: false,
  };

  it("prefers the branch chosen for this thread, then the repository's own", () => {
    expect(resolveRepositoryBase(input)).toMatchObject({ state: "ready", name: "develop" });
    expect(resolveRepositoryBase({ ...input, chosen: "main" })).toMatchObject({ name: "main" });
  });

  it("reports a base that does not exist or cannot be checked", () => {
    expect(resolveRepositoryBase({ ...input, chosen: "gone" })).toEqual({
      state: "missing",
      name: "gone",
    });
    expect(resolveRepositoryBase({ ...input, branches: undefined }).state).toBe("loading");
    expect(resolveRepositoryBase({ ...input, branches: undefined, hasReadError: true }).state).toBe(
      "unreadable",
    );
  });

  it("uses the project's base branch for its own repository while it exists", () => {
    const root = { ...input, repository: testRepository(""), projectBase: "develop" };
    expect(resolveRepositoryBase(root)).toMatchObject({ state: "ready", name: "develop" });
    expect(
      resolveRepositoryBase({ ...root, projectBase: "gone", currentBranch: "main" }),
    ).toMatchObject({ state: "ready", name: "main" });
    expect(
      resolveRepositoryBase({
        ...input,
        repository: testRepository("web-app"),
        projectBase: "develop",
        currentBranch: "main",
      }),
    ).toMatchObject({ name: "main" });
  });

  it("does not take a detached HEAD for a branch", () => {
    expect(
      resolveRepositoryBase({ ...input, withChanges: true, currentBranch: "(detached)" }),
    ).toEqual({ state: "none", name: "" });
  });

  it("starts from the current branch when changes come along", () => {
    expect(resolveRepositoryBase({ ...input, withChanges: true })).toEqual({
      state: "ready",
      name: "topic",
      ref: "topic",
    });
  });
});

it("shortens a list of names to what fits", () => {
  expect(namesLabel(["api", "web-app"])).toBe("api, web-app");
  expect(namesLabel(["api", "web-app", "e2e-tests", "auth", "search"])).toBe(
    "api, web-app, e2e-tests +2",
  );
});

it("counts in how many repositories a branch exists", () => {
  expect(sharedBranches([branches("main", "dev"), branches("main"), undefined])).toEqual([
    { name: "main", count: 2 },
    { name: "dev", count: 1 },
  ]);
});
