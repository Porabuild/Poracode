import { forwardRef, type ReactNode } from "react";
import { act, fireEvent, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import type { Experiment, Project, Thread } from "@/shared/contracts";
import { openFilesPanel } from "@/renderer/actions/panelActions";
import { openTerminal } from "@/renderer/actions/terminalActions";
import { useExperimentStore } from "@/renderer/state/experimentStore";
import { useAppStore } from "@/renderer/state/appStore";
import { SortableThreadItem } from "./SortableThreadItem";

type MockContextMenuItem = {
  id: string;
  isDisabled?: boolean;
  disabledReason?: string;
};

const {
  sortableRefMock,
  sortableHandleRefMock,
  sortableOptionsMock,
  contextMenuItemsMock,
  getStatusToneMock,
  useThreadHasBackgroundActivityMock,
  useThreadHasDraftMock,
  openFilesPanelMock,
  openTerminalMock,
} = vi.hoisted(() => ({
  sortableRefMock: vi.fn<(element: HTMLElement | null) => void>(),
  sortableHandleRefMock: vi.fn<(element: HTMLElement | null) => void>(),
  sortableOptionsMock: vi.fn<(options: unknown) => void>(),
  contextMenuItemsMock: vi.fn<(items: MockContextMenuItem[]) => void>(),
  getStatusToneMock:
    vi.fn<(thread: Thread, opts?: { hasBackgroundActivity?: boolean }) => string>(),
  useThreadHasBackgroundActivityMock: vi.fn<(threadId: string) => boolean>(),
  useThreadHasDraftMock: vi.fn<(threadId: string) => boolean>(),
  openFilesPanelMock: vi.fn<(projectId: string, worktreePath?: string) => void>(),
  openTerminalMock: vi.fn<(projectId: string) => void>(),
}));

vi.mock("@dnd-kit/react", () => ({
  useDraggable: () => undefined,
}));

const layoutMock = vi.hoisted(() => ({ compact: false }));

vi.mock("@/renderer/adaptiveLayout", () => ({
  useCompactLayout: () => layoutMock.compact,
}));

vi.mock("@dnd-kit/react/sortable", () => ({
  useSortable: (options: unknown) => {
    sortableOptionsMock(options);
    return { ref: sortableRefMock, handleRef: sortableHandleRefMock };
  },
}));

vi.mock("@/renderer/dnd", () => ({
  useIsDraggingThread: () => false,
}));

vi.mock("@/renderer/components/common/ContextMenu", () => ({
  dismissOpenContextMenus: vi.fn<() => void>(),
  ContextMenu: (props: { children: ReactNode; items: MockContextMenuItem[] }) => {
    contextMenuItemsMock(props.items);
    return <>{props.children}</>;
  },
  ContextMenuSurface: (props: { items: MockContextMenuItem[] }) => {
    contextMenuItemsMock(props.items);
    return null;
  },
}));

vi.mock("@/renderer/components/common/SidebarButton", () => ({
  SidebarButton: forwardRef<
    HTMLDivElement,
    {
      icon: ReactNode;
      label: ReactNode;
      suffix?: ReactNode;
      onContextMenu?: React.MouseEventHandler<HTMLDivElement>;
    }
  >((props, ref) => (
    <div ref={ref} role="button" tabIndex={0} onContextMenu={props.onContextMenu}>
      {props.icon}
      {props.label}
      {props.suffix}
    </div>
  )),
}));

vi.mock("@/renderer/components/providers/ThreadProviderIcon", () => ({
  ThreadProviderIcon: (props: { className: string; tone: string }) => (
    <span data-testid="provider-icon" data-tone={props.tone} className={props.className} />
  ),
}));

vi.mock("@/renderer/views/MainView/parts/Sidebar/parts/GitBadge", () => ({
  GitBadge: (props: { projectName: string; fallbackToWorktreeIcon?: boolean }) => (
    <button
      type="button"
      aria-label={`Git status for ${props.projectName}`}
      data-worktree-icon={props.fallbackToWorktreeIcon || undefined}
    />
  ),
}));

vi.mock("@/renderer/views/MainView/parts/Sidebar/parts/SyncBadge", () => ({
  SyncBadge: (props: { projectId: string; worktreePath?: string }) => (
    <span data-testid="sync-badge">
      {props.projectId}:{props.worktreePath ?? "project"}
    </span>
  ),
}));

vi.mock("@/renderer/components/providers/statusTone", () => ({
  getStatusTone: getStatusToneMock,
}));

vi.mock("@/renderer/hooks/uiSelectors", () => ({
  useCurrentThreadIdsCount: () => 1,
  useProjectAgentStatuses: () => [],
  useInstalledAgents: () => [],
  useThreadAgentStatuses: () => [],
  useIsCurrentThread: () => false,
  useThreadHasBackgroundActivity: (threadId: string) =>
    useThreadHasBackgroundActivityMock(threadId),
  useThreadHasDraft: (threadId: string) => useThreadHasDraftMock(threadId),
  useIsProjectFilesPanelActive: () => false,
  useIsProjectGitPanelActive: () => false,
  useIsProjectTerminalActive: () => false,
  useIsProjectTerminalBusy: () => false,
  useIsProjectTerminalOpen: () => false,
  useIsWorktreeFilesPanelActive: () => false,
  useIsWorktreeGitPanelActive: () => false,
  useIsWorktreeTerminalActive: () => false,
  useIsWorktreeTerminalBusy: () => false,
  useIsWorktreeTerminalOpen: () => false,
  useRunningProjectActionIds: () => [],
}));

vi.mock("@/renderer/views/MainView/parts/Sidebar/parts/useWorktreeActions", () => ({
  useWorktreeGitItems: () => [],
}));

vi.mock("@/renderer/actions/gitActions", () => ({
  gitPull: vi.fn<() => void>(),
  gitPush: vi.fn<() => void>(),
  gitSync: vi.fn<() => void>(),
  gitPullFromSource: vi.fn<() => void>(),
  gitMergeToSource: vi.fn<() => void>(),
  gitMergeAndRemove: vi.fn<() => void>(),
}));

vi.mock("@/renderer/actions/panelActions", () => ({
  openGitReview: vi.fn<() => void>(),
  openFilesPanel: openFilesPanelMock,
}));

vi.mock("@/renderer/actions/threadActions", () => ({
  openThread: vi.fn<() => void>(),
  archiveThread: vi.fn<() => void>(),
  unloadThread: vi.fn<() => void>(),
  toggleMarkThreadDone: vi.fn<() => void>(),
  toggleStarThread: vi.fn<() => void>(),
  deleteThread: vi.fn<() => void>(),
  renameThread: vi.fn<() => void>(),
  continueInProvider: vi.fn<() => void>(),
}));

vi.mock("@/renderer/actions/terminalActions", () => ({
  runProjectAction: vi.fn<() => void>(),
  openTerminal: openTerminalMock,
  openWorktreeTerminal: vi.fn<() => void>(),
}));

vi.mock("@/renderer/bridge", () => ({
  readBridge: () => ({ openExternal: vi.fn<(url: string) => void>() }),
}));

vi.mock("@/renderer/state/gitStore", () => {
  const state = { prData: {}, statuses: {} };
  return {
    useGitStore: Object.assign((selector: (value: typeof state) => unknown) => selector(state), {
      getState: () => state,
    }),
  };
});

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "thread-1",
    projectId: "project-1",
    title: "Thread 1",
    agentKind: "codex",
    config: { model: "gpt-5.4" },
    status: "idle",
    attention: "none",
    canResumeWithConfig: false,
    archived: false,
    done: false,
    starred: false,
    createdAt: "2026-03-21T10:00:00.000Z",
    updatedAt: "2026-03-21T10:00:00.000Z",
    ...overrides,
  };
}

