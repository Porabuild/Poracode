import { cloneElement } from "react";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ProjectLocation,
  ProjectRepositories,
  Thread,
  WorktreeRepository,
} from "@/shared/contracts";
import { RemoteClientError } from "@/shared/remote/clientErrors";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import {
  testRepositories,
  testRepository,
  testStatus,
  workspaceProject,
} from "@/renderer/testUtils/repositories";

const TREE = "/work/.trees/fix-login";
const bridge = vi.hoisted(() => ({
  platform: "darwin",
  listProjectRepositories: vi.fn<() => Promise<unknown>>(),
  listWorktreeRepositories: vi.fn<() => Promise<unknown>>(),
  addWorktreeRepositories: vi.fn<(payload: unknown) => Promise<unknown>>(),
  inspectWorktreeRemoval: vi.fn<() => Promise<unknown>>(),
  getGitStatus: vi.fn<(payload: { projectLocation: ProjectLocation }) => Promise<unknown>>(),
  gitListBranches: vi.fn<() => Promise<unknown>>(),
  onSupervisorEvent: () => () => undefined,
}));
vi.mock("@/renderer/bridge", () => ({
  readBridge: () => bridge,
  isRemoteSession: () => false,
  isMac: () => true,
  isWindows: () => false,
}));

const managed = vi.hoisted(() => ({ emit: undefined as ((type: string) => void) | undefined }));
vi.mock(import("@/renderer/hostTransport/loopbackHttpWsTransport"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    subscribeManagedLoopbackMembershipEvents: ((listener: (type: string) => void) => {
      managed.emit = listener;
      return () => {
        managed.emit = undefined;
      };
    }) as typeof actual.subscribeManagedLoopbackMembershipEvents,
  };
});

import { publishPairedProjectsChanged } from "@/renderer/state/projectRepositories/projectsChanged";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { useWorktreeDeleteStore } from "@/renderer/state/worktreeDeleteStore";
import { WorktreeDeleteDialogs } from "@/renderer/views/MainView/parts/WorktreeDeleteDialogs";
import { ThreadRuntimeRequestPanel } from "@/renderer/components/thread/ThreadRuntimeRequestPanel/ThreadRuntimeRequestPanel";
import { useAppStore } from "@/renderer/state/appStore";
import { useGitStore } from "@/renderer/state/gitStore";
import {
  __resetProjectRepositoriesForTest,
  loadProjectRepositories,
} from "@/renderer/state/projectRepositories/projectRepositoriesStore";
import { __resetRepositoryBranchesForTest } from "@/renderer/state/projectRepositories/repositoryBranches";
import {
  closeMoveThreadDialog,
  useMoveThreadDialogStore,
} from "@/renderer/state/projectRepositories/moveThreadDialogStore";
import { __resetRepositorySelectionForTest } from "@/renderer/state/projectRepositories/repositorySelectionStore";
import { __resetWorktreeRepositoriesForTest } from "@/renderer/state/projectRepositories/worktreeRepositoriesStore";
import { FlatListProjectTag } from "@/renderer/views/MainView/parts/Sidebar/parts/FlatListProjectTag";
import { DraftRepositoryControl } from "./DraftRepositoryControl";
import { MoveThreadDialog } from "./MoveThreadDialog";
import { RemoveWorktreeDialog } from "./RemoveWorktreeDialog";
import { RepositorySummaryProvider, useRepositorySummary } from "./RepositorySummary";
import { useDraftRepositories } from "./useDraftRepositories";
import { WorktreeRepositoryControl } from "./WorktreeRepositoryControl";

function checkout(name: string): WorktreeRepository {
  return {
    repositoryId: name,
    name,
    location: { kind: "posix", path: `${TREE}/${name}` },
    branch: "fix-login",
    state: "ready",
  } as WorktreeRepository;
}

