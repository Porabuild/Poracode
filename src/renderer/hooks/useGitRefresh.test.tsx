import "fake-indexeddb/auto";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { threadSchema, type Project, type Thread } from "@/shared/contracts";
import type { PoracodeBridge } from "@/shared/ipc";
import type { GitRefreshOptions, GitRefreshReason } from "@/renderer/state/gitRefresh";
import { useAppStore } from "@/renderer/state/appStore";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { usePanelStore } from "@/renderer/state/panelStore";
import { useFileEditorStore } from "@/renderer/state/fileEditorStore";
import { useGitRefresh } from "./useGitRefresh";

const { bridgeMock, gitRefreshMocks } = vi.hoisted(() => ({
  bridgeMock: {
    gitWatchProject: vi.fn<() => Promise<void>>(),
    gitUnwatchProject: vi.fn<() => Promise<void>>(),
    gitFetch: vi.fn<() => Promise<void>>(),
    onSupervisorEvent: vi.fn<PoracodeBridge["onSupervisorEvent"]>(),
  },
  gitRefreshMocks: {
    cleanupGitRefreshProjects: vi.fn<(activeProjectIds: ReadonlySet<string>) => void>(),
    getProjectActiveWorktreePaths: vi.fn<() => string[]>(() => []),
    getWatcherRefreshMode: vi.fn<(projectId: string) => "status" | "full">(() => "full"),
    ownsGitProjectWatches: vi.fn<() => boolean>(() => true),
    prefetchBranchPrData: vi.fn<(project: Pick<Project, "id" | "location">) => Promise<void>>(),
    refreshGitProject:
      vi.fn<
        (
          project: Pick<Project, "id" | "location">,
          reason: GitRefreshReason,
          mode?: "status" | "full",
          options?: GitRefreshOptions,
        ) => Promise<void>
      >(),
    stopPendingPrRefresh: vi.fn<() => void>(),
    syncPendingPrRefreshProjects:
      vi.fn<(activeProjects: readonly Pick<Project, "id" | "location">[]) => void>(),
    syncWatchedWorktreeProjects:
      vi.fn<(activeProjects: readonly Pick<Project, "id" | "location">[]) => void>(),
  },
}));

vi.mock("@/renderer/bridge", () => ({ readBridge: () => bridgeMock }));
vi.mock("@/renderer/state/gitRefresh", () => gitRefreshMocks);

const remoteProject: Project = {
  id: "remote-project",
  remoteServerId: "desktop-1",
  remoteId: "host-project",
  name: "Remote project",
  location: { kind: "posix", path: "/repo" },
  createdAt: "2026-08-10T00:00:00.000Z",
};

