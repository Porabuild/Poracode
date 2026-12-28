import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Thread, WorktreeRepository } from "@/shared/contracts";
import { RemoteClientError } from "@/shared/remote/client";
import { useAppStore } from "@/renderer/state/appStore";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { resetDevTerminalStore, useDevTerminalStore } from "@/renderer/state/devTerminalStore";
import { useGitStore } from "@/renderer/state/gitStore";
import { usePanelStore } from "@/renderer/state/panelStore";
import { rememberRepositories } from "@/renderer/state/projectRepositories/knownRepositoryProjects";
import {
  __resetWorktreeRepositoriesForTest,
  acceptWorktreeRepositories,
} from "@/renderer/state/projectRepositories/worktreeRepositoriesStore";
import { useWorktreeDeleteStore } from "@/renderer/state/worktreeDeleteStore";
import {
  deleteWorktreeGroup,
  dismissWorktreeUi,
  linkedWorktreeThreadIds,
  performWorktreeRemoval,
} from "./worktreeActions";

const toastDanger = vi.hoisted(() => vi.fn<(message: string) => void>());
vi.mock("@heroui/react", () => ({ toast: { danger: toastDanger } }));

const bridge = vi.hoisted(() => ({
  gitRemoveWorktree: vi.fn<(payload: unknown) => Promise<void>>(async () => undefined),
  listWorktreeRepositories: vi.fn<() => Promise<unknown>>(async () => []),
  gitDeleteBranch: vi.fn<() => Promise<void>>(async () => undefined),
  gitListBranches: vi.fn<() => Promise<unknown>>(async () => ({ current: "", branches: [] })),
}));
vi.mock(import("@/renderer/bridge"), async (importOriginal) => ({
  ...(await importOriginal()),
  readBridge: () => bridge as never,
}));

vi.mock("@/renderer/utils/shellUtils", () => ({
  closeThreads: vi.fn<(ids: readonly string[]) => Promise<void>>().mockResolvedValue(undefined),
  runShellScriptToCompletion: vi.fn<() => Promise<void>>(),
}));

beforeEach(() => {
  toastDanger.mockClear();
  bridge.gitRemoveWorktree.mockClear();
  __resetWorktreeRepositoriesForTest();
  useWorktreeDeleteStore.setState({ dialog: null });
  useAppStore.setState({ projects: [], threads: [] });
  resetDevTerminalStore();
  usePanelStore.setState({ gitReviewContext: null, filesPanelContext: null });
});
afterEach(() => vi.restoreAllMocks());

function pairedWorktree() {
  const project = {
    ...useAppStore.getState().addProject({ kind: "posix", path: "/repo" }),
    remoteServerId: "host",
    remoteId: "host-project",
  };
  const thread: Thread = {
    id: "projected-thread",
    remoteServerId: "host",
    remoteId: "host-thread",
    projectId: project.id,
    title: "Selected",
    agentKind: "codex",
    config: { model: "default" },
    status: "idle",
    attention: "none",
    canResumeWithConfig: false,
    archived: false,
    done: false,
    starred: false,
    worktreePath: "/repo/worktree",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  useAppStore.setState({ projects: [project], threads: [thread] });
  return { project, thread };
}

it.each([
  { status: 409, code: "worktree_threads_changed", fallback: true },
  { status: 409, code: "thread_stop_unconfirmed", fallback: true },
  { status: 500, code: "worktree_remove_failed", fallback: false },
  { status: 0, code: "network_error", fallback: false },
  { status: 409, code: "command_outcome_uncertain", fallback: false },
])("handles paired-host removal error $code safely", async ({ status, code, fallback }) => {
  const { project, thread } = pairedWorktree();
  const send = vi
    .spyOn(useRemoteServersStore.getState(), "sendThreadCommand")
    .mockRejectedValue(new RemoteClientError("Removal refused", status, code));
  const onThreadsChanged = vi.fn<() => void>();

  deleteWorktreeGroup(project.id, thread.worktreePath!, [thread.id], { onThreadsChanged });

  await vi.waitFor(() =>
    expect(send).toHaveBeenCalledExactlyOnceWith("host", {
      kind: "delete-worktree-group",
      threadId: "host-thread",
      projectId: "host-project",
      worktreePath: thread.worktreePath,
      threadIds: ["host-thread"],
    }),
  );
  await vi.waitFor(() => expect(useAppStore.getState().threads[0]?.archived).toBe(false));
  await vi.waitFor(() => {
    expect(onThreadsChanged).toHaveBeenCalledTimes(fallback ? 1 : 0);
    expect(toastDanger).toHaveBeenCalledTimes(fallback ? 0 : 1);
  });
});

const confirmed = [{ repositoryId: "api", uncommitted: 1, unpushed: 0 }];
const refusal = new RemoteClientError(
  "This would delete unsaved work in api.",
  409,
  "repository_work_at_risk",
);
const dialog = () => useWorktreeDeleteStore.getState().dialog;

it("asks again with the threads restored when the host finds work at risk", async () => {
  const { project, thread } = pairedWorktree();
  const send = vi
    .spyOn(useRemoteServersStore.getState(), "sendThreadCommand")
    .mockRejectedValueOnce(refusal)
    .mockResolvedValue(undefined);

  deleteWorktreeGroup(project.id, thread.worktreePath!, [thread.id]);

  await vi.waitFor(() =>
    expect(dialog()).toMatchObject({
      kind: "worktree",
      worktreePath: thread.worktreePath,
      threadIds: [thread.id],
      hasWorkAtRisk: true,
    }),
  );
  expect(toastDanger).not.toHaveBeenCalled();
  expect(useAppStore.getState().threads[0]?.archived).toBe(false);
  expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0]?.[1]).not.toHaveProperty("confirmedRepositoryWork");

  useWorktreeDeleteStore.getState().closeDialog();
  deleteWorktreeGroup(project.id, thread.worktreePath!, [thread.id], {
    confirmedRepositoryWork: confirmed,
  });
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  expect(send.mock.calls[1]?.[1]).toMatchObject({
    kind: "delete-worktree-group",
    confirmedRepositoryWork: confirmed,
  });
});