function Draft(props: { mode?: "branch" | "worktree"; isOpen?: boolean }) {
  const mode = props.mode ?? "worktree";
  const repositories = useDraftRepositories(workspaceProject, {
    enabled: true,
    mode,
    bringChanges: false,
  });
  return (
    <>
      <DraftRepositoryControl
        repositories={repositories}
        mode={mode}
        isOpen={props.isOpen ?? true}
        onOpenChange={() => undefined}
      />
      <output>{repositories.isBlocked ? "blocked" : "ready"}</output>
    </>
  );
}

async function show(data: ProjectRepositories) {
  bridge.listProjectRepositories.mockResolvedValue(data);
  await loadProjectRepositories(workspaceProject.id);
}

const several = () =>
  testRepositories("folder", [
    testRepository("api"),
    testRepository("web-app"),
    testRepository("docs", { state: "missing" }),
  ]);

beforeEach(() => {
  vi.clearAllMocks();
  __resetProjectRepositoriesForTest();
  __resetRepositoryBranchesForTest();
  __resetRepositorySelectionForTest();
  __resetWorktreeRepositoriesForTest();
  bridge.gitListBranches.mockResolvedValue({
    current: "main",
    branches: [{ name: "main", isRemote: false }],
  });
  bridge.getGitStatus.mockImplementation(async ({ projectLocation }) => {
    const path = projectLocation.kind === "wsl" ? "" : projectLocation.path;
    return testStatus(path.endsWith("/api") ? ["a.ts", "b.ts"] : ["c.ts"], {
      branch: path.startsWith(TREE) ? "fix-login" : "main",
    });
  });
  useAppStore.setState({ projects: [workspaceProject], threads: [] });
  useGitStore.setState({ statuses: {}, branches: {} });
});
afterEach(cleanup);