describe("useGitRefresh remote reachability", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    gitRefreshMocks.ownsGitProjectWatches.mockReturnValue(true);
    bridgeMock.gitWatchProject.mockResolvedValue(undefined);
    bridgeMock.gitUnwatchProject.mockResolvedValue(undefined);
    bridgeMock.gitFetch.mockResolvedValue(undefined);
    bridgeMock.onSupervisorEvent.mockReturnValue(vi.fn());
    useAppStore.setState({ projects: [remoteProject] });
    useRemoteServersStore.setState({
      servers: [
        {
          desktopId: "desktop-1",
          label: "Remote",
          endpoint: "http://127.0.0.1:61234",
          accessToken: "token",
          scopes: [],
        },
      ],
      runtime: {},
    });
  });

  it("uses WSL status polling until native watch readiness and after watch failure", async () => {
    vi.useFakeTimers();
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const { projects, view, threads } = useAppStore.getState();
    gitRefreshMocks.getProjectActiveWorktreePaths.mockReturnValue(["/external"]);
    const project: Project = {
      ...localProject,
      location: {
        kind: "wsl",
        distro: "Ubuntu",
        linuxPath: "/repo",
        uncPath: "\\\\wsl.localhost\\Ubuntu\\repo",
      },
    };
    useAppStore.setState({
      projects: [project],
      view: { kind: "draft", projectId: project.id },
      threads: [makeThread()],
    });
    const { unmount } = renderHook(() => useGitRefresh(true));
    try {
      await act(async () => {});
      const listener = bridgeMock.onSupervisorEvent.mock.calls[0]![0];
      const polls = () =>
        gitRefreshMocks.refreshGitProject.mock.calls.filter((call) => call[1] === "poll").length;
      await act(() => vi.advanceTimersByTimeAsync(3_000));
      expect(polls()).toBe(1);
      act(() =>
        listener({ type: "project-tree-changed", projectId: project.id, wslWatch: "native-v1" }),
      );
      await act(() => vi.advanceTimersByTimeAsync(3_000));
      expect(polls()).toBe(2);
      act(() =>
        listener({
          type: "project-tree-changed",
          projectId: project.id,
          worktreePath: "/external",
          wslWatch: "native-v1",
        }),
      );
      await act(() => vi.advanceTimersByTimeAsync(3_000));
      expect(polls()).toBe(2);
      act(() =>
        listener({
          type: "project-tree-changed",
          projectId: project.id,
          worktreePath: "/external",
          wslWatch: "unavailable",
        }),
      );
      await act(() => vi.advanceTimersByTimeAsync(3_000));
      expect(polls()).toBe(3);
      gitRefreshMocks.getProjectActiveWorktreePaths.mockReturnValue([]);
      act(() => {
        useAppStore.setState({ view: { kind: "draft", projectId: project.id } });
      });
      await act(() => vi.advanceTimersByTimeAsync(3_000));
      expect(polls()).toBe(3);
      act(() =>
        listener({ type: "project-tree-changed", projectId: project.id, wslWatch: "unavailable" }),
      );
      await act(() => vi.advanceTimersByTimeAsync(3_000));
      expect(polls()).toBe(4);
    } finally {
      unmount();
      useAppStore.setState({ projects, view, threads });
      gitRefreshMocks.getProjectActiveWorktreePaths.mockReset();
      focus.mockRestore();
      vi.useRealTimers();
    }
  });

  it("skips Git work while the remote transport is connecting", () => {
    useRemoteServersStore.setState({
      runtime: {
        "desktop-1": { status: "connecting", projects: [], threads: [] },
      },
    });

    const { unmount } = renderHook(() => useGitRefresh(true));

    expect(gitRefreshMocks.prefetchBranchPrData).not.toHaveBeenCalled();
    expect(gitRefreshMocks.refreshGitProject).not.toHaveBeenCalled();
    expect(bridgeMock.gitWatchProject).not.toHaveBeenCalled();
    unmount();
  });

  it("limits a thread window's refresh and watch ownership to its project", async () => {
    useAppStore.setState({ projects: [localProject, remoteProject] });
    useRemoteServersStore.setState({
      runtime: { "desktop-1": { status: "online", projects: [], threads: [] } },
    });
    const { unmount } = renderHook(() => useGitRefresh(true, localProject.id));
    await act(async () => {});
    expect(bridgeMock.gitWatchProject).toHaveBeenCalledExactlyOnceWith({
      projectId: localProject.id,
      projectLocation: localProject.location,
    });
    expect(gitRefreshMocks.refreshGitProject).toHaveBeenCalledExactlyOnceWith(
      localProject,
      "initial",
      "full",
      expect.any(Object),
    );

    act(() => {
      useAppStore.setState({
        projects: [localProject, { ...remoteProject, location: { kind: "posix", path: "/other" } }],
      });
    });
    expect(bridgeMock.gitWatchProject).toHaveBeenCalledTimes(1);
    expect(bridgeMock.gitUnwatchProject).not.toHaveBeenCalled();
    unmount();
    expect(bridgeMock.gitUnwatchProject).toHaveBeenCalledExactlyOnceWith({
      projectId: localProject.id,
    });
  });

  it("refreshes a detached view without replacing or releasing main's watches", async () => {
    gitRefreshMocks.ownsGitProjectWatches.mockReturnValue(false);
    useAppStore.setState({ projects: [localProject] });
    const { unmount } = renderHook(() => useGitRefresh(true, localProject.id));
    await act(async () => {});
    expect(gitRefreshMocks.refreshGitProject).toHaveBeenCalledWith(
      localProject,
      "initial",
      "full",
      expect.any(Object),
    );
    expect(bridgeMock.gitWatchProject).not.toHaveBeenCalled();
    unmount();
    expect(bridgeMock.gitUnwatchProject).not.toHaveBeenCalled();
  });

  it("keeps Git prefetch and recovery active for a reachable server error", async () => {
    useRemoteServersStore.setState({
      runtime: {
        "desktop-1": { status: "error", projects: [], threads: [] },
      },
    });

    const { unmount } = renderHook(() => useGitRefresh(true));
    await act(async () => {});

    expect(gitRefreshMocks.prefetchBranchPrData).toHaveBeenCalledWith(remoteProject);
    expect(gitRefreshMocks.refreshGitProject).toHaveBeenCalledWith(
      remoteProject,
      "initial",
      "full",
      expect.any(Object),
    );
    expect(bridgeMock.gitWatchProject).toHaveBeenCalledWith({
      projectId: remoteProject.id,
      projectLocation: remoteProject.location,
    });
    unmount();
  });

  it("keeps local Git work running when a paired host repeatedly reconnects", async () => {
    useAppStore.setState({ projects: [localProject, remoteProject] });
    useRemoteServersStore.setState({
      runtime: { "desktop-1": { status: "online", projects: [], threads: [] } },
    });
    const { unmount } = renderHook(() => useGitRefresh(true));
    await act(async () => {});
    const localRefresh = gitRefreshMocks.refreshGitProject.mock.calls.find(
      ([project]) => project.id === localProject.id,
    )!;
    bridgeMock.gitWatchProject.mockClear();
    bridgeMock.gitUnwatchProject.mockClear();
    gitRefreshMocks.refreshGitProject.mockClear();

    for (const status of ["connecting", "online", "offline", "online"] as const) {
      act(() => {
        useRemoteServersStore.setState({
          runtime: { "desktop-1": { status, projects: [], threads: [] } },
        });
      });
    }

    expect(localRefresh[3]?.isActive?.()).toBe(true);
    expect(bridgeMock.gitWatchProject).not.toHaveBeenCalledWith(
      expect.objectContaining({ projectId: localProject.id }),
    );
    expect(bridgeMock.gitUnwatchProject).not.toHaveBeenCalledWith({
      projectId: localProject.id,
    });
    expect(gitRefreshMocks.refreshGitProject).not.toHaveBeenCalledWith(
      localProject,
      "initial",
      "full",
      expect.anything(),
    );
    unmount();
    await act(async () => {});
  });

  it("starts an offline host when it recovers and fences its retired refresh", async () => {
    const { unmount } = renderHook(() => useGitRefresh(true));
    expect(bridgeMock.gitWatchProject).not.toHaveBeenCalled();
    const setStatus = (status: "online" | "offline") => {
      act(() => {
        useRemoteServersStore.setState({
          runtime: { "desktop-1": { status, projects: [], threads: [] } },
        });
      });
    };
    setStatus("online");
    await act(async () => {});
    const firstRefresh = gitRefreshMocks.refreshGitProject.mock.calls[0]!;
    expect(firstRefresh[3]?.isActive?.()).toBe(true);
    setStatus("offline");
    expect(firstRefresh[3]?.isActive?.()).toBe(false);
    setStatus("online");
    await act(async () => {});
    expect(firstRefresh[3]?.isActive?.()).toBe(false);
    expect(gitRefreshMocks.refreshGitProject).toHaveBeenCalledTimes(2);
    expect(gitRefreshMocks.refreshGitProject.mock.calls[1]![3]?.isActive?.()).toBe(true);
    unmount();
    await act(async () => {});
  });

  it("registers a project's worktrees only after its watch settles, on mount and on reconnect", async () => {
    const setStatus = (status: "online" | "connecting") => {
      act(() => {
        useRemoteServersStore.setState({
          runtime: { "desktop-1": { status, projects: [], threads: [] } },
        });
      });
    };
    setStatus("online");
    const log: string[] = [];
    let watch = Promise.withResolvers<void>();
    bridgeMock.gitWatchProject.mockImplementation(() => {
      log.push("watch");
      return watch.promise.then(() => {
        log.push("watched");
      });
    });
    gitRefreshMocks.syncWatchedWorktreeProjects.mockImplementation((projects) => {
      if (projects.some((project) => project.id === remoteProject.id)) log.push("worktrees");
    });
    gitRefreshMocks.cleanupGitRefreshProjects.mockImplementation((projectIds) => {
      if (!projectIds.has(remoteProject.id)) log.push("reset");
    });
    const { unmount } = renderHook(() => useGitRefresh(true));
    try {
      await act(async () => {});
      expect(log).toEqual(["watch"]);
      watch.resolve();
      await act(async () => {});
      expect(log).toEqual(["watch", "watched", "reset", "worktrees"]);

      log.length = 0;
      watch = Promise.withResolvers<void>();
      setStatus("connecting");
      setStatus("online");
      await act(async () => {});
      // A worktree-affecting change before the new watch settles stays local.
      act(() => {
        useAppStore.setState({ view: { kind: "home" } });
      });
      expect(log).toEqual(["reset", "watch"]);
      watch.resolve();
      await act(async () => {});
      expect(log).toEqual(["reset", "watch", "watched", "reset", "worktrees"]);
    } finally {
      watch.resolve();
      unmount();
      await act(async () => {});
      gitRefreshMocks.syncWatchedWorktreeProjects.mockReset();
      gitRefreshMocks.cleanupGitRefreshProjects.mockReset();
    }
  });

  it("never unwatches projects on a paired host it can no longer reach", async () => {
    useAppStore.setState({ projects: [localProject, remoteProject] });
    useRemoteServersStore.setState({
      runtime: { "desktop-1": { status: "online", projects: [], threads: [] } },
    });
    const { unmount } = renderHook(() => useGitRefresh(true));
    await act(async () => {});
    act(() => {
      useRemoteServersStore.setState({
        runtime: { "desktop-1": { status: "connecting", projects: [], threads: [] } },
      });
    });
    expect(bridgeMock.gitUnwatchProject).not.toHaveBeenCalled();

    unmount();
    expect(bridgeMock.gitUnwatchProject).toHaveBeenCalledExactlyOnceWith({
      projectId: localProject.id,
    });
    await act(async () => {});
  });

  it("still unwatches a reachable paired host's projects on teardown", async () => {
    useAppStore.setState({ projects: [localProject, remoteProject] });
    useRemoteServersStore.setState({
      runtime: { "desktop-1": { status: "error", projects: [], threads: [] } },
    });
    const { unmount } = renderHook(() => useGitRefresh(true));
    await act(async () => {});

    unmount();
    expect(bridgeMock.gitUnwatchProject).toHaveBeenCalledWith({ projectId: localProject.id });
    expect(bridgeMock.gitUnwatchProject).toHaveBeenCalledWith({ projectId: remoteProject.id });
    await act(async () => {});
  });

  it("bounds initial Git batches per host while another host remains usable", async () => {
    const projects = Array.from({ length: 8 }, (_, index) => ({
      ...localProject,
      id: `local-${index}`,
    }));
    useAppStore.setState({ projects: [...projects, remoteProject] });
    useRemoteServersStore.setState({
      runtime: { "desktop-1": { status: "online", projects: [], threads: [] } },
    });
    const firstRefresh = Promise.withResolvers<void>();
    gitRefreshMocks.refreshGitProject.mockImplementation((project) =>
      project.id === "local-0" ? firstRefresh.promise : Promise.resolve(),
    );
    const { unmount } = renderHook(() => useGitRefresh(true));
    try {
      await act(async () => {});
      expect(gitRefreshMocks.refreshGitProject.mock.calls.map(([project]) => project.id)).toEqual([
        "local-0",
        remoteProject.id,
      ]);
      firstRefresh.resolve();
      await act(async () => {});
      expect(gitRefreshMocks.refreshGitProject).toHaveBeenCalledTimes(9);
    } finally {
      firstRefresh.resolve();
      unmount();
      await act(async () => {});
      gitRefreshMocks.refreshGitProject.mockReset();
    }
  });
});