it("does not replace a question that is already on screen", async () => {
  const { project, thread } = pairedWorktree();
  vi.spyOn(useRemoteServersStore.getState(), "sendThreadCommand").mockRejectedValue(refusal);
  const open = {
    kind: "branch-unmerged",
    projectId: project.id,
    worktreeBranch: "other",
    error: "not fully merged",
  } as const;
  useWorktreeDeleteStore.setState({ dialog: open });
  deleteWorktreeGroup(project.id, thread.worktreePath!, [thread.id]);
  await vi.waitFor(() => expect(toastDanger).toHaveBeenCalledWith(refusal.message));
  expect(dialog()).toBe(open);
});

it("removes a worktree without threads, always saying what the user agreed to lose", async () => {
  const { project } = pairedWorktree();
  const path = "/repo/empty";
  rememberRepositories(project.id, true);
  acceptWorktreeRepositories(project.id, path, [
    {
      repositoryId: "api",
      name: "api",
      location: { kind: "posix", path: `${path}/api` },
      branch: "fix",
      baseBranch: "main",
      createdByUs: true,
      state: "ready",
    } as WorktreeRepository,
  ]);
  bridge.gitRemoveWorktree.mockRejectedValueOnce(refusal);
  deleteWorktreeGroup(project.id, path, []);
  await vi.waitFor(() => expect(dialog()).toMatchObject({ kind: "worktree", threadIds: [] }));
  // Without the field, the host takes `force` as an order to discard the work.
  expect(bridge.gitRemoveWorktree.mock.calls[0]?.[0]).toMatchObject({
    force: true,
    confirmedRepositoryWork: [],
  });

  deleteWorktreeGroup(project.id, path, [], { confirmedRepositoryWork: confirmed });
  await vi.waitFor(() => expect(bridge.gitRemoveWorktree).toHaveBeenCalledTimes(2));
  expect(bridge.gitRemoveWorktree.mock.calls[1]?.[0]).toMatchObject({
    path,
    deleteBranch: true,
    confirmedRepositoryWork: confirmed,
  });
});

it("reads an unknown folder's repositories first, so all their branches go too", async () => {
  const { project } = pairedWorktree();
  rememberRepositories(project.id, true);
  bridge.gitDeleteBranch.mockClear();
  bridge.listWorktreeRepositories.mockResolvedValueOnce([
    {
      repositoryId: "api",
      name: "api",
      location: { kind: "posix", path: "/repo/cold/api" },
      branch: "fix",
      createdByUs: true,
      state: "ready",
    },
  ]);
  await performWorktreeRemoval(project, "/repo/cold", "fix");
  expect(bridge.gitRemoveWorktree.mock.calls[0]?.[0]).toMatchObject({
    path: "/repo/cold",
    deleteBranch: true,
  });
  expect(bridge.gitDeleteBranch).not.toHaveBeenCalled();
});