describe("the control of a new thread", () => {
  it("names the repositories and their branch, and takes a folder that is gone out", async () => {
    await show(several());
    render(<Draft />);
    await screen.findByText("api, web-app from main");
    expect(screen.getByRole<HTMLInputElement>("checkbox", { name: "docs" }).disabled).toBe(true);
    expect(screen.getByText("Folder not found")).toBeTruthy();
    expect(screen.getByRole("status", { hidden: true }).textContent).toBe("ready");
    fireEvent.click(screen.getByRole("checkbox", { name: "api" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "web-app" }));
    await screen.findByText("Choose repositories");
    expect(screen.getByRole("status", { hidden: true }).textContent).toBe("blocked");
  });

  it("blocks a missing base branch and says so on its row", async () => {
    await show(
      testRepositories("folder", [
        testRepository("api"),
        testRepository("web-app", { baseBranch: "develop" }),
      ]),
    );
    render(<Draft />);
    await screen.findByText("develop not found");
    expect(screen.getByText("web-app needs a branch")).toBeTruthy();
    expect(screen.getByRole("status", { hidden: true }).textContent).toBe("blocked");
  });

  it("does not take a failed read for a missing choice, and reads again", async () => {
    bridge.gitListBranches.mockRejectedValue(new Error("connection lost"));
    await show(several());
    const view = render(<Draft isOpen={false} />);
    expect(await screen.findByText("api, web-app: couldn't read the branches")).toBeTruthy();
    expect(screen.queryByText(/needs a branch/)).toBeNull();
    expect(screen.getByRole("status", { hidden: true }).textContent).toBe("ready");

    // Opening the control reads again.
    bridge.gitListBranches.mockClear();
    view.rerender(<Draft />);
    await waitFor(() => expect(bridge.gitListBranches).toHaveBeenCalledTimes(2));
    view.rerender(<Draft isOpen={false} />);

    // So does the connection when it returns.
    bridge.gitListBranches.mockResolvedValue({
      current: "main",
      branches: [{ name: "main", isRemote: false }],
    });
    await act(async () => managed.emit?.("resync-required"));
    expect(await screen.findByText("api, web-app from main")).toBeTruthy();
  });

  it("shows only branches in Branch mode", async () => {
    await show(several());
    render(<Draft mode="branch" />);
    await screen.findByRole("textbox", { name: "Search repos" });
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByRole("button", { name: "Use one branch" })).toBeNull();
  });

  const peers = () =>
    testRepositories("superproject", [
      testRepository(""),
      testRepository("api", { source: "added" }),
    ]);
  const box = (name: string) => screen.getByRole<HTMLInputElement>("checkbox", { name });

  it("lists the project's own repository first and keeps it ticked", async () => {
    await show(peers());
    render(<Draft />);
    await screen.findByText("acme-workspace, api from main");
    expect(screen.getAllByRole("checkbox")[0]).toBe(box("acme-workspace"));
    expect(box("acme-workspace")).toMatchObject({ checked: true, disabled: true });
    expect(screen.getByRole("button", { name: "Branch of acme-workspace: main" })).toBeTruthy();
    const search = screen.getByRole("textbox", { name: "Search repos" });
    fireEvent.change(search, { target: { value: "acme" } });
    fireEvent.keyDown(search, { key: "Enter" });
    fireEvent.change(search, { target: { value: "" } });
    expect(box("acme-workspace").checked).toBe(true);
    fireEvent.click(box("api"));
    await screen.findByText("acme-workspace from main");
    expect(screen.getByRole("status", { hidden: true }).textContent).toBe("ready");
  });

  it("starts on the project's own repository when nothing found in it is ticked", async () => {
    await show(testRepositories("superproject", [testRepository(""), testRepository("api")]));
    render(<Draft />);
    await screen.findByText("api from main");
    expect(screen.queryByRole("checkbox", { name: "acme-workspace" })).toBeNull();
    fireEvent.click(box("api"));
    await screen.findByText("acme-workspace from main");
    expect(screen.getByRole("status", { hidden: true }).textContent).toBe("ready");
  });

  it.each([
    [["main", "topic", "(detached)"], "2 repos on 2 branches"],
    [["main", "main", "(detached)"], "2 repos on main"],
    [["main", "(detached)", "(detached)"], "1 repo on main"],
    [["main", "main", "main"], "main"],
  ])("counts only repositories on a branch: %s", async (branches, text) => {
    const names = ["api", "web-app", "docs"];
    const at = (path: string) => branches[names.findIndex((name) => path.endsWith(`/${name}`))];
    bridge.getGitStatus.mockImplementation(async ({ projectLocation }) =>
      testStatus([], {
        branch: (projectLocation.kind === "wsl" ? undefined : at(projectLocation.path)) ?? "main",
      }),
    );
    await show(
      testRepositories(
        "folder",
        names.map((name) => testRepository(name, { currentBranch: undefined } as never)),
      ),
    );
    render(<Draft mode="branch" />);
    expect(
      await screen.findByRole("button", { name: `Repositories: ${text}`, hidden: true }),
    ).toBeTruthy();
  });

  it("works from the keyboard and returns to the row it came from", async () => {
    await show(several());
    render(<Draft />);
    const search = await screen.findByRole("textbox", { name: "Search repos" });
    fireEvent.change(search, { target: { value: "web" } });
    fireEvent.keyDown(search, { key: "Enter" });
    await screen.findByText("api from main");
    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(document.activeElement).toBe(screen.getByRole("checkbox", { name: "web-app" }));
    fireEvent.click(screen.getByRole("button", { name: "Branch of web-app: main" }));
    const branches = await screen.findByRole("combobox", { name: "Search branches" });
    fireEvent.keyDown(branches, { key: "Escape" });
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: "Branch of web-app: main" }),
      ),
    );
  });

  it("shows a repository that was downloaded since the list was read", async () => {
    const at = (state: "ready" | "not_downloaded") =>
      testRepositories("folder", [testRepository("api"), testRepository("web-app", { state })]);
    await show(at("not_downloaded"));
    const view = render(<Draft isOpen={false} />);
    await screen.findByText("api from main");
    await act(async () => {});
    bridge.listProjectRepositories.mockResolvedValue(at("ready"));
    view.rerender(<Draft />);
    const row = () => screen.getByRole<HTMLInputElement>("checkbox", { name: "web-app" });
    await waitFor(() => expect(row().disabled).toBe(false));
  });

  it("moves with the arrow keys from a checkbox", async () => {
    await show(several());
    render(<Draft />);
    const api = await screen.findByRole("checkbox", { name: "api" });
    act(() => api.focus());
    fireEvent.keyDown(api, { key: "ArrowDown" });
    const next = document.activeElement as HTMLElement;
    expect(next).not.toBe(api);
    expect(next.getAttribute("type")).toBe("checkbox");
  });
});

