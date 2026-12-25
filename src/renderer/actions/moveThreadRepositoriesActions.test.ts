import { beforeEach, expect, it, vi } from "vitest";
import type { Thread } from "@/shared/contracts";
import {
  testRepositories,
  testRepository,
  workspaceProject,
} from "@/renderer/testUtils/repositories";

const mocks = vi.hoisted(() => ({
  bridge: {
    listProjectRepositories: vi.fn<() => Promise<unknown>>(),
    listWorktreeRepositories: vi.fn<() => Promise<unknown>>(async () => []),
    moveThreadToRepositoryWorktree: vi.fn<(payload: unknown) => Promise<unknown>>(),
  },
  moveAsToday: vi.fn<(threadId: string, withChanges: boolean) => Promise<void>>(),
  initialize: vi.fn<() => void>(),
  toast: { danger: vi.fn<() => void>(), info: vi.fn<() => void>(), success: vi.fn<() => void>() },
}));

vi.mock("@heroui/react", () => ({ toast: mocks.toast }));
vi.mock("@/renderer/bridge", () => ({
  readBridge: () => mocks.bridge,
  isRemoteSession: () => false,
}));
vi.mock("./moveThreadToWorktreeActions", () => ({ moveThreadToWorktree: mocks.moveAsToday }));
vi.mock("./repositoryWorktreeActions", () => ({ initializeRepositoryWorktree: mocks.initialize }));

import { useAppStore } from "@/renderer/state/appStore";
import {
  closeMoveThreadDialog,
  useMoveThreadDialogStore,
} from "@/renderer/state/projectRepositories/moveThreadDialogStore";
import { rememberRepositories } from "@/renderer/state/projectRepositories/knownRepositoryProjects";
import { __resetProjectRepositoriesForTest } from "@/renderer/state/projectRepositories/projectRepositoriesStore";
import {
  __resetWorktreeRepositoriesForTest,
  loadWorktreeRepositories,
} from "@/renderer/state/projectRepositories/worktreeRepositoriesStore";
import {
  moveThreadWithRepositories,
  requestMoveThreadToWorktree,
} from "./moveThreadRepositoriesActions";

const thread = { id: "thread-1", projectId: workspaceProject.id, status: "idle" } as Thread;

const move = {
  threadId: thread.id,
  selections: [{ repositoryId: "api", baseBranch: "main" }],
  withChanges: true,
  operationKey: "operation-1",
};

beforeEach(() => {
  vi.clearAllMocks();
  __resetProjectRepositoriesForTest();
  __resetWorktreeRepositoriesForTest();
  closeMoveThreadDialog();
  useAppStore.setState({ projects: [workspaceProject], threads: [thread] });
});

it("moves a thread of a single repository as before", async () => {
  mocks.bridge.listProjectRepositories.mockResolvedValue(
    testRepositories("single", [testRepository("")]),
  );
  await requestMoveThreadToWorktree(thread.id, true);
  expect(mocks.moveAsToday).toHaveBeenCalledWith(thread.id, true);
  expect(useMoveThreadDialogStore.getState().request).toBeNull();
});

it("asks which repositories move when there are several", async () => {
  mocks.bridge.listProjectRepositories.mockResolvedValue(
    testRepositories("folder", [testRepository("api"), testRepository("web-app")]),
  );
  await requestMoveThreadToWorktree(thread.id, false);
  expect(mocks.moveAsToday).not.toHaveBeenCalled();
  expect(useMoveThreadDialogStore.getState().request).toEqual({
    threadId: thread.id,
    withChanges: false,
  });
});

it("moves as before when a project never seen with several cannot be searched", async () => {
  mocks.bridge.listProjectRepositories.mockRejectedValue(new Error("scan failed"));
  await requestMoveThreadToWorktree(thread.id, true);
  expect(mocks.moveAsToday).toHaveBeenCalledWith(thread.id, true);
  expect(mocks.toast.danger).not.toHaveBeenCalled();
});

it("moves nothing when a project with several repositories cannot be searched", async () => {
  rememberRepositories(workspaceProject.id, true);
  mocks.bridge.listProjectRepositories.mockRejectedValue(new Error("offline"));
  await requestMoveThreadToWorktree(thread.id, true);
  expect(mocks.moveAsToday).not.toHaveBeenCalled();
  expect(mocks.toast.danger).toHaveBeenCalledTimes(1);
});

it("moves through one host call and follows the thread to its folder", async () => {
  mocks.bridge.moveThreadToRepositoryWorktree.mockResolvedValue({
    threadId: thread.id,
    worktreePath: "/work/.trees/fix",
    branch: "fix",
  });
  await moveThreadWithRepositories(workspaceProject, move);
  expect(mocks.bridge.moveThreadToRepositoryWorktree).toHaveBeenCalledWith(move);
  expect(useAppStore.getState().threads[0]).toMatchObject({
    worktreePath: "/work/.trees/fix",
    worktreeBranch: "fix",
  });
  await vi.waitFor(() => expect(mocks.initialize).toHaveBeenCalledTimes(1));
  expect(mocks.toast.success).toHaveBeenCalledExactlyOnceWith(
    'Moved the thread to a new worktree on "fix".',
    undefined,
  );
});

it.each([
  { kept: undefined, description: undefined },
  { kept: [], description: undefined },
  {
    kept: ["api", "web-app"],
    description: "Changes also remain in the original folder of api, web-app.",
  },
])("names the repositories that kept their changes: $kept", async ({ kept, description }) => {
  mocks.bridge.moveThreadToRepositoryWorktree.mockResolvedValue({
    threadId: thread.id,
    worktreePath: "/work/.trees/fix",
    branch: "fix",
    changesTransferred: true,
    ...(kept ? { changesKeptIn: kept } : {}),
  });
  await moveThreadWithRepositories(workspaceProject, move);
  expect(mocks.toast.success).toHaveBeenCalledExactlyOnceWith(
    expect.any(String),
    description ? { description } : undefined,
  );
  await vi.waitFor(() => expect(mocks.initialize).toHaveBeenCalledTimes(1));
});

it("sets up once when a lost answer is asked for again", async () => {
  mocks.bridge.moveThreadToRepositoryWorktree
    .mockRejectedValueOnce(new Error("connection lost"))
    .mockResolvedValue({ threadId: thread.id, worktreePath: "/work/.trees/fix", branch: "fix" });
  await expect(moveThreadWithRepositories(workspaceProject, move)).rejects.toThrow(
    "connection lost",
  );
  expect(mocks.initialize).not.toHaveBeenCalled();
  await moveThreadWithRepositories(workspaceProject, move);
  await vi.waitFor(() => expect(mocks.initialize).toHaveBeenCalledTimes(1));
  await loadWorktreeRepositories(workspaceProject.id, "/work/.trees/fix");
  expect(mocks.initialize).toHaveBeenCalledTimes(1);
});

it("says so when the repositories to set up cannot be read", async () => {
  mocks.bridge.moveThreadToRepositoryWorktree.mockResolvedValue({
    threadId: thread.id,
    worktreePath: "/work/.trees/fix",
    branch: "fix",
  });
  mocks.bridge.listWorktreeRepositories.mockRejectedValueOnce(new Error("disk is gone"));
  await moveThreadWithRepositories(workspaceProject, move);
  await vi.waitFor(() => expect(mocks.toast.danger).toHaveBeenCalledTimes(1));
  expect(mocks.initialize).not.toHaveBeenCalled();
});
