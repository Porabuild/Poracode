import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Thread } from "@/shared/contracts";
import {
  testRepositories,
  testRepository,
  workspaceProject,
} from "@/renderer/testUtils/repositories";

const TREE = "/work/.trees/fix-login";
const mocks = vi.hoisted(() => ({
  bridge: {
    listProjectRepositories: vi.fn<() => Promise<unknown>>(),
    listWorktreeRepositories: vi.fn<() => Promise<unknown>>(),
    inspectWorktreeRemoval: vi.fn<() => Promise<unknown>>(),
    closeThread: vi.fn<() => Promise<void>>(async () => undefined),
  },
  deleteWorktreeGroup: vi.fn<(...args: unknown[]) => void>(),
}));
vi.mock("@/renderer/bridge", () => ({
  readBridge: () => mocks.bridge,
  isRemoteSession: () => false,
  isMac: () => true,
  isWindows: () => false,
}));
vi.mock(import("./worktreeActions"), async (importOriginal) => ({
  ...(await importOriginal()),
  deleteWorktreeGroup: mocks.deleteWorktreeGroup,
}));

import { useAppStore } from "@/renderer/state/appStore";
import {
  __resetProjectRepositoriesForTest,
  loadProjectRepositories,
} from "@/renderer/state/projectRepositories/projectRepositoriesStore";
import { __resetWorktreeRepositoriesForTest } from "@/renderer/state/projectRepositories/worktreeRepositoriesStore";
import { setConfirmThreadDelete } from "@/renderer/state/threadDeletePreference";
import { useWorktreeDeleteStore } from "@/renderer/state/worktreeDeleteStore";
import {
  deleteThreadsAndOwnedWorktrees,
  removeConfirmedThreadsAndWorktrees,
  requestDeleteThread,
} from "./threadActions";
import { requestWorktreeGroupRemoval } from "./worktreeRemovalActions";

const { id } = workspaceProject;
const thread = {
  id: "thread-1",
  projectId: id,
  title: "Fix login redirect",
  status: "idle",
  worktreePath: TREE,
  worktreeBranch: "fix-login",
} as Thread;
const clean = [{ repositoryId: "api", name: "api", uncommitted: 0, unpushed: 0 }];
const work = [{ repositoryId: "api", name: "api", uncommitted: 1, unpushed: 0 }];
const dialog = () => useWorktreeDeleteStore.getState().dialog;

async function show(layout: "single" | "folder") {
  mocks.bridge.listProjectRepositories.mockResolvedValue(
    testRepositories(
      layout,
      layout === "single"
        ? [testRepository("")]
        : [testRepository("api"), testRepository("web-app")],
    ),
  );
  await loadProjectRepositories(id);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  __resetProjectRepositoriesForTest();
  __resetWorktreeRepositoriesForTest();
  setConfirmThreadDelete(false);
  useWorktreeDeleteStore.setState({ dialog: null });
  useAppStore.setState({ projects: [workspaceProject], threads: [thread] });
});

describe("deleting a thread after Don't ask again", () => {
  const remove = () => requestDeleteThread(thread.id, TREE, id);

  it("still asks when work would be lost", async () => {
    await show("folder");
    mocks.bridge.inspectWorktreeRemoval.mockResolvedValue(work);
    remove();
    await vi.waitFor(() =>
      expect(dialog()).toMatchObject({ kind: "single-thread", worktreePath: TREE }),
    );
    expect(mocks.deleteWorktreeGroup).not.toHaveBeenCalled();
  });

  it("still asks when the check failed", async () => {
    await show("folder");
    mocks.bridge.inspectWorktreeRemoval.mockRejectedValue(new Error("offline"));
    remove();
    await vi.waitFor(() => expect(dialog()?.kind).toBe("single-thread"));
    expect(mocks.deleteWorktreeGroup).not.toHaveBeenCalled();
  });

  it("does not ask when nothing would be lost", async () => {
    await show("folder");
    mocks.bridge.inspectWorktreeRemoval.mockResolvedValue(clean);
    remove();
    await vi.waitFor(() => expect(mocks.deleteWorktreeGroup).toHaveBeenCalledOnce());
    expect(mocks.deleteWorktreeGroup.mock.calls[0]?.[3]).not.toHaveProperty(
      "confirmedRepositoryWork",
    );
    expect(dialog()).toBeNull();
  });

  it("does not ask only because a folder stays", async () => {
    await show("folder");
    mocks.bridge.inspectWorktreeRemoval.mockResolvedValue([{ ...clean[0], kept: true }]);
    remove();
    await vi.waitFor(() => expect(mocks.deleteWorktreeGroup).toHaveBeenCalledOnce());
    expect(mocks.deleteWorktreeGroup.mock.calls[0]?.[3]).not.toHaveProperty(
      "confirmedRepositoryWork",
    );
    expect(dialog()).toBeNull();
  });

  it("deletes at once in a project with one repository", async () => {
    await show("single");
    remove();
    expect(mocks.deleteWorktreeGroup).toHaveBeenCalledOnce();
    expect(mocks.bridge.inspectWorktreeRemoval).not.toHaveBeenCalled();
  });

  it("searches a project that was not searched yet", async () => {
    mocks.bridge.listProjectRepositories.mockResolvedValue(
      testRepositories("folder", [testRepository("api"), testRepository("web-app")]),
    );
    mocks.bridge.inspectWorktreeRemoval.mockResolvedValue(work);
    remove();
    await vi.waitFor(() => expect(dialog()?.kind).toBe("single-thread"));
  });
});