const localProject: Project = {
  id: "local-project",
  name: "Local project",
  location: { kind: "posix", path: "/local" },
  createdAt: "2026-08-10T00:00:00.000Z",
};

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return threadSchema.parse({
    id: "thread-1",
    projectId: localProject.id,
    title: "Thread",
    agentKind: "acp-generic:fixture",
    config: { model: "fixture" },
    status: "working",
    attention: "working",
    canResumeWithConfig: true,
    presentationMode: "gui",
    worktreePath: "/local/.poracode/worktrees/one",
    worktreeBranch: "poracode/one",
    createdAt: "2026-10-07T00:00:00Z",
    updatedAt: "2026-10-07T00:00:00Z",
    ...overrides,
  });
}

describe("useGitRefresh branch PR prefetch triggers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    bridgeMock.gitWatchProject.mockResolvedValue(undefined);
    bridgeMock.gitUnwatchProject.mockResolvedValue(undefined);
    bridgeMock.onSupervisorEvent.mockReturnValue(vi.fn());
    useRemoteServersStore.setState({ servers: [], runtime: {} });
    useAppStore.setState({ projects: [localProject], threads: [makeThread()] });
  });

  async function renderAndClearInitialPrefetch() {
    const hook = renderHook(() => useGitRefresh(true));
    await act(async () => {});
    expect(gitRefreshMocks.prefetchBranchPrData).toHaveBeenCalledWith(localProject);
    gitRefreshMocks.prefetchBranchPrData.mockClear();
    return hook;
  }

  it("does not re-prefetch for streamed thread updates that leave PR inputs unchanged", async () => {
    const { unmount } = await renderAndClearInitialPrefetch();

    act(() => {
      useAppStore.setState({
        threads: [makeThread({ title: "Renamed", updatedAt: "2026-10-07T00:00:05Z" })],
      });
    });
    act(() => {
      useAppStore.setState({ threads: [makeThread({ attention: "needs_approval" })] });
    });

    expect(gitRefreshMocks.prefetchBranchPrData).not.toHaveBeenCalled();
    unmount();
  });

  it("does not re-sync watched worktrees on volatile thread runtime ticks", async () => {
    const { unmount } = await renderAndClearInitialPrefetch();
    gitRefreshMocks.syncWatchedWorktreeProjects.mockClear();
    gitRefreshMocks.syncPendingPrRefreshProjects.mockClear();

    act(() => {
      useAppStore.setState({
        threads: [
          makeThread({
            attention: "needs_approval",
            slashCommands: [{ id: "review", label: "review", description: "Review" }],
          }),
        ],
      });
    });

    expect(gitRefreshMocks.syncWatchedWorktreeProjects).not.toHaveBeenCalled();
    expect(gitRefreshMocks.syncPendingPrRefreshProjects).not.toHaveBeenCalled();
    unmount();
  });

  it("re-prefetches when a worktree branch appears or a thread finishes its turn", async () => {
    const { unmount } = await renderAndClearInitialPrefetch();

    act(() => {
      useAppStore.setState({
        threads: [
          makeThread(),
          makeThread({
            id: "thread-2",
            worktreePath: "/local/.poracode/worktrees/two",
            worktreeBranch: "poracode/two",
          }),
        ],
      });
    });
    expect(gitRefreshMocks.prefetchBranchPrData).toHaveBeenCalledTimes(1);

    act(() => {
      useAppStore.setState({
        threads: [
          makeThread({ status: "inactive", attention: "none" }),
          makeThread({
            id: "thread-2",
            worktreePath: "/local/.poracode/worktrees/two",
            worktreeBranch: "poracode/two",
          }),
        ],
      });
    });
    expect(gitRefreshMocks.prefetchBranchPrData).toHaveBeenCalledTimes(2);
    unmount();
  });

  it("re-prefetches only the project whose thread changed", async () => {
    const otherProject: Project = {
      ...localProject,
      id: "other-project",
      location: { kind: "posix", path: "/other" },
    };
    const otherThread = makeThread({
      id: "thread-other",
      projectId: otherProject.id,
      worktreePath: "/other/.poracode/worktrees/one",
    });
    useAppStore.setState({
      projects: [localProject, otherProject],
      threads: [makeThread(), otherThread],
    });
    const { unmount } = renderHook(() => useGitRefresh(true));
    await act(async () => {});
    expect(gitRefreshMocks.prefetchBranchPrData).toHaveBeenCalledTimes(2);
    gitRefreshMocks.prefetchBranchPrData.mockClear();

    act(() => {
      useAppStore.setState({
        threads: [makeThread(), { ...otherThread, status: "inactive", attention: "none" }],
      });
    });

    expect(gitRefreshMocks.prefetchBranchPrData).toHaveBeenCalledTimes(1);
    expect(gitRefreshMocks.prefetchBranchPrData).toHaveBeenCalledWith(otherProject);
    unmount();
  });

  it.each([
    { gitOverlayOpen: true },
    { rightPanelSplit: { tab: "git", placement: "bottom" } },
    { bottomPanelDocks: { left: "git", right: null } },
    { mobileUtilityPage: "settings" },
  ] satisfies Partial<ReturnType<typeof usePanelStore.getState>>[])(
    "re-syncs worktree watches for Git review visibility changes %j",
    async (patch) => {
      usePanelStore.setState({
        gitOverlayOpen: false,
        mobileUtilityPage: "workspace",
        rightPanelSplit: null,
        bottomPanelDocks: { left: null, right: null },
      });
      const { unmount } = await renderAndClearInitialPrefetch();
      gitRefreshMocks.syncWatchedWorktreeProjects.mockClear();

      act(() => {
        usePanelStore.setState(patch);
      });

      expect(gitRefreshMocks.syncWatchedWorktreeProjects).toHaveBeenCalledExactlyOnceWith([
        localProject,
      ]);
      unmount();
    },
  );

  it("refreshes Files and open buffers without scheduling Git for ignored-file events", async () => {
    vi.useFakeTimers();
    const previous = useFileEditorStore.getState();
    const refreshOpenBuffers = vi.fn<() => Promise<void>>(async () => {});
    useFileEditorStore.setState({
      rootContext: {
        projectId: localProject.id,
        projectName: localProject.name,
        projectLocation: localProject.location,
        rootLabel: "Files",
      },
      refreshOpenBuffers,
    });
    const { unmount } = await renderAndClearInitialPrefetch();
    gitRefreshMocks.refreshGitProject.mockClear();
    const refreshToken = useFileEditorStore.getState().refreshToken;
    try {
      act(() =>
        bridgeMock.onSupervisorEvent.mock.calls[0]![0]({
          type: "project-tree-changed",
          projectId: localProject.id,
          gitChanged: false,
        }),
      );
      await act(() => vi.advanceTimersByTimeAsync(2_000));
      expect(gitRefreshMocks.refreshGitProject).not.toHaveBeenCalled();
      expect(useFileEditorStore.getState().refreshToken).toBe(refreshToken + 1);
      expect(refreshOpenBuffers).toHaveBeenCalledOnce();
    } finally {
      unmount();
      useFileEditorStore.setState(previous);
      vi.useRealTimers();
    }
  });

  it("keeps main edits local, unions changed worktrees, and widens for shared Git metadata", async () => {
    vi.useFakeTimers();
    gitRefreshMocks.getWatcherRefreshMode.mockReturnValue("status");
    const { unmount } = await renderAndClearInitialPrefetch();
    try {
      const listener = bridgeMock.onSupervisorEvent.mock.calls[0]![0];
      const main = { type: "project-tree-changed" as const, projectId: localProject.id };
      listener(main);
      await act(() => vi.advanceTimersByTimeAsync(250));
      expect(gitRefreshMocks.refreshGitProject.mock.lastCall?.[3]).toMatchObject({
        includeMainStatus: true,
        worktreePaths: [],
      });
      listener(main);
      listener({ ...main, worktreePath: "/changed" });
      await act(() => vi.advanceTimersByTimeAsync(1750));
      expect(gitRefreshMocks.refreshGitProject.mock.lastCall?.[3]).toMatchObject({
        includeMainStatus: true,
        worktreePaths: ["/changed"],
      });
      listener(main);
      listener({ type: "git-changed", projectId: localProject.id });
      await act(() => vi.advanceTimersByTimeAsync(250));
      expect(gitRefreshMocks.refreshGitProject.mock.lastCall?.[3]).toEqual({
        isActive: expect.any(Function),
      });
    } finally {
      unmount();
      vi.useRealTimers();
      gitRefreshMocks.getWatcherRefreshMode.mockReturnValue("full");
    }
  });

  it.each(["git-changed", "project-tree-changed"] as const)(
    "coalesces six scoped %s events without refreshing the main checkout",
    async (type) => {
      vi.useFakeTimers();
      gitRefreshMocks.getWatcherRefreshMode.mockReturnValue("status");
      const { unmount } = await renderAndClearInitialPrefetch();
      gitRefreshMocks.refreshGitProject.mockClear();
      try {
        const listener = bridgeMock.onSupervisorEvent.mock.calls[0]![0];
        act(() => {
          for (let index = 0; index < 6; index += 1) {
            listener({
              type,
              projectId: localProject.id,
              worktreePath: `/wt/${index}`,
            });
          }
        });
        await act(() => vi.advanceTimersByTimeAsync(249));
        expect(gitRefreshMocks.refreshGitProject).not.toHaveBeenCalled();
        await act(() => vi.advanceTimersByTimeAsync(1));
        expect(gitRefreshMocks.refreshGitProject).toHaveBeenCalledExactlyOnceWith(
          localProject,
          "watcher",
          "status",
          {
            isActive: expect.any(Function),
            includeMainStatus: false,
            worktreePaths: Array.from({ length: 6 }, (_, index) => `/wt/${index}`),
          },
        );
        await act(() => vi.advanceTimersByTimeAsync(1_750));
        expect(gitRefreshMocks.refreshGitProject).toHaveBeenCalledTimes(2);
        expect(gitRefreshMocks.refreshGitProject).toHaveBeenLastCalledWith(
          localProject,
          "watcher-details",
          "status",
          {
            isActive: expect.any(Function),
            includeMainStatus: false,
            worktreePaths: Array.from({ length: 6 }, (_, index) => `/wt/${index}`),
          },
        );
      } finally {
        unmount();
        vi.useRealTimers();
        gitRefreshMocks.getWatcherRefreshMode.mockReturnValue("full");
      }
    },
  );
});

