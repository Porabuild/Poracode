import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectRepositories, WorktreeRepository } from "@/shared/contracts";
import { RemoteClientError } from "@/shared/remote/clientErrors";
import {
  testRepositories,
  testRepository,
  workspaceProject,
} from "@/renderer/testUtils/repositories";

const mocks = vi.hoisted(() => ({
  bridge: {
    listProjectRepositories: vi.fn<() => Promise<unknown>>(),
    gitListBranches: vi.fn<(payload: unknown) => Promise<unknown>>(),
    createRepositoryWorktree: vi.fn<(payload: unknown) => Promise<unknown>>(),
    addWorktreeRepositories: vi.fn<(payload: unknown) => Promise<unknown>>(),
    listWorktreeRepositories: vi.fn<() => Promise<unknown>>(),
  },
  runSetup: vi.fn<(...args: unknown[]) => Promise<void>>(),
  uncertain: vi.fn<(error: unknown) => boolean>(() => false),
}));

vi.mock("@/renderer/bridge", () => ({
  readBridge: () => mocks.bridge,
  isRemoteSession: () => false,
}));
vi.mock("./worktreeLaunchActions", () => ({
  primeWorktreeGitState: vi.fn<() => Promise<void>>(async () => undefined),
  runWorktreeSetupScript: mocks.runSetup,
}));
vi.mock("./threadCommandOutcomeActions", () => ({
  isRemoteCommandOutcomeUncertainError: mocks.uncertain,
}));

import { useAppStore } from "@/renderer/state/appStore";
import { useGitStore } from "@/renderer/state/gitStore";
import { __reloadKnownRepositoriesForTest } from "@/renderer/state/projectRepositories/knownRepositoryProjects";
import {
  __resetProjectRepositoriesForTest,
  loadProjectRepositories,
  useProjectRepositoriesStore,
} from "@/renderer/state/projectRepositories/projectRepositoriesStore";
import { __resetRepositoryBranchesForTest } from "@/renderer/state/projectRepositories/repositoryBranches";
import {
  __resetRepositorySelectionForTest,
  updateRepositoryDraft,
  useRepositorySelectionStore,
} from "@/renderer/state/projectRepositories/repositorySelectionStore";
import {
  __resetWorktreeRepositoriesForTest,
  acceptWorktreeRepositories,
} from "@/renderer/state/projectRepositories/worktreeRepositoriesStore";
import {
  addRepositoriesToThread,
  createThreadRepositoryWorktree,
  initializeRepositoryWorktree,
  launchesWithoutRepositories,
  planRepositoryLaunch,
} from "./repositoryWorktreeActions";

const project = {
  ...workspaceProject,
  scripts: { setupScript: "bun install" },
} as never as typeof workspaceProject;
const WORKTREE = { useWorktree: true, withChanges: false };

function known(data: ProjectRepositories) {
  useProjectRepositoriesStore.setState({ entries: { [project.id]: { data, loading: false } } });
}

function checkout(repositoryId: string): WorktreeRepository {
  return {
    repositoryId,
    name: repositoryId || "acme-workspace",
    location: { kind: "posix", path: `/work/.trees/fix/${repositoryId}` },
    branch: "fix",
    state: "ready",
  } as WorktreeRepository;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.uncertain.mockReturnValue(false);
  mocks.bridge.gitListBranches.mockResolvedValue({
    current: "main",
    branches: [{ name: "main", isRemote: false }],
  });
  __resetProjectRepositoriesForTest();
  __resetRepositoryBranchesForTest();
  __resetRepositorySelectionForTest();
  __resetWorktreeRepositoriesForTest();
  useAppStore.setState({ projects: [project], threads: [] });
  useGitStore.setState({ branches: {}, statuses: {} });
});