it("asks before a bulk removal loses work, and removes everything once confirmed", async () => {
  await show("folder");
  mocks.bridge.inspectWorktreeRemoval.mockResolvedValue(work);
  deleteThreadsAndOwnedWorktrees([thread]);
  await vi.waitFor(() =>
    expect(dialog()).toMatchObject({
      kind: "threads",
      threadIds: [thread.id],
      worktrees: [{ worktreePath: TREE, atRisk: work }],
    }),
  );
  expect(mocks.deleteWorktreeGroup).not.toHaveBeenCalled();
  const shown = dialog();
  if (shown?.kind !== "threads") throw new Error("Expected the list of threads.");
  removeConfirmedThreadsAndWorktrees(shown.threadIds, shown.worktrees);
  expect(mocks.deleteWorktreeGroup).toHaveBeenCalledExactlyOnceWith(id, TREE, [thread.id], {
    confirmedRepositoryWork: [{ repositoryId: "api", uncommitted: 1, unpushed: 0 }],
    onThreadsChanged: expect.any(Function),
  });
});

it("agrees in a bulk removal only to the worktrees whose work was listed", async () => {
  await show("folder");
  const others = ["unread", "clean"].map(
    (name) => ({ ...thread, id: name, worktreePath: `/work/.trees/${name}` }) as Thread,
  );
  useAppStore.setState({ threads: [thread, ...others] });
  removeConfirmedThreadsAndWorktrees(
    [thread.id, "unread", "clean"],
    [
      { projectId: id, worktreePath: TREE, atRisk: work },
      { projectId: id, worktreePath: "/work/.trees/unread", atRisk: [], failure: {} },
    ],
  );
  const consents = mocks.deleteWorktreeGroup.mock.calls.map(([, path, , options]) => [
    path,
    (options as { confirmedRepositoryWork?: unknown }).confirmedRepositoryWork,
  ]);
  expect(consents).toEqual([
    [TREE, [{ repositoryId: "api", uncommitted: 1, unpushed: 0 }]],
    ["/work/.trees/unread", undefined],
    ["/work/.trees/clean", undefined],
  ]);
});

it("confirms a worktree with several repositories and removes any other at once", async () => {
  await show("folder");
  await requestWorktreeGroupRemoval(id, TREE, [thread.id]);
  expect(dialog()).toMatchObject({ kind: "worktree", worktreeBranch: "fix-login" });
  expect(mocks.deleteWorktreeGroup).not.toHaveBeenCalled();

  useWorktreeDeleteStore.setState({ dialog: null });
  __resetProjectRepositoriesForTest();
  await show("single");
  void requestWorktreeGroupRemoval(id, TREE, [thread.id]);
  expect(mocks.deleteWorktreeGroup).toHaveBeenCalledOnce();
  expect(dialog()).toBeNull();
});

it("names a worktree without a thread by its branch, not by its folder's path", async () => {
  useAppStore.setState({ threads: [] });
  await show("folder");
  mocks.bridge.listWorktreeRepositories.mockResolvedValue([
    { repositoryId: "api", name: "api", branch: "poracode/fix-login", state: "ready" },
  ]);
  await requestWorktreeGroupRemoval(id, TREE, []);
  expect(dialog()).toMatchObject({ kind: "worktree", worktreeBranch: "poracode/fix-login" });

  __resetWorktreeRepositoriesForTest();
  mocks.bridge.listWorktreeRepositories.mockRejectedValue(new Error("offline"));
  await requestWorktreeGroupRemoval(id, TREE, []);
  expect(dialog()).toMatchObject({ kind: "worktree", worktreeBranch: "fix-login" });
});