describe("useGitRefresh background fetch capacity", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    bridgeMock.gitFetch.mockReset().mockResolvedValue(undefined);
    bridgeMock.gitWatchProject.mockResolvedValue(undefined);
    bridgeMock.gitUnwatchProject.mockResolvedValue(undefined);
    bridgeMock.onSupervisorEvent.mockReturnValue(vi.fn());
    useRemoteServersStore.setState({ servers: [], runtime: {} });
    useAppStore.setState({
      projects: Array.from({ length: 8 }, (_, index) => ({
        ...localProject,
        id: `project-${index}`,
        location: { kind: "posix", path: `/repo-${index}` },
      })),
      threads: [],
      view: { kind: "home" },
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("uses the watch after successful fetches and retains recovery for watch or fetch failures", async () => {
    gitRefreshMocks.ownsGitProjectWatches.mockReturnValue(true);
    bridgeMock.gitWatchProject.mockRejectedValueOnce(new Error("unavailable"));
    bridgeMock.gitFetch
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("offline"));
    const { unmount } = renderHook(() => useGitRefresh(true));
    try {
      await act(() => vi.advanceTimersByTimeAsync(5_000));
      const fetches = gitRefreshMocks.refreshGitProject.mock.calls.filter(
        (call) => call[1] === "fetch",
      );
      expect(fetches.map((call) => call[3]?.statusWatched)).toEqual([
        false,
        false,
        true,
        true,
        true,
        true,
        true,
        true,
      ]);
    } finally {
      unmount();
    }
  });

  it("does not fetch on focus, connectivity, navigation, watcher activity or idle time", async () => {
    const { unmount } = renderHook(() => useGitRefresh(true));
    try {
      await act(() => vi.advanceTimersByTimeAsync(5_000));
      expect(bridgeMock.gitFetch).toHaveBeenCalledTimes(8);
      bridgeMock.gitFetch.mockClear();
      await act(() => vi.advanceTimersByTimeAsync(60 * 60_000));
      await act(async () => {
        bridgeMock.onSupervisorEvent.mock.calls[0]![0]({
          type: "git-changed",
          projectId: "project-0",
        });
        useAppStore.setState({ view: { kind: "draft", projectId: "project-2" } });
        usePanelStore.setState({
          gitOverlayOpen: true,
          gitReviewContext: { projectId: "project-3" },
        });
        window.dispatchEvent(new Event("online"));
        window.dispatchEvent(new Event("focus"));
        document.dispatchEvent(new Event("visibilitychange"));
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(bridgeMock.gitFetch).not.toHaveBeenCalled();
    } finally {
      unmount();
      usePanelStore.setState({ gitOverlayOpen: false, gitReviewContext: null });
    }
  });

  it("limits long fetches and avoids duplicating waiting projects on repeated events", async () => {
    const firstFetch = Promise.withResolvers<void>();
    bridgeMock.gitFetch.mockReturnValueOnce(firstFetch.promise);
    const { unmount } = renderHook(() => useGitRefresh(true));
    try {
      await act(() => vi.advanceTimersByTimeAsync(5_000));
      expect(bridgeMock.gitFetch).toHaveBeenCalledOnce();
      await act(() => vi.advanceTimersByTimeAsync(10 * 60_000));
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("online"));
      expect(bridgeMock.gitFetch).toHaveBeenCalledOnce();
      firstFetch.reject(new Error("origin unreachable"));
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(bridgeMock.gitFetch).toHaveBeenCalledTimes(8);
    } finally {
      firstFetch.resolve();
      unmount();
      await act(() => vi.advanceTimersByTimeAsync(0));
    }
  });

  it("syncs only local origin and leaves paired host updates to its subscription", async () => {
    useRemoteServersStore.setState({
      servers: [
        {
          desktopId: "desktop-1",
          label: "Remote",
          endpoint: "http://127.0.0.1:61234",
          accessToken: "token",
          scopes: [],
        },
      ],
      runtime: { "desktop-1": { status: "online", projects: [], threads: [] } },
    });
    useAppStore.setState({
      projects: [remoteProject, localProject],
      view: { kind: "draft", projectId: localProject.id },
    });
    const { unmount } = renderHook(() => useGitRefresh(true));
    try {
      await act(() => vi.advanceTimersByTimeAsync(5_000));
      for (const status of ["offline", "online"] as const) {
        await act(async () => {
          useRemoteServersStore.setState({
            runtime: { "desktop-1": { status, projects: [], threads: [] } },
          });
        });
      }
      expect(bridgeMock.gitFetch).toHaveBeenCalledExactlyOnceWith({
        projectLocation: localProject.location,
        remote: "origin",
        prune: true,
      });
    } finally {
      unmount();
    }
  });

  it("shares capacity across effect replacements and skips obsolete queued projects", async () => {
    const firstFetch = Promise.withResolvers<void>();
    bridgeMock.gitFetch.mockReturnValueOnce(firstFetch.promise);
    const { unmount } = renderHook(() => useGitRefresh(true));
    try {
      await act(() => vi.advanceTimersByTimeAsync(5_000));
      expect(bridgeMock.gitFetch).toHaveBeenCalledOnce();
      act(() => {
        useAppStore.setState({ projects: [localProject] });
      });
      await act(() => vi.advanceTimersByTimeAsync(5_000));
      expect(bridgeMock.gitFetch).toHaveBeenCalledOnce();
      firstFetch.resolve();
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(bridgeMock.gitFetch).toHaveBeenCalledTimes(2);
      expect(bridgeMock.gitFetch).toHaveBeenLastCalledWith({
        projectLocation: localProject.location,
        remote: "origin",
        prune: true,
      });
      expect(gitRefreshMocks.refreshGitProject).not.toHaveBeenCalledWith(
        expect.objectContaining({ id: "project-0" }),
        "fetch",
        "full",
        expect.anything(),
      );
    } finally {
      firstFetch.resolve();
      unmount();
      await act(() => vi.advanceTimersByTimeAsync(0));
    }
  });
});
