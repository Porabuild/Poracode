import { act, fireEvent, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import type { GitStatusResult, Project, Thread } from "@/shared/contracts";
import { HOME_PROJECT_ID } from "@/shared/homeScope";
import { groupExperiment } from "@/shared/test/threadGroups";
import { useExperimentStore } from "@/renderer/state/experimentStore";
import { useAppStore } from "@/renderer/state/appStore";
import {
  __resetProjectRepositoriesForTest,
  useProjectRepositoriesStore,
} from "@/renderer/state/projectRepositories/projectRepositoriesStore";
import { testRepositories, testRepository } from "@/renderer/testUtils/repositories";
import { useGitStore } from "@/renderer/state/gitStore";
import { resetDevTerminalStore, useDevTerminalStore } from "@/renderer/state/devTerminalStore";
import { usePanelStore } from "@/renderer/state/panelStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { ThreadContextMenu } from "./ThreadContextMenu";

vi.mock("@/renderer/bridge", () => ({
  readBridge: () => ({}),
}));

const windowActions = vi.hoisted(() => ({
  available: false,
  open: vi.fn<(thread: Thread) => void>(),
}));
vi.mock("@/renderer/actions/threadWindowActions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/actions/threadWindowActions")>()),
  canOpenThreadWindow: () => windowActions.available,
  openThreadWindow: windowActions.open,
}));

const groupIntentsMock = vi.hoisted(() => vi.fn<(assignments: unknown) => void>());
vi.mock("@/renderer/state/managedRootCatalog/rootCatalogIntents", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/renderer/state/managedRootCatalog/rootCatalogIntents")
  >()),
  dispatchThreadGroupIntents: groupIntentsMock,
}));

const transferCandidatesMock = vi.hoisted(() =>
  vi.fn<(thread: Thread, members: readonly Project[]) => Project[]>(),
);
vi.mock("@/renderer/actions/threadTransferActions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/actions/threadTransferActions")>()),
  transferCandidateMembers: transferCandidatesMock,
}));

const project: Project = {
  id: "p1",
  name: "Poracode",
  location: { kind: "windows", path: "C:\\repo" },
  createdAt: "2026-07-01T00:00:00.000Z",
  scripts: { actions: [{ id: "build", name: "Build" }] },
} as Project;

const homeProject: Project = {
  id: HOME_PROJECT_ID,
  name: "Home",
  location: { kind: "windows", path: "C:\\Users\\me" },
  createdAt: "2026-07-01T00:00:00.000Z",
} as Project;

function thread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "t1",
    projectId: project.id,
    title: "Thread",
    status: "inactive",
    done: false,
    starred: false,
    archived: false,
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
    agentKind: "claude",
    ...overrides,
  } as unknown as Thread;
}

function renderMenu(
  target: Thread,
  owner: Project = project,
  options: { showProjectActions?: boolean; onRename?: () => void } = {},
) {
  render(
    <ThreadContextMenu thread={target} project={owner} {...options}>
      <button type="button">row</button>
    </ThreadContextMenu>,
  );
  fireEvent.contextMenu(screen.getByRole("button", { name: "row" }));
  return screen.findByRole("menu");
}

function status(overrides: Partial<GitStatusResult> = {}): GitStatusResult {
  return {
    isRepo: true,
    branch: "main",
    tracking: "",
    hasRemote: false,
    remoteInfo: null,
    ahead: 0,
    behind: 0,
    staged: [],
    unstaged: [],
    totalInsertions: 0,
    totalDeletions: 0,
    ...overrides,
  };
}

