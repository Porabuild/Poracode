import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GitStatusResult, ProjectLocation } from "@/shared/contracts";
import { useGitStore } from "@/renderer/state/gitStore";
import { revertChanges } from "./revertChanges";

const bridgeMock = vi.hoisted(() => ({
  gitRevert: vi.fn<() => Promise<void>>(),
  gitRevertAll: vi.fn<() => Promise<void>>(),
  getGitStatus: vi.fn<() => Promise<GitStatusResult>>(),
}));
const toastMock = vi.hoisted(() => ({ danger: vi.fn<() => void>() }));

vi.mock("@/renderer/bridge", () => ({ readBridge: () => bridgeMock }));
vi.mock("@heroui/react", () => ({ toast: toastMock }));

const projectLocation: ProjectLocation = { kind: "posix", path: "/repo" };

const status: GitStatusResult = {
  isRepo: true,
  branch: "main",
  tracking: "origin/main",
  hasRemote: true,
  remoteInfo: null,
  ahead: 0,
  behind: 0,
  staged: [{ path: "a.ts", status: "M", staged: true, insertions: 1, deletions: 0 }],
  unstaged: [
    { path: "a.ts", status: "M", staged: false, insertions: 2, deletions: 1 },
    { path: "b.ts", status: "?", staged: false, insertions: 3, deletions: 0 },
  ],
  totalInsertions: 0,
  totalDeletions: 0,
};

function deferred() {
  let resolve!: () => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("revertChanges", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useGitStore.setState({ statuses: { p1: status }, worktreeStatuses: {} });
  });

  it("removes the file row before the host answers, then reconciles", async () => {
    const host = deferred();
    bridgeMock.gitRevert.mockReturnValueOnce(host.promise);
    bridgeMock.getGitStatus.mockResolvedValueOnce({ ...status, unstaged: [status.unstaged[1]!] });
    const onRefresh = vi.fn<() => void>();

    const done = revertChanges({
      projectLocation,
      storeKey: "p1",
      isWorktree: false,
      filePath: "a.ts",
      onRefresh,
    });

    // Optimistic: applied synchronously, while the bridge call is still pending.
    expect(useGitStore.getState().statuses["p1"]?.unstaged.map((f) => f.path)).toEqual(["b.ts"]);
    expect(useGitStore.getState().statuses["p1"]?.staged).toHaveLength(1);
    expect(bridgeMock.getGitStatus).not.toHaveBeenCalled();

    host.resolve();
    await done;

    expect(bridgeMock.gitRevert).toHaveBeenCalledWith({ projectLocation, filePath: "a.ts" });
    expect(bridgeMock.getGitStatus).toHaveBeenCalledTimes(1);
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it("clears every unstaged row immediately for revert all", async () => {
    const host = deferred();
    bridgeMock.gitRevertAll.mockReturnValueOnce(host.promise);
    bridgeMock.getGitStatus.mockResolvedValueOnce({ ...status, unstaged: [] });

    const done = revertChanges({
      projectLocation,
      storeKey: "p1",
      isWorktree: false,
      onRefresh: vi.fn<() => void>(),
    });

    expect(useGitStore.getState().statuses["p1"]?.unstaged).toEqual([]);
    host.resolve();
    await done;
    expect(bridgeMock.gitRevertAll).toHaveBeenCalledWith({ projectLocation });
    expect(bridgeMock.gitRevert).not.toHaveBeenCalled();
  });

  it("shows the error, restores the previous status synchronously, and refreshes when the host rejects", async () => {
    bridgeMock.gitRevert.mockRejectedValueOnce(new Error("permission denied"));
    const onRefresh = vi.fn<() => void>();

    await revertChanges({
      projectLocation,
      storeKey: "p1",
      isWorktree: false,
      filePath: "a.ts",
      onRefresh,
    });

    expect(useGitStore.getState().statuses["p1"]).toBe(status);
    expect(toastMock.danger).toHaveBeenCalledTimes(1);
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(bridgeMock.getGitStatus).not.toHaveBeenCalled();
  });

  it("spares a newer status that arrived while a failing revert was in flight", async () => {
    const host = Promise.withResolvers<void>();
    bridgeMock.gitRevert.mockReturnValueOnce(host.promise);
    const onRefresh = vi.fn<() => void>();

    const done = revertChanges({
      projectLocation,
      storeKey: "p1",
      isWorktree: false,
      filePath: "a.ts",
      onRefresh,
    });

    const newer = { ...status, branch: "other" };
    useGitStore.getState().setStatus("p1", newer);
    host.reject(new Error("permission denied"));
    await done;

    expect(useGitStore.getState().statuses["p1"]).toBe(newer);
    expect(toastMock.danger).toHaveBeenCalledTimes(1);
  });

  it("falls back to a refresh when there is no cached status key", async () => {
    bridgeMock.gitRevert.mockResolvedValueOnce();
    const onRefresh = vi.fn<() => void>();

    await revertChanges({
      projectLocation,
      storeKey: undefined,
      isWorktree: false,
      filePath: "a.ts",
      onRefresh,
    });

    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(useGitStore.getState().statuses["p1"]).toBe(status);
  });
});