describe("a running thread", () => {
  it("locks what is in use and adds only on the button", async () => {
    await show(several());
    bridge.listWorktreeRepositories.mockResolvedValue([checkout("api")]);
    bridge.addWorktreeRepositories.mockResolvedValue([checkout("api"), checkout("web-app")]);
    render(
      <WorktreeRepositoryControl
        project={workspaceProject}
        worktreePath={TREE}
        branch="fix-login"
      />,
    );
    const open = async () =>
      fireEvent.click(
        (await screen.findAllByRole("button", { name: /on fix-login/, hidden: true })).at(-1)!,
      );
    await open();
    expect((await screen.findByRole<HTMLInputElement>("checkbox", { name: "api" })).disabled).toBe(
      true,
    );
    fireEvent.click(screen.getByRole("checkbox", { name: "web-app" }));
    await screen.findByRole("button", { name: "Add web-app" });
    fireEvent.keyDown(screen.getByRole("checkbox", { name: "web-app" }), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("checkbox")).toBeNull());
    expect(bridge.addWorktreeRepositories).not.toHaveBeenCalled();
    await open();
    fireEvent.click(await screen.findByRole("checkbox", { name: "web-app" }));
    fireEvent.click(await screen.findByRole("button", { name: "Add web-app" }));
    await waitFor(() => expect(bridge.addWorktreeRepositories).toHaveBeenCalledTimes(1));
    expect(bridge.addWorktreeRepositories.mock.calls[0]?.[0]).toMatchObject({
      worktreePath: TREE,
      selections: [{ repositoryId: "web-app", baseBranch: "main" }],
    });
    await screen.findByText("api, web-app on fix-login");
  });

  it("can add to a worktree of only the project's own repository", async () => {
    await show(
      testRepositories("superproject", [
        testRepository(""),
        testRepository("api", { source: "added" }),
      ]),
    );
    bridge.listWorktreeRepositories.mockResolvedValue([
      { ...checkout("acme-workspace"), repositoryId: "" },
    ]);
    render(
      <WorktreeRepositoryControl
        project={workspaceProject}
        worktreePath={TREE}
        branch="fix-login"
      />,
    );
    fireEvent.click(
      (await screen.findAllByRole("button", { name: /acme-workspace on fix-login/ })).at(-1)!,
    );
    const own = await screen.findByRole<HTMLInputElement>("checkbox", { name: "acme-workspace" });
    expect(own).toMatchObject({ checked: true, disabled: true });
    fireEvent.click(screen.getByRole("checkbox", { name: "api" }));
    expect(await screen.findByRole("button", { name: "Add api" })).toBeTruthy();
  });

  it("offers nothing for a worktree of an ordinary project", async () => {
    await show(testRepositories("single", [testRepository("")]));
    const view = render(
      <WorktreeRepositoryControl
        project={workspaceProject}
        worktreePath={TREE}
        branch="fix-login"
      />,
    );
    await act(async () => undefined);
    expect(view.container.querySelector("button")).toBeNull();
    expect(bridge.listWorktreeRepositories).not.toHaveBeenCalled();
  });

  it.each([
    ["Add web-app", "allow"],
    ["Not now", "deny"],
  ])("answers the agent's request with %s", async (label, optionId) => {
    const onResolve = vi.fn<(input: unknown) => Promise<void>>(async () => undefined);
    render(
      <ThreadRuntimeRequestPanel
        threadId="thread-1"
        request={{
          requestId: "r1",
          threadId: "thread-1",
          requestType: "tool_call_approval",
          payload: {
            summary: "Add web-app",
            details: {
              kind: "add_repository",
              repositoryId: "web-app",
              name: "web-app",
              reason: "The login form reads the old error code.",
            },
          },
          receivedAt: "2026-12-01T00:00:00.000Z",
        }}
        onResolve={onResolve}
      />,
    );
    expect(screen.getByText("The login form reads the old error code.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: label }));
    await waitFor(() => expect(onResolve).toHaveBeenCalledTimes(1));
    expect(onResolve.mock.calls[0]?.[0]).toMatchObject({ response: { optionId } });
  });
});

describe("moving a thread with its changes", () => {
  const move = async () => {
    useAppStore.setState({
      threads: [{ id: "thread-1", projectId: workspaceProject.id, title: "Fix" } as Thread],
    });
    useMoveThreadDialogStore.setState({ request: { threadId: "thread-1", withChanges: true } });
    render(<MoveThreadDialog />);
    return screen.findByRole<HTMLButtonElement>("button", { name: "Move thread" });
  };
  afterEach(() => closeMoveThreadDialog());

  it("names the repository without a branch that stops it", async () => {
    bridge.getGitStatus.mockImplementation(async ({ projectLocation }) =>
      projectLocation.kind !== "wsl" && projectLocation.path.endsWith("/api")
        ? testStatus(["a.ts"], { branch: "(detached)" })
        : testStatus(["b.ts"]),
    );
    await show(several());
    const button = await move();
    expect(await screen.findByText("api needs a branch")).toBeTruthy();
    expect(button.disabled).toBe(true);
    expect(bridge.gitListBranches).not.toHaveBeenCalled();
  });

  it("offers no base branch, which would be ignored", async () => {
    bridge.getGitStatus.mockResolvedValue(testStatus());
    await show(several());
    await move();
    expect(await screen.findByRole("checkbox", { name: "api" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Branch of/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Use one branch" })).toBeNull();
    expect(bridge.gitListBranches).not.toHaveBeenCalled();
  });
});

describe("a sidebar row", () => {
  function Total() {
    return <output>{useRepositorySummary()?.insertions ?? "one repository"}</output>;
  }
  function Row(props: { worktreePath?: string }) {
    return (
      <RepositorySummaryProvider projectId={workspaceProject.id} worktreePath={props.worktreePath}>
        <FlatListProjectTag
          project={workspaceProject}
          remote={{ isRemote: false } as never}
          stacked
        />
        <Total />
      </RepositorySummaryProvider>
    );
  }

  it("shows the repositories and one total for a worktree thread", async () => {
    bridge.listProjectRepositories.mockResolvedValue(several());
    bridge.listWorktreeRepositories.mockResolvedValue([checkout("api"), checkout("web-app")]);
    render(<Row worktreePath={TREE} />);
    await screen.findByText("api, web-app");
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("3"));
  });

  it.each([
    ["added", "acme-workspace, api"],
    ["found", "api"],
  ] as const)("names the project's own repository next to %s ones: %s", async (source, names) => {
    bridge.listProjectRepositories.mockResolvedValue(
      testRepositories("superproject", [testRepository(""), testRepository("api", { source })]),
    );
    bridge.listWorktreeRepositories.mockResolvedValue([
      checkout("api"),
      { ...checkout("acme-workspace"), repositoryId: "" },
    ]);
    render(
      <>
        <Row worktreePath={TREE} />
        <WorktreeRepositoryControl
          project={workspaceProject}
          worktreePath={TREE}
          branch="fix-login"
        />
      </>,
    );
    expect(await screen.findByText(names)).toBeTruthy();
    expect(screen.getByText(`${names} on fix-login`)).toBeTruthy();
  });

  it.each(["own", "paired"] as const)(
    "shows a repository that the agent added, on the %s host",
    async (host) => {
      if (host === "paired") {
        useAppStore.setState({ projects: [{ ...workspaceProject, remoteServerId: "host-1" }] });
        useRemoteServersStore.setState({ runtime: { "host-1": { status: "online" } } as never });
      }
      bridge.listProjectRepositories.mockImplementation(async () => several());
      bridge.listWorktreeRepositories.mockResolvedValue([checkout("api")]);
      render(<Row worktreePath={TREE} />);
      await screen.findByText("api");
      // The host adds it after an approval, or at once with full access. Both
      // reach the client only as this event.
      bridge.listWorktreeRepositories.mockResolvedValue([checkout("api"), checkout("web-app")]);
      act(() => {
        if (host === "paired") publishPairedProjectsChanged("host-1");
        else managed.emit?.("remote-projects-changed");
      });
      expect(await screen.findByText("api, web-app")).toBeTruthy();
    },
  );

  it("names nothing for a thread of the project's own repository alone", async () => {
    bridge.listProjectRepositories.mockResolvedValue(
      testRepositories("superproject", [
        testRepository(""),
        testRepository("api", { source: "added" }),
      ]),
    );
    bridge.listWorktreeRepositories.mockResolvedValue([
      { ...checkout("acme-workspace"), repositoryId: "" },
    ]);
    render(<Row worktreePath={TREE} />);
    await waitFor(() => expect(bridge.listWorktreeRepositories).toHaveBeenCalled());
    await act(async () => undefined);
    expect(screen.getAllByText("acme-workspace")).toHaveLength(1);
    expect(screen.getByRole("status").textContent).toBe("one repository");
  });

  it("asks nothing for an ordinary thread and keeps the project name", async () => {
    render(<Row />);
    expect(screen.getByText("acme-workspace")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe("one repository");
    expect(bridge.listProjectRepositories).not.toHaveBeenCalled();
    expect(bridge.getGitStatus).not.toHaveBeenCalled();
  });
});

describe("removing a worktree", () => {
  const onConfirm = vi.fn<(consent: unknown) => void>();
  const confirm = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
  beforeEach(() => onConfirm.mockReset());
  const dialog = (
    <RemoveWorktreeDialog
      isOpen
      projectId={workspaceProject.id}
      worktreePath={TREE}
      branch="fix-login"
      threadCount={1}
      onClose={() => undefined}
      onConfirm={onConfirm}
    />
  );

  it("lists only repositories with work that would be lost", async () => {
    await show(several());
    bridge.inspectWorktreeRemoval.mockResolvedValue([
      { repositoryId: "api", name: "api", uncommitted: 0, unpushed: 0 },
      { repositoryId: "web-app", name: "web-app", uncommitted: 1, unpushed: 2 },
    ]);
    render(dialog);
    const rows = await screen.findAllByRole("listitem");
    expect(rows.map((row) => row.textContent)).toEqual(["web-app2 commits, 1 changed file"]);
    confirm("Delete worktree");
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith({
      confirmedRepositoryWork: [{ repositoryId: "web-app", uncommitted: 1, unpushed: 2 }],
    });
  });

  it("says which folders stay and confirms only the work", async () => {
    await show(several());
    bridge.inspectWorktreeRemoval.mockResolvedValue([
      { repositoryId: "api", name: "api", uncommitted: 0, unpushed: 0, kept: true },
      { repositoryId: "web-app", name: "web-app", uncommitted: 1, unpushed: 0, kept: true },
    ]);
    render(dialog);
    const rows = await screen.findAllByRole("listitem");
    expect(rows.map((row) => row.textContent)).toEqual([
      "web-app1 changed file · Folder stays",
      "apiFolder stays",
    ]);
    confirm("Remove");
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith({
      confirmedRepositoryWork: [{ repositoryId: "web-app", uncommitted: 1, unpushed: 0 }],
    });
  });

  it("promises no removal when every folder stays", async () => {
    await show(several());
    bridge.inspectWorktreeRemoval.mockResolvedValue([
      { repositoryId: "api", name: "api", uncommitted: 0, unpushed: 0, kept: true },
      { repositoryId: "web-app", name: "web-app", uncommitted: 0, unpushed: 0, kept: true },
    ]);
    render(dialog);
    const text = "This closes 1 linked thread. The folders and branches stay.";
    expect(await screen.findByText(text)).toBeTruthy();
    const shown = screen.getByRole("alertdialog").textContent;
    expect(shown).toContain("Remove worktree?");
    expect(shown).not.toMatch(/deletes the branch|Delete/);
    confirm("Remove");
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith({});
  });

  it("asks a second time, with the new counts, when work grew after the list was shown", async () => {
    const project = { ...workspaceProject, remoteServerId: "host-1", remoteId: "host-project" };
    const thread = {
      id: "thread-1",
      remoteServerId: "host-1",
      remoteId: "host-thread",
      projectId: project.id,
      status: "idle",
      archived: false,
      worktreePath: TREE,
      worktreeBranch: "fix-login",
    } as Thread;
    useAppStore.setState({ projects: [project], threads: [thread] });
    useRemoteServersStore.setState({ runtime: { "host-1": { status: "online" } } as never });
    await show(several());
    const work = (uncommitted: number) => [
      { repositoryId: "api", name: "api", uncommitted, unpushed: 0 },
    ];
    const refusal = new RemoteClientError("Unsaved work", 409, "repository_work_at_risk");
    const send = vi
      .spyOn(useRemoteServersStore.getState(), "sendThreadCommand")
      .mockRejectedValueOnce(refusal)
      .mockResolvedValue(undefined);
    bridge.inspectWorktreeRemoval.mockResolvedValue(work(1));
    useWorktreeDeleteStore.getState().setDialog({
      kind: "worktree",
      projectId: project.id,
      worktreePath: TREE,
      worktreeBranch: "fix-login",
      threadIds: [thread.id],
    });
    render(<WorktreeDeleteDialogs />);
    expect((await screen.findByRole("listitem")).textContent).toBe("api1 changed file");

    bridge.inspectWorktreeRemoval.mockResolvedValue(work(4));
    confirm("Delete worktree");
    await waitFor(() =>
      expect(screen.getByRole("listitem").textContent).toBe("api4 changed files"),
    );
    expect(useAppStore.getState().threads[0]?.archived).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);

    confirm("Delete worktree");
    await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(send.mock.calls.map(([, command]) => command)).toMatchObject(
      [1, 4].map((uncommitted) => ({
        kind: "delete-worktree-group",
        confirmedRepositoryWork: [{ repositoryId: "api", uncommitted, unpushed: 0 }],
      })),
    );
    send.mockRestore();
  });

  it("agrees to nothing when no work was listed", async () => {
    await show(several());
    bridge.inspectWorktreeRemoval.mockResolvedValue([
      { repositoryId: "api", name: "api", uncommitted: 0, unpushed: 0 },
    ]);
    render(dialog);
    await waitFor(() => {
      confirm("Delete worktree");
      expect(onConfirm).toHaveBeenCalled();
    });
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith({});
  });

  it("lists the work after a refusal, even for a project known as one repository", async () => {
    await show(testRepositories("single", [testRepository("")]));
    bridge.inspectWorktreeRemoval.mockResolvedValue([
      { repositoryId: "api", name: "api", uncommitted: 3, unpushed: 0 },
    ]);
    render(cloneElement(dialog, { hasWorkAtRisk: true }));
    expect((await screen.findByRole("listitem")).textContent).toBe("api3 changed files");
  });

  it("says when the check failed instead of showing nothing", async () => {
    await show(several());
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    bridge.inspectWorktreeRemoval.mockRejectedValue(new Error("offline"));
    render(dialog);
    expect(
      await screen.findByText("Couldn't check for work that has not been pushed."),
    ).toBeTruthy();
    confirm("Delete worktree");
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith({});
  });

  it("names the repository that could not be checked", async () => {
    await show(several());
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    bridge.inspectWorktreeRemoval.mockRejectedValue(
      new Error("web-app could not be checked for unsaved work: index.lock"),
    );
    render(dialog);
    expect(
      await screen.findByText("Couldn't check web-app for work that has not been pushed."),
    ).toBeTruthy();
  });

  it("stays as it was for a single repository", async () => {
    await show(testRepositories("single", [testRepository("")]));
    render(dialog);
    expect(screen.getByText("Remove worktree?")).toBeTruthy();
    confirm("Remove");
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith({});
    expect(bridge.inspectWorktreeRemoval).not.toHaveBeenCalled();
  });
});