it("keeps the global terminal open when a saved worktree scope is removed", () => {
  const worktreePath = "C:/repo/worktree";
  const store = useDevTerminalStore.getState();
  store.openWorktreePanel("project", worktreePath);
  store.addTab("project", "Worktree", worktreePath);
  store.openGlobalPanel();

  dismissWorktreeUi(worktreePath);

  expect(useDevTerminalStore.getState()).toMatchObject({
    isOpen: true,
    source: "global",
    tabs: [],
  });
});

it("closes a project terminal when its worktree scope is removed", () => {
  const worktreePath = "C:/repo/worktree";
  useDevTerminalStore.getState().openWorktreePanel("project", worktreePath);

  dismissWorktreeUi(worktreePath);

  expect(useDevTerminalStore.getState().isOpen).toBe(false);
});

it("normalizes Windows/POSIX worktree paths and isolates projects in linkedWorktreeThreadIds", () => {
  const makeRow = (
    id: string,
    projectId: string,
    worktreePath?: string,
    archived = false,
  ): Thread => ({
    id,
    projectId,
    title: id,
    agentKind: "codex",
    config: { model: "default" },
    status: "inactive",
    attention: "none",
    canResumeWithConfig: false,
    archived,
    done: false,
    starred: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...(worktreePath !== undefined ? { worktreePath } : {}),
  });

  const threads = [
    makeRow("win-a", "p-win", "C:\\Repo\\WT\\"),
    makeRow("win-b", "p-win", "c:/repo/wt", true),
    makeRow("other-project", "p-other", "C:\\Repo\\WT", true),
    makeRow("posix-a", "p-posix", "/repo/WT/"),
    makeRow("posix-lower", "p-posix", "/repo/wt", true),
  ];

  expect(linkedWorktreeThreadIds(threads, "p-win", "C:\\repo\\wt", ["seed"], true)).toEqual([
    "seed",
    "win-a",
    "win-b",
  ]);
  expect(linkedWorktreeThreadIds(threads, "p-posix", "/repo/WT", [], false)).toEqual(["posix-a"]);
  expect(linkedWorktreeThreadIds(threads, "p-win", "", ["seed"], true)).toEqual(["seed"]);
});

it("falls back to onThreadsChanged when the project is missing or snapshotted threads went stale", () => {
  const onThreadsChanged = vi.fn<() => void>();
  deleteWorktreeGroup("missing-project", "/repo/wt", ["t1"], {
    onThreadsChanged: onThreadsChanged,
  });
  expect(onThreadsChanged).toHaveBeenCalledTimes(1);

  const project = {
    ...useAppStore.getState().addProject({ kind: "posix", path: "/repo" }),
    remoteServerId: "host",
    remoteId: "host-project",
  };
  useAppStore.setState({ projects: [project], threads: [] });

  onThreadsChanged.mockClear();
  deleteWorktreeGroup(project.id, "/repo/wt", ["stale-thread"], {
    onThreadsChanged: onThreadsChanged,
  });
  expect(onThreadsChanged).toHaveBeenCalledTimes(1);
  expect(toastDanger).not.toHaveBeenCalled();

  deleteWorktreeGroup(project.id, "/repo/wt", ["stale-thread"]);
  expect(toastDanger).toHaveBeenCalledWith(
    "The threads linked to this worktree changed. Refresh and try again.",
  );
});

it("removes a detached worktree without touching the branch its thread remembers", async () => {
  const { project, thread } = pairedWorktree();
  const path = thread.worktreePath!;
  useAppStore.setState({ threads: [{ ...thread, worktreeBranch: "feature" }] });
  bridge.gitDeleteBranch.mockClear();
  useGitStore
    .getState()
    .setWorktrees(project.id, [{ path, branch: "", commit: "abc", isMain: false }]);

  expect(await performWorktreeRemoval(project, path, "feature")).toBe(true);
  expect(bridge.gitRemoveWorktree.mock.calls[0]?.[0]).not.toHaveProperty("expectedBranch");
  expect(bridge.gitDeleteBranch).not.toHaveBeenCalled();
});