describe("planRepositoryLaunch", () => {
  it("asks nothing for a single repository", async () => {
    known(testRepositories("single", [testRepository("")]));
    expect(launchesWithoutRepositories(project.id, true)).toBe(true);
    expect(await planRepositoryLaunch(project, WORKTREE)).toEqual({ kind: "one-branch" });
    for (const call of Object.values(mocks.bridge)) expect(call).not.toHaveBeenCalled();
  });

  it("uses the main checkout in Branch mode, except for separate folders", async () => {
    const both = [testRepository("api"), testRepository("web-app")];
    known(testRepositories("folder", both));
    const inPlace = { useWorktree: false, withChanges: false };
    expect((await planRepositoryLaunch(project, inPlace)).kind).toBe("main-checkout");
    known(testRepositories("separate", both));
    expect((await planRepositoryLaunch(project, inPlace)).kind).toBe("worktree");
  });

  it("sends each repository with its base branch", async () => {
    known(testRepositories("folder", [testRepository("api"), testRepository("web-app")]));
    updateRepositoryDraft(project.id, { selected: ["web-app"] });
    expect(await planRepositoryLaunch(project, WORKTREE)).toMatchObject({
      kind: "worktree",
      attempt: { selections: [{ repositoryId: "web-app", baseBranch: "main" }] },
    });
  });

  it("starts on the project's own repository alone, except where there is none", async () => {
    const both = [testRepository(""), testRepository("api")];
    updateRepositoryDraft(project.id, { selected: [] });
    known(testRepositories("superproject", both));
    expect(await planRepositoryLaunch(project, WORKTREE)).toMatchObject({
      kind: "worktree",
      attempt: { selections: [{ repositoryId: "", baseBranch: "main" }] },
    });
    for (const layout of ["folder", "separate"] as const) {
      known(testRepositories(layout, [testRepository("api"), testRepository("web-app")]));
      await expect(planRepositoryLaunch(project, WORKTREE)).rejects.toThrow("Choose repositories");
    }
  });

  it("sends the base branch of a listed root with the others", async () => {
    known(
      testRepositories("superproject", [
        testRepository(""),
        testRepository("api", { source: "added" }),
      ]),
    );
    mocks.bridge.gitListBranches.mockResolvedValue({
      current: "main",
      branches: [
        { name: "main", isRemote: false },
        { name: "develop", isRemote: false },
      ],
    });
    updateRepositoryDraft(project.id, { bases: { "": "develop" } });
    expect(await planRepositoryLaunch(project, WORKTREE)).toMatchObject({
      attempt: {
        selections: [
          { repositoryId: "", baseBranch: "develop" },
          { repositoryId: "api", baseBranch: "main" },
        ],
      },
    });
  });

  it("names the repository whose base branch is gone", async () => {
    known(
      testRepositories("folder", [
        testRepository("api"),
        testRepository("web-app", { baseBranch: "develop" }),
      ]),
    );
    await expect(planRepositoryLaunch(project, WORKTREE)).rejects.toThrow(
      "web-app: develop not found",
    );
  });

  it("starts as ever after a failed search of a project never seen with several", async () => {
    mocks.bridge.listProjectRepositories.mockRejectedValue(new Error("scan failed"));
    await loadProjectRepositories(project.id);
    expect(launchesWithoutRepositories(project.id, true)).toBe(true);
    expect(await planRepositoryLaunch(project, WORKTREE)).toEqual({ kind: "one-branch" });
    expect(mocks.bridge.listProjectRepositories).toHaveBeenCalledOnce();
  });

  it("starts as ever on an older host, without asking it again", async () => {
    mocks.bridge.listProjectRepositories.mockRejectedValue(
      new RemoteClientError("not available", 403, "git_procedure_not_allowed"),
    );
    await loadProjectRepositories(project.id);
    for (let launch = 0; launch < 3; launch += 1) {
      expect(launchesWithoutRepositories(project.id, true)).toBe(true);
      expect(await planRepositoryLaunch(project, WORKTREE)).toEqual({ kind: "one-branch" });
    }
    expect(mocks.bridge.listProjectRepositories).toHaveBeenCalledOnce();
  });

  it("does not start in one checkout when a project with several cannot be searched", async () => {
    mocks.bridge.listProjectRepositories.mockResolvedValueOnce(
      testRepositories("folder", [testRepository("api"), testRepository("web-app")]),
    );
    await loadProjectRepositories(project.id);
    // After a restart only the stored mark is left.
    useProjectRepositoriesStore.setState({ entries: {} });
    __reloadKnownRepositoriesForTest();
    expect(launchesWithoutRepositories(project.id, true)).toBe(false);
    mocks.bridge.listProjectRepositories.mockRejectedValue(new Error("offline"));
    await expect(planRepositoryLaunch(project, WORKTREE)).rejects.toThrow(
      "Couldn't look for repositories in this folder.",
    );
  });
});