describe("ThreadContextMenu project actions", () => {
  beforeEach(() => {
    windowActions.available = false;
    resetDevTerminalStore();
    useExperimentStore.setState({ experiments: {} });
    useAppStore.setState({ threads: [], view: { kind: "home" } });
    usePanelStore.setState({ githubActionsContext: null });
    useSharedSettings.setState({ workspaces: [] } as never);
    useGitStore.setState({ statuses: {}, worktreeStatuses: {} });
    transferCandidatesMock.mockReturnValue([]);
  });

  it("opens the desktop thread window from the item between Rename and Unload", async () => {
    windowActions.available = true;
    const target = thread();
    await renderMenu(target, project, { onRename: () => {} });
    const labels = screen.getAllByRole("menuitem").map((item) => item.textContent);
    const renameIndex = labels.indexOf("Rename");
    expect(labels.slice(renameIndex, renameIndex + 3)).toEqual([
      "Rename",
      "Open in New Window",
      "Unload Thread",
    ]);
    fireEvent.click(screen.getByRole("menuitem", { name: "Open in New Window" }));
    expect(windowActions.open).toHaveBeenCalledExactlyOnceWith(target);
  });

  it.each([undefined, status()])(
    "hides the transfer choice when status is clean or unavailable (%j)",
    async (projectStatus) => {
      if (projectStatus) useGitStore.getState().setStatus(project.id, projectStatus);
      await renderMenu(thread());
      fireEvent.pointerEnter(screen.getByRole("menuitem", { name: "Move to Worktree" }));
      expect(await screen.findByRole("menuitem", { name: "Clean Worktree" })).toBeInTheDocument();
      expect(
        screen.queryByRole("menuitem", { name: "Bring Uncommitted Changes" }),
      ).not.toBeInTheDocument();
    },
  );

  it.each(["staged", "unstaged"] as const)(
    "offers transfer when the source has %s files",
    async (field) => {
      useGitStore.getState().setStatus(
        project.id,
        status({
          [field]: [
            {
              path: "file.txt",
              status: field === "staged" ? "M" : "?",
              staged: field === "staged",
              insertions: 1,
              deletions: 0,
            },
          ],
        }),
      );
      await renderMenu(thread());
      fireEvent.pointerEnter(screen.getByRole("menuitem", { name: "Move to Worktree" }));
      expect(
        await screen.findByRole("menuitem", { name: "Bring Uncommitted Changes" }),
      ).toBeInTheDocument();
    },
  );

  it("updates an open menu when the source becomes clean and ignores other worktrees", async () => {
    useGitStore.getState().setStatus(
      project.id,
      status({
        unstaged: [{ path: "file.txt", status: "?", staged: false, insertions: 0, deletions: 0 }],
      }),
    );
    useGitStore.getState().setWorktreeStatus(
      "C:\\repo\\other-worktree",
      status({
        unstaged: [{ path: "other.txt", status: "M", staged: false, insertions: 1, deletions: 0 }],
      }),
    );
    await renderMenu(thread());
    fireEvent.pointerEnter(screen.getByRole("menuitem", { name: "Move to Worktree" }));
    expect(
      await screen.findByRole("menuitem", { name: "Bring Uncommitted Changes" }),
    ).toBeInTheDocument();

    act(() => useGitStore.getState().setStatus(project.id, status()));
    expect(
      screen.queryByRole("menuitem", { name: "Bring Uncommitted Changes" }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Clean Worktree" })).toBeInTheDocument();
  });

  it("offers project Git and Run submenus on flat main-branch rows", async () => {
    await renderMenu(thread(), project, { showProjectActions: true });

    expect(screen.getByRole("menuitem", { name: "Move to Worktree" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Git" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Run" })).toBeInTheDocument();
  });

  it("offers no unnamed Sync in a project with several repositories", async () => {
    useProjectRepositoriesStore.setState({
      entries: {
        [project.id]: {
          loading: false,
          data: testRepositories("superproject", [testRepository(""), testRepository("api")]),
        },
      },
    });
    await renderMenu(thread(), project, { showProjectActions: true });
    fireEvent.pointerEnter(screen.getByRole("menuitem", { name: "Git" }));
    expect(await screen.findByRole("menuitem", { name: "Review Changes" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Sync" })).not.toBeInTheDocument();
    __resetProjectRepositoriesForTest();
  });

  it("omits project actions without the flat-row flag (grouped layout)", async () => {
    await renderMenu(thread(), project);

    expect(screen.getByRole("menuitem", { name: "Move to Worktree" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Git" })).not.toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Run" })).not.toBeInTheDocument();
  });

  it("omits project actions for the Home project", async () => {
    await renderMenu(thread({ projectId: HOME_PROJECT_ID }), homeProject, {
      showProjectActions: true,
    });

    expect(screen.queryByRole("menuitem", { name: "Git" })).not.toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Run" })).not.toBeInTheDocument();
  });

  it("keeps a single Git submenu for worktree threads", async () => {
    await renderMenu(thread({ worktreePath: "C:\\repo\\wt" }), project, {
      showProjectActions: true,
    });

    expect(screen.getAllByRole("menuitem", { name: "Git" })).toHaveLength(1);
    expect(screen.getByRole("menuitem", { name: "Run" })).toBeInTheDocument();
  });

  it("opens GitHub Actions from a worktree Git submenu", async () => {
    await renderMenu(thread({ worktreePath: "C:\\repo\\wt" }), project);

    fireEvent.pointerEnter(screen.getByRole("menuitem", { name: "Git" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "GitHub Actions" }));

    expect(usePanelStore.getState().githubActionsContext).toEqual({ projectId: project.id });
  });

  it("omits the Run submenu when the project defines no scripts", async () => {
    const scriptless = { ...project, scripts: undefined } as unknown as Project;
    await renderMenu(thread(), scriptless, { showProjectActions: true });

    expect(screen.getByRole("menuitem", { name: "Git" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Run" })).not.toBeInTheDocument();
  });

  it("routes Group open threads through the managed-root group intents", async () => {
    groupIntentsMock.mockClear();
    const first = thread({ id: "t1", projectId: project.id });
    const second = thread({ id: "t2", projectId: project.id });
    useAppStore.setState({
      threads: [first, second],
      view: { kind: "thread", panes: ["t1", "t2"] },
    });

    await renderMenu(first, project);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Group open threads" }));

    expect(groupIntentsMock).toHaveBeenCalledTimes(1);
    const assignments = groupIntentsMock.mock.calls[0]![0] as Array<{
      threadId: string;
      groupId?: string;
      groupName?: string;
    }>;
    expect(assignments.map((assignment) => assignment.threadId).sort()).toEqual(["t1", "t2"]);
    expect(new Set(assignments.map((assignment) => assignment.groupId)).size).toBe(1);
    expect(assignments.every((assignment) => assignment.groupName === first.title)).toBe(true);
  });

  it("routes Remove from group through the managed-root clear-group intents", async () => {
    groupIntentsMock.mockClear();
    const first = thread({ id: "t1", projectId: project.id, groupId: "g-1", groupName: "G" });
    const second = thread({ id: "t2", projectId: project.id, groupId: "g-1", groupName: "G" });
    useAppStore.setState({
      threads: [first, second],
      view: { kind: "thread", panes: ["t1", "t2"] },
    });

    await renderMenu(first, project);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Remove from group" }));

    expect(groupIntentsMock).toHaveBeenCalledWith([{ threadId: "t1" }, { threadId: "t2" }]);
  });

  it("files a Home thread under a picked workspace and un-files it again", async () => {
    useSharedSettings.setState({
      workspaces: [
        { id: "w1", name: "Work", createdAt: "2026-01-01T00:00:00.000Z", icon: "briefcase" },
        { id: "w2", name: "Side Hustle", createdAt: "2026-01-01T00:00:00.000Z", icon: "rocket" },
      ],
    } as never);
    const homeThread = thread({ projectId: HOME_PROJECT_ID, workspaceId: "w1" });
    const { workspaceId: _workspaceId, ...originalThread } = homeThread;
    useAppStore.setState({ threads: [homeThread] });

    await renderMenu(homeThread, homeProject);

    fireEvent.pointerEnter(screen.getByRole("menuitem", { name: "Move to Workspace" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Side Hustle" }));
    expect(useAppStore.getState().threads[0]?.workspaceId).toBe("w2");

    fireEvent.contextMenu(screen.getByRole("button", { name: "row" }));
    await screen.findByRole("menu");
    fireEvent.pointerEnter(screen.getByRole("menuitem", { name: "Move to Workspace" }));
    const unfileItem = await screen.findByRole("menuitem", { name: "All workspaces" });
    const unfiledAt = "2026-08-02T00:00:00.000Z";
    vi.useFakeTimers({ now: Date.parse(unfiledAt), toFake: ["Date"] });
    try {
      fireEvent.click(unfileItem);
    } finally {
      vi.useRealTimers();
    }
    const retainedThread = useAppStore
      .getState()
      .threads.find(({ id }) => id === originalThread.id);
    expect(retainedThread).toStrictEqual({ ...originalThread, updatedAt: unfiledAt });
  });

  it("offers Move to Workspace only for Home threads with several workspaces", async () => {
    useSharedSettings.setState({
      workspaces: [
        { id: "w1", name: "Work", createdAt: "2026-01-01T00:00:00.000Z", icon: "briefcase" },
        { id: "w2", name: "Side Hustle", createdAt: "2026-01-01T00:00:00.000Z", icon: "rocket" },
      ],
    } as never);

    await renderMenu(thread(), project);

    expect(screen.queryByRole("menuitem", { name: "Move to Workspace" })).not.toBeInTheDocument();
  });

  it("hides Move to Workspace for a paired host's thread, which has its own workspaces", async () => {
    useSharedSettings.setState({
      workspaces: [
        { id: "w1", name: "Work", createdAt: "2026-01-01T00:00:00.000Z", icon: "briefcase" },
        { id: "w2", name: "Side Hustle", createdAt: "2026-01-01T00:00:00.000Z", icon: "rocket" },
      ],
    } as never);
    const pairedThread = thread({
      id: "remote:d1:thread:h1",
      projectId: HOME_PROJECT_ID,
      remoteServerId: "d1",
      remoteId: "h1",
    });

    await renderMenu(pairedThread, homeProject);

    expect(screen.queryByRole("menuitem", { name: "Move to Workspace" })).not.toBeInTheDocument();
  });

  it("hides Move to Workspace when only one workspace exists", async () => {
    useSharedSettings.setState({
      workspaces: [
        { id: "w1", name: "Work", createdAt: "2026-01-01T00:00:00.000Z", icon: "briefcase" },
      ],
    } as never);

    await renderMenu(thread({ projectId: HOME_PROJECT_ID }), homeProject);

    expect(screen.queryByRole("menuitem", { name: "Move to Workspace" })).not.toBeInTheDocument();
  });

  it("shows a running indicator for the action-owned terminal", async () => {
    const terminal = useDevTerminalStore.getState();
    const tab = terminal.addTab(project.id, "Build", undefined, "build");
    terminal.markShellRunning(tab.id);
    await renderMenu(thread(), project, { showProjectActions: true });

    fireEvent.pointerEnter(screen.getByRole("menuitem", { name: "Run" }));
    const action = await screen.findByRole("menuitem", { name: "Build" });

    expect(action.querySelector(".poracode-pixel-loader")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Stop Build" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Stop Build" })).not.toBeInTheDocument();
  });
  it("removes an ordinary pair through the shared renderer action and collapses its view", async () => {
    const first = thread({ groupId: "g1", groupName: "Research" });
    const second = thread({ id: "t2", groupId: "g1", groupName: "Research" });
    useAppStore.setState({
      threads: [first, second],
      view: { kind: "thread", panes: [first.id, second.id], activeGroupId: "g1" },
    });
    await renderMenu(first);
    fireEvent.click(screen.getByRole("menuitem", { name: "Remove from group" }));
    expect(
      useAppStore
        .getState()
        .threads.every((row) => row.groupId === undefined && row.groupName === undefined),
    ).toBe(true);
    expect(useAppStore.getState().view).toEqual({ kind: "thread", panes: [first.id] });
  });

  it("does not reassign an experiment candidate while grouping other open threads", async () => {
    const experiment = groupExperiment();
    useExperimentStore.setState({ experiments: { [experiment.id]: experiment } });
    const ordinary = thread();
    const candidate = thread({ id: "a", groupId: experiment.id });
    useAppStore.setState({
      threads: [ordinary, candidate],
      view: { kind: "thread", panes: [ordinary.id, candidate.id] },
    });
    const before = useAppStore.getState();
    await renderMenu(ordinary);
    fireEvent.click(screen.getByRole("menuitem", { name: "Group open threads" }));
    expect(useAppStore.getState().threads).toBe(before.threads);
    expect(useAppStore.getState().view).toBe(before.view);
  });

  it("offers Move to another machine once the project reaches another host", async () => {
    const guiThread = thread({ presentationMode: "gui" });
    useAppStore.setState({ projects: [project], threads: [guiThread] });
    await renderMenu(guiThread);
    expect(
      screen.queryByRole("menuitem", { name: "Move to another machine…" }),
    ).not.toBeInTheDocument();

    // A member joining the group re-derives the candidates on the open menu.
    const remoteMember = {
      ...project,
      id: "remote:d1:project:p1",
      remoteServerId: "d1",
      remoteId: "p1",
    } as Project;
    transferCandidatesMock.mockReturnValue([remoteMember]);
    act(() => {
      useAppStore.setState({ projects: [project, remoteMember] });
    });
    expect(
      await screen.findByRole("menuitem", { name: "Move to another machine…" }),
    ).toBeInTheDocument();
  });
});
