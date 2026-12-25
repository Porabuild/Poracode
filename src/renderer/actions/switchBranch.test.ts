import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GitStatusResult, ProjectLocation } from "@/shared/contracts";
import { useGitStore } from "@/renderer/state/gitStore";

const { toastDangerMock, toastInfoMock, bridgeMock } = vi.hoisted(() => ({
  toastInfoMock: vi.fn<(message: string) => void>(),
  toastDangerMock: vi.fn<(message: string) => void>(),
  bridgeMock: {
    gitSwitchBranch: vi.fn<
      (input: unknown) => Promise<{
        branch: string;
        tracking: string;
        ahead: number;
        behind: number;
      }>
    >(),
    gitListBranches: vi.fn<(input: unknown) => Promise<unknown>>(),
    gitListWorktrees: vi.fn<(input: unknown) => Promise<unknown>>(),
  },
}));

vi.mock("@/renderer/bridge", () => ({
  readBridge: () => bridgeMock,
}));

vi.mock("@heroui/react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@heroui/react")>();
  return {
    ...actual,
    toast: Object.assign(vi.fn<() => void>(), {
      danger: toastDangerMock,
      success: vi.fn<() => void>(),
      info: toastInfoMock,
    }),
  };
});

import { switchBranchOptimistically } from "./switchBranch";

const projectLocation: ProjectLocation = { kind: "posix", path: "/repo" };

function makeStatus(branch: string): GitStatusResult {
  return {
    isRepo: true,
    branch,
    tracking: `origin/${branch}`,
    hasRemote: true,
    remoteInfo: null,
    ahead: 0,
    behind: 0,
    staged: [],
    unstaged: [],
    totalInsertions: 0,
    totalDeletions: 0,
  };
}

describe("switchBranchOptimistically", () => {
  const { gitSwitchBranch } = bridgeMock;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => {});
    useGitStore.setState({ statuses: {}, worktreeStatuses: {} });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("updates the project branch immediately and merges host tracking info on confirmation", async () => {
    const pending = Promise.withResolvers<{
      branch: string;
      tracking: string;
      ahead: number;
      behind: number;
    }>();
    gitSwitchBranch.mockReturnValue(pending.promise);
    useGitStore.getState().setStatus("p1", makeStatus("main"));

    switchBranchOptimistically({
      projectId: "p1",
      projectLocation,
      branch: "feature",
      createNew: false,
    });

    expect(useGitStore.getState().statuses["p1"]?.branch).toBe("feature");

    pending.resolve({ branch: "feature", tracking: "origin/feature", ahead: 2, behind: 1 });
    await Promise.resolve();
    await Promise.resolve();

    expect(useGitStore.getState().statuses["p1"]).toMatchObject({
      branch: "feature",
      tracking: "origin/feature",
      ahead: 2,
      behind: 1,
    });
  });

  it("updates the worktree status bucket when statusKey is provided", () => {
    gitSwitchBranch.mockReturnValue(new Promise(() => {}));
    useGitStore.getState().setWorktreeStatus("wt-1", makeStatus("main"));

    switchBranchOptimistically({
      projectId: "p1",
      statusKey: "wt-1",
      projectLocation,
      branch: "wt-branch",
      createNew: false,
    });

    expect(useGitStore.getState().worktreeStatuses["wt-1"]?.branch).toBe("wt-branch");
  });

  it("restores the initial baseline when overlapping switches both fail", async () => {
    const first = Promise.withResolvers<never>();
    const second = Promise.withResolvers<never>();
    gitSwitchBranch.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    useGitStore.getState().setStatus("p1", makeStatus("main"));

    switchBranchOptimistically({
      projectId: "p1",
      projectLocation,
      branch: "branch-b",
      createNew: false,
    });
    expect(useGitStore.getState().statuses["p1"]?.branch).toBe("branch-b");

    switchBranchOptimistically({
      projectId: "p1",
      projectLocation,
      branch: "branch-c",
      createNew: false,
    });
    expect(useGitStore.getState().statuses["p1"]?.branch).toBe("branch-c");

    first.reject(new Error("dirty tree"));
    await Promise.resolve();
    await Promise.resolve();
    // Superseded failure does not toast or disturb the newer pending switch.
    expect(useGitStore.getState().statuses["p1"]?.branch).toBe("branch-c");

    second.reject(new Error("dirty tree"));
    await Promise.resolve();
    await Promise.resolve();
    expect(useGitStore.getState().statuses["p1"]?.branch).toBe("main");
    expect(toastDangerMock).toHaveBeenCalledTimes(1);
  });

  it("ignores an older switch that resolves after a newer switch", async () => {
    const first = Promise.withResolvers<{
      branch: string;
      tracking: string;
      ahead: number;
      behind: number;
    }>();
    const second = Promise.withResolvers<{
      branch: string;
      tracking: string;
      ahead: number;
      behind: number;
    }>();
    gitSwitchBranch.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    useGitStore.getState().setStatus("p1", makeStatus("main"));

    switchBranchOptimistically({
      projectId: "p1",
      projectLocation,
      branch: "branch-b",
      createNew: false,
    });
    switchBranchOptimistically({
      projectId: "p1",
      projectLocation,
      branch: "branch-c",
      createNew: false,
    });

    second.resolve({ branch: "branch-c", tracking: "origin/branch-c", ahead: 1, behind: 0 });
    await Promise.resolve();
    await Promise.resolve();
    expect(useGitStore.getState().statuses["p1"]?.branch).toBe("branch-c");

    first.resolve({ branch: "branch-b", tracking: "origin/branch-b", ahead: 0, behind: 0 });
    await Promise.resolve();
    await Promise.resolve();
    expect(useGitStore.getState().statuses["p1"]?.branch).toBe("branch-c");
  });

  it("takes a branch from its worktree only when asked, then names that worktree", async () => {
    const result = { branch: "main", tracking: "origin/main", ahead: 0, behind: 0 };
    gitSwitchBranch.mockResolvedValue(result);
    const branches = { current: "main", branches: [], defaultBranch: "main" };
    const worktrees = [{ path: "/wt", branch: "", commit: "abc", isMain: false }];
    bridgeMock.gitListBranches.mockResolvedValue(branches);
    bridgeMock.gitListWorktrees.mockResolvedValue({ worktrees });
    const input = { projectId: "p1", projectLocation, branch: "main", createNew: false };

    switchBranchOptimistically(input);
    await vi.waitFor(() => expect(gitSwitchBranch).toHaveBeenCalledTimes(1));
    expect(gitSwitchBranch).toHaveBeenLastCalledWith({
      projectLocation,
      branch: "main",
      createNew: false,
    });
    expect(bridgeMock.gitListWorktrees).not.toHaveBeenCalled();

    switchBranchOptimistically({ ...input, takeFromWorktree: "/wt" });
    expect(gitSwitchBranch).toHaveBeenLastCalledWith(
      expect.objectContaining({ detachOtherWorktree: true }),
    );
    await vi.waitFor(() =>
      expect(useGitStore.getState().worktrees["p1"]).toMatchObject([{ path: "/wt", branch: "" }]),
    );
    await vi.waitFor(() =>
      expect(toastInfoMock).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('"wt"')),
    );
  });
});
