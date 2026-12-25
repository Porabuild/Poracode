import { act, fireEvent, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import type { Project, Thread } from "@/shared/contracts";
import { HOME_PROJECT_ID, HOME_PROJECT_NAME } from "@/shared/homeScope";
import { useAppStore } from "@/renderer/state/appStore";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { useSidebarUiStore } from "@/renderer/state/sidebarUiStore";
import { useWorkspaceStore } from "@/renderer/state/workspaceStore";
import { useProjectGroupStore } from "@/renderer/state/projectGroups/projectGroupStore";
import { useGitStore } from "@/renderer/state/gitStore";
import { SidebarFlatThreadList } from "./SidebarFlatThreadList";
import { buildSidebarProjectRows } from "./sidebarProjectRows";

vi.mock("./sidebarProjectRows", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./sidebarProjectRows")>();
  return {
    ...actual,
    buildSidebarProjectRows: vi.fn<typeof actual.buildSidebarProjectRows>(
      actual.buildSidebarProjectRows,
    ),
  };
});

// The suite switches workspaces in setup, which must not mute section reveals.
vi.mock("./workspaceSwitchSettling", () => ({ isWorkspaceSwitchSettling: () => false }));
vi.mock("@/renderer/bridge", () => ({
  readBridge: () => ({}),
  // sidebarBodyScrollClass (scroll gutter classes) reads the platform.
  isWindows: () => true,
  isMac: () => false,
  isRemoteSession: () => false,
}));

vi.mock("@/renderer/dnd", () => ({
  useDragSource: () => null,
}));

// Records every render so tests can assert where the button was docked.
const newThreadCalls = vi.hoisted(
  () => [] as Array<{ projectId: string; inline: boolean | undefined }>,
);
const newThreadOptions = vi.hoisted(() => ({
  value: undefined as readonly { id: string; name: string; description?: string }[] | undefined,
  onSelect: undefined as ((projectId: string) => void) | undefined,
}));

vi.mock("@/renderer/adaptiveLayout", () => ({
  useCompactLayout: () => false,
}));

vi.mock("./NewThreadButton", () => ({
  NewThreadButton: (props: {
    projectId: string;
    inline?: boolean;
    hasDraft?: boolean;
    isActive?: boolean;
    onPress?: () => void;
    projectOptions?: readonly { id: string; name: string; description?: string }[];
    onSelectProject?: (projectId: string) => void;
  }) => {
    newThreadCalls.push({ projectId: props.projectId, inline: props.inline });
    newThreadOptions.value = props.projectOptions;
    newThreadOptions.onSelect = props.onSelectProject;
    return (
      <button
        type="button"
        data-has-draft={String(Boolean(props.hasDraft))}
        data-active={String(Boolean(props.isActive))}
        onClick={props.onPress}
      >
        new-thread:{props.projectId}
      </button>
    );
  },
}));

vi.mock("./SidebarThreadRow", () => ({
  SeeMoreThreadsButton: (props: { onPress: () => void }) => (
    <button type="button" onClick={props.onPress}>
      see-more
    </button>
  ),
  SidebarThreadRow: (props: {
    row: { key: string; sortDisabled?: boolean };
    project: { name: string };
    projectTag?: React.ReactNode;
    gapBefore?: boolean;
  }) => (
    <div
      data-testid="row"
      data-gap-before={String(props.gapBefore ?? false)}
      data-sort-disabled={String(props.row.sortDisabled ?? false)}
    >
      {props.row.key} in {props.project.name}
      {props.projectTag}
    </div>
  ),
}));

// Filter interaction is covered by SidebarProjectFilter.test.tsx; here a stub
// exposes the effective (normalized) filter the list passes down.
vi.mock("./SidebarProjectFilter", () => ({
  SidebarProjectFilter: (props: {
    projects: readonly Project[];
    filterableProjectIds: ReadonlySet<string>;
    value: ReadonlySet<string> | null;
  }) => (
    <div data-testid="project-filter">
      {props.value === null ? "all" : [...props.value].join(",")}
      {` projects:${props.projects.map((project) => project.id).join(",")}`}
      {` filterable:${[...props.filterableProjectIds].join(",")}`}
    </div>
  ),
}));

function makeThread(
  id: string,
  projectId: string,
  updatedAt: string,
  overrides: Partial<Thread> = {},
): Thread {
  return {
    id,
    projectId,
    title: `Thread ${id}`,
    status: "inactive",
    done: false,
    starred: false,
    archived: false,
    createdAt: updatedAt,
    updatedAt,
    agentKind: "claude",
    ...overrides,
  } as unknown as Thread;
}

// The real Home row is persisted with `disabled: true` (see
// `ensureHomeProjectRow`); the flat list must not filter it out on that flag.
const homeProject: Project = {
  id: HOME_PROJECT_ID,
  name: HOME_PROJECT_NAME,
  location: { kind: "windows", path: "C:\\Users\\me" },
  createdAt: "2026-07-01T00:00:00.000Z",
  disabled: true,
} as Project;

const localProject: Project = {
  id: "local-1",
  name: "Poracode",
  location: { kind: "windows", path: "C:\\repo" },
  createdAt: "2026-07-01T00:00:00.000Z",
  workspaceId: "w1",
} as Project;