const project: Project = {
  id: "project-1",
  name: "Project",
  location: { kind: "windows", path: "C:\\repo" },
  createdAt: "2026-03-21T10:00:00.000Z",
};

describe("SortableThreadItem", () => {
  beforeEach(() => {
    layoutMock.compact = false;
    useAppStore.setState({
      threads: [],
      provisioningWorktreeThreadIds: {},
      runtimeBackgroundTasksByThread: {},
    });
    sortableRefMock.mockClear();
    sortableHandleRefMock.mockClear();
    sortableOptionsMock.mockClear();
    contextMenuItemsMock.mockClear();
    openFilesPanelMock.mockClear();
    openTerminalMock.mockClear();
    getStatusToneMock.mockReset();
    getStatusToneMock.mockReturnValue("default");
    useThreadHasBackgroundActivityMock.mockReset();
    useThreadHasBackgroundActivityMock.mockReturnValue(false);
    useThreadHasDraftMock.mockReset();
    useThreadHasDraftMock.mockReturnValue(false);
  });

  it.each([
    { done: false, struck: false },
    { done: true, struck: true },
  ])("shows a skill in the title as a chip (done: $done)", ({ done, struck }) => {
    const { container } = render(
      <SortableThreadItem
        thread={makeThread({ title: "$finalize the release", done })}
        threadIndex={1}
        project={project}
        showWorktreeBadge={false}
        editingThreadId={null}
        setEditingThreadId={vi.fn<(id: string | null) => void>()}
        group="project-entries:project-1"
      />,
    );
    const chip = container.querySelector(".poracode-slash-chip");
    expect(chip).toHaveAttribute("data-skill-name", "finalize");
    expect(container).not.toHaveTextContent("$finalize");
    expect(Boolean(container.querySelector(".line-through"))).toBe(struck);
  });

  it("keeps the row visually working while the thread has background activity", () => {
    const thread = makeThread();
    useThreadHasBackgroundActivityMock.mockReturnValue(true);

    render(
      <SortableThreadItem
        thread={thread}
        threadIndex={1}
        project={project}
        showWorktreeBadge={false}
        editingThreadId={null}
        setEditingThreadId={vi.fn<(id: string | null) => void>()}
        group="project-entries:project-1"
      />,
    );

    expect(getStatusToneMock).toHaveBeenCalledWith(thread, { hasBackgroundActivity: true });
  });

  it.each([
    { layout: "grouped", compact: false, flat: false },
    { layout: "flat", compact: false, flat: true },
    { layout: "compact", compact: true, flat: false },
  ])(
    "shows detached task activity in $layout rows without changing the provider tone",
    ({ compact, flat }) => {
      layoutMock.compact = compact;
      getStatusToneMock.mockReturnValue("active");
      useAppStore.setState({
        runtimeBackgroundTasksByThread: {
          "thread-1": [{ taskId: "server", kind: "command", description: "Admin server" }],
        },
      });
      render(
        <SortableThreadItem
          thread={makeThread()}
          threadIndex={1}
          project={project}
          showWorktreeBadge={false}
          editingThreadId={null}
          setEditingThreadId={vi.fn<(id: string | null) => void>()}
          group="project-entries:project-1"
          {...(flat ? { projectTag: <span>{project.name}</span> } : {})}
        />,
      );
      expect(screen.getByRole("img", { name: "Running background tasks: 1" })).toBeInTheDocument();
      expect(screen.getByTestId("provider-icon")).toHaveAttribute("data-tone", "active");
    },
  );

  it("updates the indicator from this thread's live task roster", () => {
    render(
      <SortableThreadItem
        thread={makeThread()}
        threadIndex={1}
        project={project}
        showWorktreeBadge={false}
        editingThreadId={null}
        setEditingThreadId={vi.fn<(id: string | null) => void>()}
        group="project-entries:project-1"
      />,
    );
    expect(
      screen.queryByRole("img", { name: /Running background tasks:/ }),
    ).not.toBeInTheDocument();
    act(() => {
      useAppStore.setState({
        runtimeBackgroundTasksByThread: {
          "thread-1": [{ taskId: "server", kind: "command", description: "Admin server" }],
          other: [{ taskId: "watcher", kind: "other", description: "Watch files" }],
        },
      });
    });
    expect(screen.getByRole("img", { name: "Running background tasks: 1" })).toBeInTheDocument();
    act(() => {
      useAppStore.setState({
        runtimeBackgroundTasksByThread: {
          other: [{ taskId: "watcher", kind: "other", description: "Watch files" }],
        },
      });
    });
    expect(
      screen.queryByRole("img", { name: /Running background tasks:/ }),
    ).not.toBeInTheDocument();
  });

  it.each(["working", "attention", "error"])(
    "preserves %s treatment when tasks are running",
    (tone) => {
      getStatusToneMock.mockReturnValue(tone);
      useAppStore.setState({
        runtimeBackgroundTasksByThread: {
          "thread-1": [{ taskId: "server", kind: "command", description: "Admin server" }],
        },
      });
      render(
        <SortableThreadItem
          thread={makeThread()}
          threadIndex={1}
          project={project}
          showWorktreeBadge={false}
          editingThreadId={null}
          setEditingThreadId={vi.fn<(id: string | null) => void>()}
          group="project-entries:project-1"
        />,
      );
      expect(screen.getByTestId("provider-icon")).toHaveAttribute("data-tone", tone);
      expect(screen.queryAllByRole("img", { name: "Running background tasks: 1" })).toHaveLength(
        tone === "working" ? 0 : 1,
      );
    },
  );

  it("lists the running tasks when the indicator is hovered", async () => {
    getStatusToneMock.mockReturnValue("active");
    useAppStore.setState({
      runtimeBackgroundTasksByThread: {
        "thread-1": [
          {
            taskId: "server",
            kind: "command",
            description: "Admin server",
            command: "bun run dev",
            startedAt: Date.now() - 65_000,
          },
          { taskId: "watcher", kind: "other", category: "monitor", description: "Watch files" },
        ],
      },
    });
    render(
      <SortableThreadItem
        thread={makeThread()}
        threadIndex={1}
        project={project}
        showWorktreeBadge={false}
        editingThreadId={null}
        setEditingThreadId={vi.fn<(id: string | null) => void>()}
        group="project-entries:project-1"
      />,
    );
    const icon = screen.getByRole("img", { name: "Running background tasks: 2" });
    fireEvent.pointerMove(document.body, { pointerType: "mouse" });
    fireEvent.pointerEnter(icon.parentElement!, { pointerType: "mouse" });

    const card = await screen.findByRole("tooltip");
    expect(card).toHaveTextContent("Admin server");
    expect(card).toHaveTextContent("bun run dev");
    expect(card).toHaveTextContent(/Command·1m/);
    expect(card).toHaveTextContent("Watch files");
    expect(card).toHaveTextContent("Monitor");
  });

  it("shows the draft dot after the title when the thread has an unsent draft", () => {
    useThreadHasDraftMock.mockReturnValue(true);

    const { getByLabelText } = render(
      <SortableThreadItem
        thread={makeThread()}
        threadIndex={1}
        project={project}
        showWorktreeBadge={false}
        editingThreadId={null}
        setEditingThreadId={vi.fn<(id: string | null) => void>()}
        group="project-entries:project-1"
      />,
    );

    expect(getByLabelText("Has unsent draft")).toBeInTheDocument();
  });

  it("hides the draft dot when the thread has no draft", () => {
    const { queryByLabelText } = render(
      <SortableThreadItem
        thread={makeThread()}
        threadIndex={1}
        project={project}
        showWorktreeBadge={false}
        editingThreadId={null}
        setEditingThreadId={vi.fn<(id: string | null) => void>()}
        group="project-entries:project-1"
      />,
    );

    expect(queryByLabelText("Has unsent draft")).not.toBeInTheDocument();
  });

  it("registers the row element as the sortable element", () => {
    const { container } = render(
      <SortableThreadItem
        thread={makeThread()}
        threadIndex={1}
        project={project}
        showWorktreeBadge={false}
        editingThreadId={null}
        setEditingThreadId={vi.fn<(id: string | null) => void>()}
        group="project-entries:project-1"
      />,
    );

    const row = container.firstElementChild;

    expect(row).toBeInstanceOf(HTMLElement);
    expect(sortableRefMock).toHaveBeenCalledWith(row);
  });

  it("registers the nested sidebar row as the drag handle", () => {
    render(
      <SortableThreadItem
        thread={makeThread()}
        threadIndex={1}
        project={project}
        showWorktreeBadge={false}
        editingThreadId={null}
        setEditingThreadId={vi.fn<(id: string | null) => void>()}
        group="project-entries:project-1"
      />,
    );

    const handle = sortableHandleRefMock.mock.calls.at(-1)?.[0];

    expect(handle).toBeInstanceOf(HTMLDivElement);
    expect(handle).toHaveTextContent("Thread 1");
  });

  it("hands the row element and handle to dnd-kit only while the row can drag", () => {
    useExperimentStore.setState({
      experiments: {
        "experiment-1": {
          id: "experiment-1",
          projectId: project.id,
          title: "Experiment",
          status: "running",
          candidates: [],
          createdAt: "2026-09-08T10:00:00.000Z",
          updatedAt: "2026-09-08T10:00:00.000Z",
        } as unknown as Experiment,
      },
    });

    // Experiment candidates cannot drag (the experiment owns their order).
    render(
      <SortableThreadItem
        thread={makeThread({ groupId: "experiment-1" })}
        threadIndex={1}
        project={project}
        showWorktreeBadge={false}
        editingThreadId={null}
        setEditingThreadId={vi.fn<(id: string | null) => void>()}
        group="project-entries:project-1"
      />,
    );
    expect(sortableRefMock).not.toHaveBeenCalled();
    expect(sortableHandleRefMock).not.toHaveBeenCalled();
    expect(sortableOptionsMock).toHaveBeenCalledWith(
      expect.objectContaining({ accept: [], disabled: true }),
    );

    // The compact provider ships no sensors, so nothing can drag there either.
    layoutMock.compact = true;
    render(
      <SortableThreadItem
        thread={makeThread()}
        threadIndex={1}
        project={project}
        showWorktreeBadge={false}
        editingThreadId={null}
        setEditingThreadId={vi.fn<(id: string | null) => void>()}
        group="project-entries:project-1"
      />,
    );
    expect(sortableRefMock).not.toHaveBeenCalled();
    expect(sortableHandleRefMock).not.toHaveBeenCalled();
    expect(sortableOptionsMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ accept: [], disabled: false }),
    );
  });

  it("keeps automatic-sort rows draggable into panes while disabling sidebar reordering", () => {
    render(
      <SortableThreadItem
        thread={makeThread()}
        threadIndex={1}
        project={project}
        showWorktreeBadge={false}
        editingThreadId={null}
        setEditingThreadId={vi.fn<(id: string | null) => void>()}
        group="project-entries:project-1"
        sortDisabled
      />,
    );

    expect(sortableOptionsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "thread",
        accept: [],
        disabled: false,
      }),
    );
  });

  it("uses a status-coloured provider icon and compact Git metadata on mobile", () => {
    layoutMock.compact = true;

    render(
      <SortableThreadItem
        thread={makeThread()}
        threadIndex={1}
        project={project}
        showWorktreeBadge={false}
        editingThreadId={null}
        setEditingThreadId={vi.fn<(id: string | null) => void>()}
        group="flat:__flat__"
        projectTag={<span>{project.name}</span>}
      />,
    );

    expect(sortableOptionsMock).toHaveBeenCalledWith(
      expect.objectContaining({ accept: [], disabled: false }),
    );
    expect(screen.getByTestId("provider-icon")).toHaveClass("size-3.5");
    expect(screen.getByTestId("provider-icon")).toHaveAttribute("data-tone", "default");
    expect(screen.getByText("Project")).toBeInTheDocument();
    expect(screen.queryByTestId("sync-badge")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Git status for Project" })).toBeInTheDocument();
  });

  it("keeps relative time on grouped compact rows", () => {
    layoutMock.compact = true;

    const { container } = render(
      <SortableThreadItem
        thread={makeThread()}
        threadIndex={1}
        project={project}
        showWorktreeBadge={false}
        editingThreadId={null}
        setEditingThreadId={vi.fn<(id: string | null) => void>()}
        group="project-entries:project-1"
      />,
    );

    expect(container.querySelector(".tabular-nums")).toBeInTheDocument();
  });

  it("shows the worktree glyph beside compact Git counts without repeating the branch", () => {
    layoutMock.compact = true;
    const thread = {
      ...makeThread(),
      worktreePath: "C:\\repo\\worktree",
      worktreeBranch: "feature/mobile-cards",
    };

    render(
      <SortableThreadItem
        thread={thread}
        threadIndex={1}
        project={project}
        showWorktreeBadge
        editingThreadId={null}
        setEditingThreadId={vi.fn<(id: string | null) => void>()}
        group="flat:__flat__"
        projectTag={<span>{project.name}</span>}
      />,
    );

    expect(
      screen.getByRole("button", { name: "Git status for feature/mobile-cards" }),
    ).toHaveAttribute("data-worktree-icon", "true");
    expect(screen.queryByText("feature/mobile-cards")).not.toBeInTheDocument();
  });

  it("enables unload for a loaded thread without a session ref", () => {
    render(
      <SortableThreadItem
        thread={makeThread()}
        threadIndex={1}
        project={project}
        showWorktreeBadge={false}
        editingThreadId={null}
        setEditingThreadId={vi.fn<(id: string | null) => void>()}
        group="project-entries:project-1"
      />,
    );

    expect(contextMenuItemsMock).not.toHaveBeenCalled();
    fireEvent.contextMenu(screen.getByText("Thread 1"));

    const unloadItem = contextMenuItemsMock.mock.calls
      .at(-1)?.[0]
      .find((item) => item.id === "unload");

    expect(unloadItem).toMatchObject({ id: "unload" });
    expect(unloadItem?.isDisabled).toBe(false);
    expect(unloadItem?.disabledReason).toBeUndefined();
  });

  it("keeps unload disabled for already unloaded threads", () => {
    render(
      <SortableThreadItem
        thread={{ ...makeThread(), status: "inactive" }}
        threadIndex={1}
        project={project}
        showWorktreeBadge={false}
        editingThreadId={null}
        setEditingThreadId={vi.fn<(id: string | null) => void>()}
        group="project-entries:project-1"
      />,
    );

    expect(contextMenuItemsMock).not.toHaveBeenCalled();
    fireEvent.contextMenu(screen.getByText("Thread 1"));

    const unloadItem = contextMenuItemsMock.mock.calls
      .at(-1)?.[0]
      .find((item) => item.id === "unload");

    expect(unloadItem).toMatchObject({
      id: "unload",
      isDisabled: true,
      disabledReason: "Thread is already unloaded.",
    });
  });

  it("shows project files, terminal, sync, and git controls on a flat-list main-branch thread row", () => {
    render(
      <SortableThreadItem
        thread={makeThread()}
        threadIndex={1}
        project={project}
        showWorktreeBadge={false}
        editingThreadId={null}
        setEditingThreadId={vi.fn<(id: string | null) => void>()}
        group="flat:__flat__"
        projectTag={<span>{project.name}</span>}
      />,
    );

    expect(screen.getByTestId("sync-badge")).toHaveTextContent("project-1:project");
    expect(screen.getByRole("button", { name: "Git status for Project" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Files for Project" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Terminal for Project" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Files for Project" }));
    fireEvent.click(screen.getByRole("button", { name: "Terminal for Project" }));

    expect(openFilesPanel).toHaveBeenCalledWith("project-1");
    expect(openTerminal).toHaveBeenCalledWith("project-1");
  });

  it.each([
    { layout: "desktop flat", compact: false, flat: true },
    { layout: "desktop grouped", compact: false, flat: false },
    { layout: "compact flat", compact: true, flat: true },
  ])("shows a disabled worktree marker during creation in $layout rows", ({ compact, flat }) => {
    layoutMock.compact = compact;
    const thread = makeThread({ status: "launching", worktreeBranch: "feature/pending" });
    useAppStore.setState({
      threads: [thread],
      provisioningWorktreeThreadIds: { [thread.id]: true },
    });
    const renderThread = (rowThread: Thread) => (
      <SortableThreadItem
        thread={rowThread}
        threadIndex={1}
        project={project}
        showWorktreeBadge
        showWorktreeFilesButton
        editingThreadId={null}
        setEditingThreadId={vi.fn<(id: string | null) => void>()}
        group="project-entries:project-1"
        {...(flat ? { projectTag: <span>{project.name}</span> } : {})}
      />
    );
    const { rerender } = render(renderThread(thread));

    const badge = screen.getByRole("button", { name: "Worktree: feature/pending" });
    expect(badge).toBeDisabled();
    expect(badge).toHaveAttribute("aria-disabled", "true");
    expect(badge).toHaveAttribute("data-pending", "true");
    expect(badge.querySelector(".lucide-git-fork")).toBeInTheDocument();
    expect(screen.queryByTestId("sync-badge")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Git status for Project" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Files for Project" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Terminal for Project" })).not.toBeInTheDocument();

    act(() => {
      useAppStore
        .getState()
        .setThreadWorktree(thread.id, "C:\\repo\\pending", thread.worktreeBranch);
      rerender(renderThread(useAppStore.getState().threads[0]!));
    });

    expect(
      screen.queryByRole("button", { name: "Worktree: feature/pending" }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Git status for feature/pending" })).toBeEnabled();
    expect(screen.queryByTestId("sync-badge")?.textContent).toBe(
      compact ? undefined : "project-1:C:\\repo\\pending",
    );
  });

  it("keeps failed worktree creation from falling back to main-branch controls", () => {
    useAppStore.setState({ provisioningWorktreeThreadIds: { "thread-1": true } });
    render(
      <SortableThreadItem
        thread={makeThread({ status: "error", worktreeBranch: "feature/failed" })}
        threadIndex={1}
        project={project}
        showWorktreeBadge
        editingThreadId={null}
        setEditingThreadId={vi.fn<(id: string | null) => void>()}
        group="flat:__flat__"
        projectTag={<span>{project.name}</span>}
      />,
    );

    const badge = screen.getByRole("button", { name: "Worktree: feature/failed" });
    expect(badge).toBeDisabled();
    expect(badge).not.toHaveAttribute("data-pending");
    expect(screen.queryByTestId("sync-badge")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Git status for Project" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Files for Project" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Terminal for Project" })).not.toBeInTheDocument();
  });

  it("keeps the flat-list row metadata while renaming only its title", () => {
    render(
      <SortableThreadItem
        thread={makeThread()}
        threadIndex={1}
        project={project}
        showWorktreeBadge={false}
        editingThreadId="thread-1"
        setEditingThreadId={vi.fn<(id: string | null) => void>()}
        group="flat:__flat__"
        projectTag={<span>{project.name}</span>}
      />,
    );

    expect(screen.getByRole("textbox", { name: "Rename thread" })).toHaveValue("Thread 1");
    expect(screen.getByText("Project")).toBeInTheDocument();
    expect(screen.getByTestId("sync-badge")).toHaveTextContent("project-1:project");
    expect(screen.getByRole("button", { name: "Git status for Project" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Files for Project" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Terminal for Project" })).toBeInTheDocument();
  });

  it("omits project-scoped row chrome in grouped lists, where the project header carries it", () => {
    render(
      <SortableThreadItem
        thread={makeThread()}
        threadIndex={1}
        project={project}
        showWorktreeBadge={false}
        editingThreadId={null}
        setEditingThreadId={vi.fn<(id: string | null) => void>()}
        group="project-entries:project-1"
      />,
    );

    expect(
      screen.queryByRole("button", { name: "Git status for Project" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByTestId("sync-badge")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Files for Project" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Terminal for Project" })).not.toBeInTheDocument();
  });

  it("skips re-rendering unchanged sibling rows when parent list re-renders or another row starts editing", () => {
    const threadA = makeThread({ id: "thread-a", title: "Thread A" });
    const setEditing = vi.fn<(id: string | null) => void>();
    const tag = <span>{project.name}</span>;

    const { rerender } = render(
      <SortableThreadItem
        thread={threadA}
        threadIndex={0}
        project={project}
        showWorktreeBadge={false}
        editingThreadId={null}
        setEditingThreadId={setEditing}
        group="flat:__flat__"
        projectTag={tag}
      />,
    );
    expect(getStatusToneMock).toHaveBeenCalledTimes(1);

    // Another row ("thread-b") enters inline rename while threadA's props stay identical.
    rerender(
      <SortableThreadItem
        thread={threadA}
        threadIndex={0}
        project={project}
        showWorktreeBadge={false}
        editingThreadId="thread-b"
        setEditingThreadId={setEditing}
        group="flat:__flat__"
        projectTag={tag}
      />,
    );
    expect(getStatusToneMock).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    "keeps row data live behind retained parent props for compact=%s",
    (compact) => {
      layoutMock.compact = compact;
      const original = makeThread();
      useAppStore.setState({ threads: [original] });
      render(
        <SortableThreadItem
          thread={original}
          threadIndex={0}
          project={project}
          showWorktreeBadge={false}
          editingThreadId={null}
          setEditingThreadId={vi.fn<(id: string | null) => void>()}
          group="flat:__flat__"
        />,
      );

      if (!compact) fireEvent.contextMenu(screen.getByText(original.title));
      const updates: Partial<Thread>[] = [
        { slashCommands: [{ id: "review", label: "review", description: "Review" }] },
        { sessionConfigOptions: [{ type: "boolean", id: "fast", currentValue: true }] },
        { lastTurnEndedAt: "2026-03-21T10:01:00.000Z" },
      ];
      for (const patch of updates) {
        act(() => {
          useAppStore.setState((state) => ({
            threads: state.threads.map((thread) => ({ ...thread, ...patch })),
          }));
        });
        expect(getStatusToneMock).toHaveBeenLastCalledWith(useAppStore.getState().threads[0], {
          hasBackgroundActivity: false,
        });
      }

      act(() => {
        useAppStore.setState((state) => ({
          threads: state.threads.map((thread) => ({
            ...thread,
            title: "Renamed live",
            starred: true,
            status: "inactive",
          })),
        }));
      });
      expect(screen.getByText("Renamed live")).toBeInTheDocument();
      expect(screen.getByLabelText("Pinned")).toBeInTheDocument();
      const unloadItem = contextMenuItemsMock.mock.calls
        .at(-1)?.[0]
        .find((item) => item.id === "unload");
      expect(unloadItem?.isDisabled).toBe(compact ? undefined : true);
      expect(unloadItem?.disabledReason).toBe(compact ? undefined : "Thread is already unloaded.");
    },
  );
});