describe("createThreadRepositoryWorktree", () => {
  async function plan() {
    known(testRepositories("folder", [testRepository("api"), testRepository("web-app")]));
    updateRepositoryDraft(project.id, { selected: ["api", "web-app"] });
    const result = await planRepositoryLaunch(project, WORKTREE);
    if (result.kind !== "worktree") throw new Error("expected a worktree");
    return result.attempt;
  }

  it("keeps the selection and starts a new operation after a definite failure", async () => {
    const attempt = await plan();
    mocks.bridge.createRepositoryWorktree.mockRejectedValue(new Error("web-app: disk full"));
    await expect(createThreadRepositoryWorktree(project, "thread-1", attempt)).rejects.toThrow(
      "web-app: disk full",
    );
    const draft = useRepositorySelectionStore.getState().drafts[project.id];
    expect(draft?.selected).toEqual(["api", "web-app"]);
    expect(draft?.failure).toEqual({ message: "web-app: disk full", threadId: "thread-1" });
    expect((await plan()).operationKey).not.toBe(attempt.operationKey);
  });

  it("continues the same operation when the answer was lost", async () => {
    const attempt = await plan();
    mocks.uncertain.mockReturnValue(true);
    mocks.bridge.createRepositoryWorktree.mockRejectedValue(new Error("connection lost"));
    await expect(createThreadRepositoryWorktree(project, "thread-1", attempt)).rejects.toThrow(
      "connection lost",
    );
    expect(await plan()).toEqual(attempt);
  });
});

it("runs the project's setup script first, then each repository's own", () => {
  known(
    testRepositories("superproject", [
      testRepository(""),
      testRepository("api", { setupScript: "make deps" }),
      testRepository("web-app"),
    ]),
  );
  const api = checkout("api");
  initializeRepositoryWorktree(project, "/work/.trees/fix", [
    api,
    checkout("web-app"),
    checkout(""),
  ]);
  expect(mocks.runSetup.mock.calls).toEqual([
    [project, "/work/.trees/fix", "bun install"],
    [project, "/work/.trees/fix", "make deps", { repository: api }],
  ]);
});

it("sets up only the repositories added to a running thread", async () => {
  known(
    testRepositories("folder", [
      testRepository("api", { setupScript: "make deps" }),
      testRepository("web-app", { setupScript: "bun install" }),
    ]),
  );
  const path = "/work/.trees/fix";
  acceptWorktreeRepositories(project.id, path, [checkout("api")]);
  mocks.bridge.addWorktreeRepositories.mockResolvedValue([checkout("api"), checkout("web-app")]);
  const selections = [{ repositoryId: "web-app", baseBranch: "main" }];
  await addRepositoriesToThread(project, path, selections, "operation-1");
  expect(mocks.bridge.addWorktreeRepositories).toHaveBeenCalledWith({
    projectId: project.id,
    worktreePath: path,
    selections,
    operationKey: "operation-1",
  });
  expect(mocks.runSetup).toHaveBeenCalledTimes(1);
  expect(mocks.runSetup.mock.calls[0]?.[2]).toBe("bun install");
});