const secondLocalProject: Project = {
  id: "local-2",
  name: "Side Project",
  location: { kind: "windows", path: "C:\\side" },
  createdAt: "2026-07-01T00:00:00.000Z",
  workspaceId: "w1",
} as Project;

const unreachableRemoteProject: Project = {
  id: "remote-1",
  name: "Mac Poracode",
  location: { kind: "posix", path: "/repo" },
  createdAt: "2026-07-01T00:00:00.000Z",
  remoteServerId: "desktop-1",
  remoteId: "rp-1",
  workspaceId: "w1",
} as Project;

describe("SidebarFlatThreadList", () => {
  beforeEach(() => {
    useRemoteServersStore.setState({ servers: [], runtime: {} });
    useProjectGroupStore.setState({ manualGroups: {}, lastUsedAt: {} });
    useGitStore.setState({ statuses: {} });
    useSharedSettings.setState({
      homeScopeEnabled: true,
      workspaces: [{ id: "w1", name: "Side Hustle" }],
    } as never);
    useWorkspaceStore.setState({ activeWorkspaceId: "w1", lastProjectIdByWorkspace: {} });
    useAppStore.setState({
      view: { kind: "home" },
      lastDraftProjectId: null,
      draftContents: {},
      draftContentDiscardRequests: {},
    });
    useSidebarUiStore.setState({
      flatListProjectFilter: null,
      collapsedWorktrees: {},
      threadListLimits: {},
    });
    newThreadCalls.length = 0;
  });

  it("does not rebuild parent rows for background command, config, or turn-timing updates", () => {
    useAppStore.setState({
      projects: [localProject],
      threads: [
        makeThread("foreground", localProject.id, "2026-08-02T10:00:00.000Z"),
        makeThread("background", localProject.id, "2026-08-01T10:00:00.000Z"),
      ],
    });
    render(<SidebarFlatThreadList sortMode="updated" />);
    expect(buildSidebarProjectRows).toHaveBeenCalled();
    vi.mocked(buildSidebarProjectRows).mockClear();

    const updates: Partial<Thread>[] = [
      { slashCommands: [{ id: "review", label: "review", description: "Review" }] },
      { sessionConfigOptions: [{ type: "boolean", id: "fast", currentValue: true }] },
      { lastTurnEndedAt: "2026-08-01T10:01:00.000Z" },
    ];
    for (const patch of updates) {
      act(() => {
        useAppStore.setState((state) => ({
          threads: state.threads.map((thread) =>
            thread.id === "background" ? { ...thread, ...patch } : thread,
          ),
        }));
      });
      expect(buildSidebarProjectRows).not.toHaveBeenCalled();
    }
  });

  it("rebuilds rows when order, protection, visibility, or grouping changes", () => {
    useAppStore.setState({
      projects: [localProject],
      threads: [
        makeThread("newer", localProject.id, "2026-08-02T10:00:00.000Z"),
        makeThread("older", localProject.id, "2026-08-01T10:00:00.000Z"),
      ],
    });
    render(<SidebarFlatThreadList sortMode="updated" />);
    const rowKeys = () =>
      screen.getAllByTestId("row").map((row) => row.textContent?.split(" in ")[0]);
    expect(rowKeys()).toEqual(["thread:newer", "thread:older"]);
    vi.mocked(buildSidebarProjectRows).mockClear();

    act(() => {
      useAppStore.setState((state) => ({
        threads: state.threads.map((thread) =>
          thread.id === "older" ? { ...thread, updatedAt: "2026-08-03T10:00:00.000Z" } : thread,
        ),
      }));
    });
    expect(buildSidebarProjectRows).toHaveBeenCalled();
    expect(rowKeys()).toEqual(["thread:older", "thread:newer"]);

    act(() => {
      useSidebarUiStore.setState({ threadListLimits: { __flat__: 1 } });
    });
    vi.mocked(buildSidebarProjectRows).mockClear();
    act(() => {
      useAppStore.setState((state) => ({
        threads: state.threads.map((thread) =>
          thread.id === "newer" ? { ...thread, status: "working" } : thread,
        ),
      }));
    });
    expect(buildSidebarProjectRows).toHaveBeenCalled();
    expect(screen.getByText(/thread:newer in/)).toBeInTheDocument();

    vi.mocked(buildSidebarProjectRows).mockClear();
    act(() => {
      useAppStore.setState((state) => ({
        threads: state.threads.map((thread) =>
          thread.id === "newer" ? { ...thread, archived: true } : thread,
        ),
      }));
    });
    expect(buildSidebarProjectRows).toHaveBeenCalled();
    expect(screen.queryByText(/thread:newer in/)).not.toBeInTheDocument();

    vi.mocked(buildSidebarProjectRows).mockClear();
    act(() => {
      useAppStore.setState((state) => ({
        threads: state.threads.map((thread) => ({
          ...thread,
          archived: false,
          worktreePath: "/shared-worktree",
          worktreeBranch: "feature/shared",
        })),
      }));
    });
    expect(buildSidebarProjectRows).toHaveBeenCalled();
    expect(rowKeys()).toEqual(["wt:/shared-worktree"]);
  });

  it("offers one new-thread target per project and remembers its reachable environment", async () => {
    const mac = { ...unreachableRemoteProject, name: localProject.name };
    useAppStore.setState({ projects: [homeProject, localProject, mac], threads: [] });
    useRemoteServersStore.setState({
      servers: [{ desktopId: "desktop-1", label: "MacBook" }],
      runtime: { "desktop-1": { status: "online", projects: [], threads: [] } },
    } as never);
    useProjectGroupStore.setState({ lastUsedAt: { [mac.id]: 1 } });
    render(<SidebarFlatThreadList sortMode="updated" />);
    expect(newThreadOptions.value).toEqual([
      expect.objectContaining({ id: HOME_PROJECT_ID, name: HOME_PROJECT_NAME }),
      expect.objectContaining({
        id: mac.id,
        name: localProject.name,
      }),
    ]);
    expect(newThreadOptions.value?.[1]).not.toHaveProperty("description");
    await act(async () => {
      useProjectGroupStore.getState().markProjectUsed(localProject.id, 2);
    });
    expect(newThreadOptions.value?.[1]?.id).toBe(localProject.id);
    await act(async () => {
      useProjectGroupStore.getState().markProjectUsed(mac.id, 3);
    });
    expect(newThreadOptions.value?.[1]?.id).toBe(mac.id);
    await act(async () => {
      useRemoteServersStore.setState({
        runtime: { "desktop-1": { status: "offline", projects: [], threads: [] } },
      } as never);
    });
    expect(newThreadOptions.value?.map((p) => p.id)).toEqual([HOME_PROJECT_ID, localProject.id]);
    await act(async () => {
      newThreadOptions.onSelect?.(localProject.id);
    });
    expect(useAppStore.getState().view).toEqual({ kind: "draft", projectId: localProject.id });
    expect(useProjectGroupStore.getState().lastUsedAt[localProject.id]).toBeGreaterThan(3);
    await act(async () => {
      useRemoteServersStore.setState({
        runtime: { "desktop-1": { status: "online", projects: [], threads: [] } },
      } as never);
    });
    expect(newThreadOptions.value?.[1]?.id).toBe(localProject.id);
  });

  it("shows Home threads alongside project threads with the new-thread row", () => {
    useAppStore.setState({
      projects: [homeProject, localProject],
      threads: [
        makeThread("h1", HOME_PROJECT_ID, "2026-08-02T10:00:00.000Z"),
        makeThread("p1", "local-1", "2026-08-01T10:00:00.000Z"),
      ],
    });

    render(<SidebarFlatThreadList sortMode="updated" />);

    expect(screen.getByText(`new-thread:${HOME_PROJECT_ID}`)).toBeInTheDocument();
    expect(screen.getByText(/thread:h1 in Home/)).toBeInTheDocument();
    expect(screen.getByText(/thread:p1 in Poracode/)).toBeInTheDocument();
  });

  it("shows manual order across projects with starred threads first and lets live rows reorder", () => {
    useSidebarUiStore.setState({ collapsedWorktrees: { "done:__flat__": false } });
    useAppStore.setState({
      projects: [homeProject, localProject, secondLocalProject],
      threads: [
        makeThread("p1", "local-1", "2026-08-01T10:00:00.000Z"),
        makeThread("s1", "local-2", "2026-08-04T10:00:00.000Z", { done: true }),
        makeThread("p2", "local-1", "2026-08-03T10:00:00.000Z"),
        makeThread("s2", "local-2", "2026-08-02T10:00:00.000Z", { starred: true }),
      ],
    });

    const { container } = render(<SidebarFlatThreadList sortMode="manual" />);

    const rows = screen.getAllByTestId("row");
    expect(rows.map((row) => row.textContent?.split(" in ")[0])).toEqual([
      "thread:s2",
      "thread:p1",
      "thread:p2",
      "done-label",
      "thread:s1",
    ]);
    expect(rows.map((row) => row.dataset.sortDisabled)).toEqual([
      "false",
      "false",
      "false",
      "false",
      "true",
    ]);
    // One gap sets the pinned rows apart from the rest.
    expect(rows.map((row) => row.dataset.gapBefore)).toEqual([
      "false",
      "true",
      "false",
      "false",
      "false",
    ]);
    // Done is pinned below the scrolling rows, as in the date modes.
    const scroller = container.querySelector(".overflow-y-auto");
    expect(scroller?.contains(screen.getByText(/^thread:p2 in/))).toBe(true);
    expect(scroller?.contains(screen.getByText(/^done-label in/))).toBe(false);
  });

  it("leaves remote mirror rows draggable in manual order and keeps them in the stored order", () => {
    useRemoteServersStore.setState({
      runtime: { "desktop-1": { status: "online", projects: [], threads: [] } },
    } as never);
    useAppStore.setState({
      projects: [homeProject, localProject, unreachableRemoteProject],
      threads: [
        makeThread("p1", "local-1", "2026-08-01T10:00:00.000Z"),
        makeThread("r1", "remote-1", "2026-08-03T10:00:00.000Z", {
          remoteServerId: "desktop-1",
        }),
        makeThread("p2", "local-1", "2026-08-02T10:00:00.000Z"),
      ],
    });

    render(<SidebarFlatThreadList sortMode="manual" />);

    const rows = screen.getAllByTestId("row");
    expect(
      rows.map((row) => [row.textContent?.split(" in ")[0], row.dataset.sortDisabled]),
    ).toEqual([
      ["thread:p1", "false"],
      ["thread:r1", "false"],
      ["thread:p2", "false"],
    ]);
  });

  it("keeps date order and locks reordering outside manual order", () => {
    useAppStore.setState({
      projects: [homeProject, localProject, secondLocalProject],
      threads: [
        makeThread("p1", "local-1", "2026-08-01T10:00:00.000Z"),
        makeThread("s1", "local-2", "2026-08-03T10:00:00.000Z"),
      ],
    });

    render(<SidebarFlatThreadList sortMode="updated" />);

    const rows = screen.getAllByTestId("row");
    expect(rows.map((row) => row.textContent?.split(" in ")[0])).toEqual([
      "thread:s1",
      "thread:p1",
    ]);
    expect(rows.map((row) => row.dataset.sortDisabled)).toEqual(["true", "true"]);
  });

  it("keeps Home threads and the new-thread row when the only workspace project is unreachable", () => {
    useAppStore.setState({
      projects: [homeProject, unreachableRemoteProject],
      threads: [
        makeThread("h1", HOME_PROJECT_ID, "2026-08-02T10:00:00.000Z"),
        makeThread("r1", "remote-1", "2026-08-03T10:00:00.000Z"),
      ],
    });

    render(<SidebarFlatThreadList sortMode="updated" />);

    expect(screen.getByText(`new-thread:${HOME_PROJECT_ID}`)).toBeInTheDocument();
    expect(screen.getByText(/thread:h1 in Home/)).toBeInTheDocument();
    expect(screen.queryByText(/thread:r1/)).not.toBeInTheDocument();
  });

  it("hides remote threads while the server reports an error (e.g. relay answering for an off machine)", () => {
    useRemoteServersStore.setState({
      runtime: { "desktop-1": { status: "error", projects: [], threads: [] } },
    } as never);
    useAppStore.setState({
      projects: [homeProject, unreachableRemoteProject],
      threads: [makeThread("r1", "remote-1", "2026-08-03T10:00:00.000Z")],
    });

    render(<SidebarFlatThreadList sortMode="updated" />);

    expect(screen.queryByText(/thread:r1/)).not.toBeInTheDocument();
  });

  it("keeps a reconnecting machine's threads listed but not as new-thread targets", () => {
    // Every brief event-socket reconnect passes through "connecting"; hiding
    // the host's rows there blanked its whole list on each reconnect.
    useRemoteServersStore.setState({
      runtime: { "desktop-1": { status: "connecting", projects: [], threads: [] } },
    } as never);
    useAppStore.setState({
      projects: [homeProject, unreachableRemoteProject],
      threads: [
        makeThread("h1", HOME_PROJECT_ID, "2026-08-02T10:00:00.000Z"),
        makeThread("r1", "remote-1", "2026-08-03T10:00:00.000Z"),
      ],
    });

    render(<SidebarFlatThreadList sortMode="updated" />);

    expect(screen.getByText(/thread:r1/)).toBeInTheDocument();
    expect(screen.queryByText("new-thread:remote-1")).not.toBeInTheDocument();
    expect(screen.getByText(`new-thread:${HOME_PROJECT_ID}`)).toBeInTheDocument();
  });

  it("shows remote threads while the server is online", () => {
    useRemoteServersStore.setState({
      runtime: { "desktop-1": { status: "online", projects: [], threads: [] } },
    } as never);
    useAppStore.setState({
      projects: [homeProject, unreachableRemoteProject],
      threads: [makeThread("r1", "remote-1", "2026-08-03T10:00:00.000Z")],
    });

    render(<SidebarFlatThreadList sortMode="updated" />);

    expect(screen.getByText(/thread:r1 in Mac Poracode/)).toBeInTheDocument();
  });

  it("tags remote-project rows with the machine name; local rows carry none", () => {
    useRemoteServersStore.setState({
      servers: [{ desktopId: "desktop-1", label: "Poracode on MacBook 16" }],
      runtime: { "desktop-1": { status: "online", projects: [], threads: [] } },
    } as never);
    useAppStore.setState({
      projects: [homeProject, localProject, unreachableRemoteProject],
      threads: [
        makeThread("p1", "local-1", "2026-08-01T10:00:00.000Z"),
        makeThread("r1", "remote-1", "2026-08-03T10:00:00.000Z"),
      ],
    });

    render(<SidebarFlatThreadList sortMode="updated" />);

    const remoteRow = screen.getByText(/thread:r1 in Mac Poracode/).closest("[data-testid=row]");
    expect(remoteRow).toHaveTextContent("MacBook 16");
    const localRow = screen.getByText(/thread:p1 in Poracode/).closest("[data-testid=row]");
    expect(localRow).not.toHaveTextContent("MacBook 16");
  });

  it("carries a project's custom icon in the row tag at the tag's scale", () => {
    useAppStore.setState({
      projects: [homeProject, { ...localProject, icon: "lucide:rocket" }],
      threads: [
        makeThread("h1", HOME_PROJECT_ID, "2026-08-02T10:00:00.000Z"),
        makeThread("p1", "local-1", "2026-08-01T10:00:00.000Z"),
      ],
    });

    render(<SidebarFlatThreadList sortMode="updated" />);

    const row = screen.getByText(/thread:p1 in Poracode/).closest("[data-testid=row]");
    const glyph = row?.querySelector("svg");
    expect(glyph).not.toBeNull();
    // 10px, not the 16px menu default: matches the 10px tag text next to it.
    expect(glyph?.getAttribute("class")).toContain("size-2.5");
  });

  it("tags WSL project rows with the WSL marker; native rows carry none", () => {
    useAppStore.setState({
      projects: [
        homeProject,
        localProject,
        {
          ...localProject,
          id: "wsl-1",
          name: "Ubuntu Repo",
          location: {
            kind: "wsl",
            distro: "Ubuntu",
            linuxPath: "/home/me/repo",
            uncPath: "\\\\wsl.localhost\\Ubuntu\\home\\me\\repo",
          },
        },
      ],
      threads: [
        makeThread("p1", "local-1", "2026-08-01T10:00:00.000Z"),
        makeThread("w1", "wsl-1", "2026-08-02T10:00:00.000Z"),
      ],
    });

    render(<SidebarFlatThreadList sortMode="updated" />);

    const wslRow = screen.getByText(/thread:w1 in Ubuntu Repo/).closest("[data-testid=row]");
    expect(wslRow).toHaveTextContent("WSL");
    // Find the Tux icon by reading its viewBox in JS rather than through an
    // attribute selector: jsdom 30 stopped matching exact-value selectors on
    // camelCase SVG attributes, while browsers still do.
    const tuxIcon = Array.from(wslRow?.querySelectorAll("svg") ?? []).find(
      (svg) => svg.getAttribute("viewBox") === "0 0 40 16",
    );
    expect(tuxIcon?.getAttribute("class")).toContain("h-2.5");
    const localRow = screen.getByText(/thread:p1 in Poracode/).closest("[data-testid=row]");
    expect(localRow).not.toHaveTextContent("WSL");
  });

  it("scopes Home threads to the workspace they were filed under", () => {
    useSharedSettings.setState({
      workspaces: [
        { id: "w1", name: "Side Hustle" },
        { id: "w2", name: "Work" },
      ],
    } as never);
    useAppStore.setState({
      projects: [homeProject, localProject],
      threads: [
        makeThread("h-mine", HOME_PROJECT_ID, "2026-08-04T10:00:00.000Z", { workspaceId: "w1" }),
        makeThread("h-other", HOME_PROJECT_ID, "2026-08-03T10:00:00.000Z", { workspaceId: "w2" }),
        // Legacy/headless Home threads carry no tag and stay visible everywhere.
        makeThread("h-legacy", HOME_PROJECT_ID, "2026-08-02T10:00:00.000Z"),
        makeThread("p1", "local-1", "2026-08-01T10:00:00.000Z"),
      ],
    });

    render(<SidebarFlatThreadList sortMode="updated" />);

    expect(screen.getByText(/thread:h-mine in Home/)).toBeInTheDocument();
    expect(screen.getByText(/thread:h-legacy in Home/)).toBeInTheDocument();
    expect(screen.queryByText(/thread:h-other/)).not.toBeInTheDocument();
    expect(screen.getByText(/thread:p1 in Poracode/)).toBeInTheDocument();
  });

  it("keeps a Home thread with a dangling workspace tag visible", () => {
    useAppStore.setState({
      projects: [homeProject, localProject],
      threads: [
        makeThread("h-dangling", HOME_PROJECT_ID, "2026-08-02T10:00:00.000Z", {
          workspaceId: "w-deleted",
        }),
        makeThread("p1", "local-1", "2026-08-01T10:00:00.000Z"),
      ],
    });

    render(<SidebarFlatThreadList sortMode="updated" />);

    expect(screen.getByText(/thread:h-dangling in Home/)).toBeInTheDocument();
  });

  it("hides Home threads when home scope is disabled", () => {
    useSharedSettings.setState({ homeScopeEnabled: false } as never);
    useAppStore.setState({
      projects: [homeProject, localProject],
      threads: [
        makeThread("h1", HOME_PROJECT_ID, "2026-08-02T10:00:00.000Z"),
        makeThread("p1", "local-1", "2026-08-01T10:00:00.000Z"),
      ],
    });

    render(<SidebarFlatThreadList sortMode="updated" />);

    expect(screen.queryByText(/thread:h1/)).not.toBeInTheDocument();
    expect(screen.getByText(/thread:p1 in Poracode/)).toBeInTheDocument();
    expect(screen.getByText("new-thread:local-1")).toBeInTheDocument();
  });

  it("filters threads to the selected projects and targets new threads there", () => {
    useSidebarUiStore.setState({ flatListProjectFilter: ["local-1"] });
    useAppStore.setState({
      projects: [homeProject, localProject, secondLocalProject],
      threads: [
        makeThread("h1", HOME_PROJECT_ID, "2026-08-03T10:00:00.000Z"),
        makeThread("p1", "local-1", "2026-08-01T10:00:00.000Z"),
        makeThread("s1", "local-2", "2026-08-02T10:00:00.000Z"),
      ],
    });

    render(<SidebarFlatThreadList sortMode="updated" />);

    expect(screen.getByTestId("project-filter")).toHaveTextContent("local-1");
    expect(screen.getByText(/thread:p1 in Poracode/)).toBeInTheDocument();
    expect(screen.queryByText(/thread:h1/)).not.toBeInTheDocument();
    expect(screen.queryByText(/thread:s1/)).not.toBeInTheDocument();
    // The most recently updated thread overall is h1 (Home), but the filtered
    // list must not offer creating a thread in a hidden project.
    expect(screen.getByText("new-thread:local-1")).toBeInTheDocument();
  });

  it("expands a saved filter to every machine of the selected project", () => {
    useRemoteServersStore.setState({
      servers: [{ desktopId: "mac", label: "Poracode on MacBook" }],
      runtime: { mac: { status: "online", projects: [], threads: [] } },
    } as never);
    const mirror = {
      ...localProject,
      id: "remote:mac:project:p",
      remoteServerId: "mac",
      remoteId: "p",
      location: { kind: "posix", path: "/repo", remoteServerId: "mac" },
    } as Project;
    // Saved when only the local copy existed; the Mac's copy joined later.
    useSidebarUiStore.setState({ flatListProjectFilter: ["local-1"] });
    useAppStore.setState({
      projects: [homeProject, localProject, mirror, secondLocalProject],
      threads: [
        makeThread("p1", "local-1", "2026-08-01T10:00:00.000Z"),
        makeThread("m1", mirror.id, "2026-08-02T10:00:00.000Z"),
        makeThread("s1", "local-2", "2026-08-03T10:00:00.000Z"),
      ],
    });

    render(<SidebarFlatThreadList sortMode="updated" />);

    expect(screen.getByText(/thread:p1 in/)).toBeInTheDocument();
    expect(screen.getByText(/thread:m1 in/)).toBeInTheDocument();
    expect(screen.queryByText(/thread:s1/)).not.toBeInTheDocument();
  });

  it("ignores a saved selection that is not visible here, even when a sibling is", () => {
    const wslSibling = {
      ...localProject,
      id: "wsl-1",
      location: {
        kind: "wsl",
        distro: "Ubuntu",
        linuxPath: "/home/me/repo",
        uncPath: "\\\\wsl.localhost\\Ubuntu\\home\\me\\repo",
      },
    } as Project;
    // Selected in another workspace; only its WSL sibling is filed here.
    useSharedSettings.setState({
      homeScopeEnabled: true,
      workspaces: [
        { id: "w1", name: "Side Hustle" },
        { id: "w2", name: "Work" },
      ],
    } as never);
    useSidebarUiStore.setState({ flatListProjectFilter: ["local-1"] });
    useAppStore.setState({
      projects: [
        homeProject,
        { ...localProject, workspaceId: "w2" },
        wslSibling,
        secondLocalProject,
      ],
      threads: [
        makeThread("w1", "wsl-1", "2026-08-01T10:00:00.000Z"),
        makeThread("s1", "local-2", "2026-08-02T10:00:00.000Z"),
      ],
    });

    render(<SidebarFlatThreadList sortMode="updated" />);

    expect(screen.getByTestId("project-filter")).toHaveTextContent(/^all /);
    expect(screen.getByText(/thread:w1 in/)).toBeInTheDocument();
    expect(screen.getByText(/thread:s1 in/)).toBeInTheDocument();
  });

  it("treats a persisted selection covering every visible project as no filter", () => {
    useSidebarUiStore.setState({ flatListProjectFilter: [HOME_PROJECT_ID, "local-1"] });
    useAppStore.setState({
      projects: [homeProject, localProject],
      threads: [
        makeThread("h1", HOME_PROJECT_ID, "2026-08-02T10:00:00.000Z"),
        makeThread("p1", "local-1", "2026-08-01T10:00:00.000Z"),
      ],
    });

    render(<SidebarFlatThreadList sortMode="updated" />);

    expect(screen.getByTestId("project-filter")).toHaveTextContent("all");
    expect(screen.getByText(/thread:h1/)).toBeInTheDocument();
    expect(screen.getByText(/thread:p1/)).toBeInTheDocument();
  });

  it("ignores stale project ids in the persisted filter", () => {
    useSidebarUiStore.setState({ flatListProjectFilter: ["deleted-project"] });
    useAppStore.setState({
      projects: [homeProject, localProject],
      threads: [
        makeThread("h1", HOME_PROJECT_ID, "2026-08-02T10:00:00.000Z"),
        makeThread("p1", "local-1", "2026-08-01T10:00:00.000Z"),
      ],
    });

    render(<SidebarFlatThreadList sortMode="updated" />);

    expect(screen.getByTestId("project-filter")).toHaveTextContent("all");
    expect(screen.getByText(/thread:h1/)).toBeInTheDocument();
    expect(screen.getByText(/thread:p1/)).toBeInTheDocument();
  });

  it("falls back to the first filtered project for new threads when the filter has none", () => {
    useSidebarUiStore.setState({ flatListProjectFilter: ["local-1"] });
    useAppStore.setState({
      projects: [homeProject, localProject],
      threads: [makeThread("h1", HOME_PROJECT_ID, "2026-08-02T10:00:00.000Z")],
    });

    render(<SidebarFlatThreadList sortMode="updated" />);

    expect(screen.queryByText(/thread:h1/)).not.toBeInTheDocument();
    expect(screen.getByText("new-thread:local-1")).toBeInTheDocument();
  });

  it("omits the project filter when only one project is visible", () => {
    useSharedSettings.setState({ homeScopeEnabled: false } as never);
    useAppStore.setState({
      projects: [homeProject, localProject],
      threads: [makeThread("p1", "local-1", "2026-08-01T10:00:00.000Z")],
    });

    render(<SidebarFlatThreadList sortMode="updated" />);

    expect(screen.queryByTestId("project-filter")).not.toBeInTheDocument();
    expect(screen.getByText(/thread:p1 in Poracode/)).toBeInTheDocument();
  });

  it("keeps the only disabled project in the filter so it can be re-enabled", () => {
    useSharedSettings.setState({ homeScopeEnabled: false } as never);
    useAppStore.setState({
      projects: [{ ...localProject, disabled: true }],
      threads: [makeThread("p1", "local-1", "2026-08-01T10:00:00.000Z")],
    });

    render(<SidebarFlatThreadList sortMode="updated" />);

    expect(screen.getByTestId("project-filter")).toHaveTextContent("projects:local-1");
    expect(screen.getByTestId("project-filter")).toHaveTextContent("filterable:");
    expect(screen.queryByText(/thread:p1/)).not.toBeInTheDocument();
    expect(screen.queryByText("new-thread:local-1")).not.toBeInTheDocument();
  });

  it("docks the new-thread control into the filter head row when several projects are visible", () => {
    useAppStore.setState({
      projects: [homeProject, localProject],
      threads: [makeThread("p1", "local-1", "2026-08-01T10:00:00.000Z")],
    });

    const { container } = render(<SidebarFlatThreadList sortMode="updated" />);

    const head = container.querySelector(".poracode-flat-list-head");
    expect(head).not.toBeNull();
    expect(head).toHaveTextContent("new-thread:local-1");
    expect(head?.querySelector('[data-testid="project-filter"]')).not.toBeNull();
    expect(newThreadCalls.at(-1)).toEqual({ projectId: "local-1", inline: true });
  });

  it("pins the filter/new-thread head above the scrolling rows", () => {
    useAppStore.setState({
      projects: [homeProject, localProject],
      threads: [makeThread("p1", "local-1", "2026-08-01T10:00:00.000Z")],
    });

    const { container } = render(<SidebarFlatThreadList sortMode="updated" />);

    const head = container.querySelector(".poracode-flat-list-head");
    const scroller = container.querySelector(".overflow-y-auto");
    if (!head || !scroller) throw new Error("expected head row and scroll container");
    // The head lives outside (above) the scroll container, so it stays put
    // while the thread rows scroll underneath it.
    expect(scroller.contains(head)).toBe(false);
    expect(scroller).toHaveTextContent("thread:p1");
  });

  it("pins the Done section below the scrolling rows", () => {
    useSidebarUiStore.setState({ collapsedWorktrees: { "done:__flat__": false } });
    useAppStore.setState({
      projects: [homeProject, localProject],
      threads: [
        makeThread("p1", "local-1", "2026-08-01T10:00:00.000Z"),
        makeThread("d1", "local-1", "2026-08-01T09:00:00.000Z", { done: true }),
      ],
    });

    const { container } = render(<SidebarFlatThreadList sortMode="updated" />);

    const scroller = container.querySelector(".overflow-y-auto");
    if (!scroller) throw new Error("expected the scroll container");
    const doneHeader = screen.getByText(/^done-label in/);
    const doneRow = screen.getByText(/^thread:d1 in/);
    // The Done header and its rows live after (below) the main scroll
    // container, so the header stays put while the active rows scroll.
    expect(scroller).toHaveTextContent("thread:p1");
    expect(scroller.contains(doneHeader)).toBe(false);
    expect(scroller.contains(doneRow)).toBe(false);
    expect(
      scroller.compareDocumentPosition(doneHeader) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    // Only the done rows scroll inside the pinned section; its header stays put.
    expect(doneHeader.closest(".overflow-y-auto")).toBeNull();
    expect(doneRow.closest(".overflow-y-auto")).not.toBeNull();
  });

  it("eases the capped Done viewport open only when the section expands", () => {
    useSidebarUiStore.setState({ collapsedWorktrees: { "done:__flat__": true } });
    useAppStore.setState({
      projects: [homeProject, localProject],
      threads: [makeThread("d1", "local-1", "2026-08-01T09:00:00.000Z", { done: true })],
    });
    const animate = vi.fn<(keyframes: Keyframe[], timing: KeyframeAnimationOptions) => Animation>(
      () => ({ playState: "finished" }) as Animation,
    );
    Object.defineProperty(HTMLElement.prototype, "animate", { configurable: true, value: animate });
    const clientHeight = vi
      .spyOn(HTMLElement.prototype, "clientHeight", "get")
      .mockReturnValue(800);

    try {
      render(<SidebarFlatThreadList sortMode="updated" />);
      const section = screen.getByText(/^done-label in/).parentElement!;
      expect(section).toHaveStyle({ maxHeight: "50%" });
      expect(animate).not.toHaveBeenCalled();

      act(() => useSidebarUiStore.getState().toggleWorktreeCollapsed("done:__flat__"));

      expect(animate).toHaveBeenCalledOnce();
      expect(animate.mock.contexts[0]).toBe(
        screen.getByText(/^thread:d1 in/).closest(".overflow-y-auto"),
      );
    } finally {
      clientHeight.mockRestore();
      delete (HTMLElement.prototype as { animate?: unknown }).animate;
    }
  });

  it("pages the pinned Done section without paging the main list", () => {
    useSidebarUiStore.setState({ collapsedWorktrees: { "done:__flat__": false } });
    useAppStore.setState({
      projects: [homeProject, localProject],
      threads: [
        makeThread("p1", "local-1", "2026-08-01T10:00:00.000Z"),
        ...Array.from({ length: 21 }, (_, i) =>
          makeThread(`d${i}`, "local-1", "2026-08-01T09:00:00.000Z", { done: true }),
        ),
      ],
    });

    render(<SidebarFlatThreadList sortMode="updated" />);
    fireEvent.click(screen.getByRole("button", { name: "see-more" }));

    expect(useSidebarUiStore.getState().threadListLimits).toEqual({ "__flat__:done": 40 });
  });

  it("keeps the new-thread control as a full row when only one project is visible", () => {
    useSharedSettings.setState({ homeScopeEnabled: false } as never);
    useAppStore.setState({
      projects: [homeProject, localProject],
      threads: [makeThread("p1", "local-1", "2026-08-01T10:00:00.000Z")],
    });

    const { container } = render(<SidebarFlatThreadList sortMode="updated" />);

    expect(container.querySelector(".poracode-flat-list-head")).toBeNull();
    expect(newThreadCalls.at(-1)).toEqual({ projectId: "local-1", inline: undefined });
  });

  it("drops Home from the active filter when home scope is disabled, keeping the rest", () => {
    useSidebarUiStore.setState({ flatListProjectFilter: [HOME_PROJECT_ID, "local-1"] });
    useSharedSettings.setState({ homeScopeEnabled: false } as never);
    useAppStore.setState({
      projects: [homeProject, localProject, secondLocalProject],
      threads: [
        makeThread("h1", HOME_PROJECT_ID, "2026-08-02T10:00:00.000Z"),
        makeThread("p1", "local-1", "2026-08-01T10:00:00.000Z"),
        makeThread("s1", "local-2", "2026-08-03T10:00:00.000Z"),
      ],
    });

    render(<SidebarFlatThreadList sortMode="updated" />);

    // Home is invisible (homeScope off), so the stale Home id is dropped from
    // the filter — but with local-2 still visible the selection stays active
    // rather than collapsing to "all".
    expect(screen.getByTestId("project-filter")).toHaveTextContent("local-1");
    expect(screen.getByText(/thread:p1/)).toBeInTheDocument();
    expect(screen.queryByText(/thread:h1/)).not.toBeInTheDocument();
    expect(screen.queryByText(/thread:s1/)).not.toBeInTheDocument();
  });

  it("keeps and re-opens the project draft selected from the new-thread dropdown instead of jumping to a newer thread's project", async () => {
    const newerThread = makeThread("take-1", secondLocalProject.id, "2026-08-10T10:00:00.000Z");
    const olderThread = makeThread("code-1", localProject.id, "2026-08-01T10:00:00.000Z");
    useAppStore.setState({
      projects: [homeProject, localProject, secondLocalProject],
      threads: [newerThread, olderThread],
      view: { kind: "thread", panes: [newerThread.id] },
    });

    render(<SidebarFlatThreadList sortMode="updated" />);
    expect(screen.getByText("new-thread:local-2")).toBeInTheDocument();

    await act(async () => {
      newThreadOptions.onSelect?.(localProject.id);
    });
    expect(useAppStore.getState().view).toEqual({ kind: "draft", projectId: localProject.id });
    expect(useWorkspaceStore.getState().lastProjectIdByWorkspace).toEqual({ w1: localProject.id });

    // Typing into the selected project's draft lights up both active and draft state
    // on New thread, and pressing New thread preserves the open draft.
    const draft = {
      segments: [{ kind: "text" as const, content: "release mobile" }],
      attachments: [],
    };
    act(() => {
      useAppStore.getState().saveDraftContent(localProject.id, draft);
    });
    const newThreadButton = screen.getByRole("button", { name: "new-thread:local-1" });
    expect(newThreadButton).toHaveAttribute("data-active", "true");
    expect(newThreadButton).toHaveAttribute("data-has-draft", "true");

    fireEvent.click(newThreadButton);
    expect(useAppStore.getState().view).toEqual({ kind: "draft", projectId: localProject.id });
    expect(useAppStore.getState().draftContents[localProject.id]).toEqual(draft);

    // Navigating away to a newer thread in another project and pressing New thread
    // still re-opens the last open draft.
    act(() => {
      useAppStore.getState().openThread(newerThread.id);
    });
    const reopenButton = screen.getByRole("button", { name: "new-thread:local-1" });
    expect(reopenButton).toHaveAttribute("data-active", "false");
    expect(reopenButton).toHaveAttribute("data-has-draft", "true");

    fireEvent.click(reopenButton);
    expect(useAppStore.getState().view).toEqual({ kind: "draft", projectId: localProject.id });
    expect(useAppStore.getState().draftContents[localProject.id]).toEqual(draft);

    // Submitting the draft clears it as the last open draft so New thread returns
    // to following thread recency when another project later becomes active.
    act(() => {
      useAppStore.getState().createThread({
        projectId: localProject.id,
        agentKind: "codex",
        config: { model: "gpt-5.4" },
        prompt: "release mobile",
      });
    });
    expect(useAppStore.getState().lastDraftProjectId).toBeNull();
    act(() => {
      useAppStore.setState((state) => ({
        threads: state.threads.map((thread) =>
          thread.id === newerThread.id
            ? { ...thread, updatedAt: "2099-01-01T00:00:00.000Z" }
            : thread,
        ),
      }));
    });
    expect(screen.getByRole("button", { name: "new-thread:local-2" })).toBeInTheDocument();
  });
});
