import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { HOME_PROJECT_ID, HOME_PROJECT_NAME } from "@/shared/homeScope";
import { useAppStore } from "@/renderer/state/appStore";
import { remoteProjectId, remoteThreadId } from "@/renderer/state/remoteProjection";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { useWorkspaceStore } from "@/renderer/state/workspaceStore";
import type { Project, Thread } from "@/shared/contracts";
import { useThreadMentionItems } from "./useThreadMentionItems";

function makeThread(overrides: Partial<Thread> & { id: string }): Thread {
  const now = "2026-08-29T12:00:00.000Z";
  return {
    projectId: "project-1",
    title: `Thread ${overrides.id}`,
    agentKind: "claude",
    config: { model: "model-1" },
    status: "idle",
    attention: "none",
    canResumeWithConfig: false,
    archived: false,
    done: false,
    starred: false,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeProject(id: string): Project {
  return {
    id,
    name: `Project ${id}`,
    location: { kind: "windows", path: `C:\\${id}` },
    createdAt: "2026-08-01T00:00:00.000Z",
  };
}

describe("useThreadMentionItems", () => {
  beforeEach(() => {
    useSharedSettings.setState({
      workspaces: [],
      disabledBuiltInMcpServers: {},
      disabledBuiltInMcpTools: {},
    });
    useWorkspaceStore.getState().setActiveWorkspaceId(null);
    useRemoteServersStore.setState({ servers: [] });
    useAppStore.setState({
      projects: [makeProject("project-1"), makeProject("project-2")],
      threads: [],
      pendingSteerByThreadId: {},
    });
  });

  it("does not re-render on unrelated store commits", () => {
    useAppStore.setState({
      threads: [makeThread({ id: "a", updatedAt: "2026-08-29T12:00:00.000Z" })],
    });
    let renders = 0;
    const hook = renderHook(() => {
      renders += 1;
      return useThreadMentionItems({ kind: "project", projectId: "project-1" });
    });
    expect(hook.result.current).toHaveLength(1);
    const rendersAfterMount = renders;

    // A commit in an unrelated slice must not re-run the consumer: the hook
    // subscribes to stable refs (threads/projects), not a derived array.
    act(() => {
      useAppStore.setState({
        pendingSteerByThreadId: { other: { id: "s", prompt: "p", stagedAt: 1 } },
      });
    });
    expect(renders).toBe(rendersAfterMount);

    // Volatile runtime transitions on background threads (status, attention,
    // turn timing, slashCommands, sessionConfigOptions, usage) must NOT
    // re-render the active composer's mention list.
    act(() => {
      useAppStore.getState().updateThreadRuntime("a", {
        status: "idle",
        attention: "none",
        canResumeWithConfig: true,
        slashCommands: [{ id: "review", label: "review", description: "Review" }],
      });
    });
    expect(renders).toBe(rendersAfterMount);

    // A real thread change still re-renders with fresh content.
    act(() => {
      useAppStore.setState({
        threads: [
          makeThread({ id: "a", updatedAt: "2026-08-29T12:00:00.000Z" }),
          makeThread({ id: "b", updatedAt: "2026-08-29T13:00:00.000Z" }),
        ],
      });
    });
    expect(hook.result.current.map((item) => item.threadId)).toEqual(["b", "a"]);
    expect(renders).toBeGreaterThan(rendersAfterMount);
    hook.unmount();
  });

  it("drops archived suffixes and picks up changes made while tools are disabled", () => {
    const a = makeThread({ id: "a" });
    const b = makeThread({ id: "b" });
    useAppStore.setState({ threads: [a, b] });
    const hook = renderHook(
      (enabled: boolean) =>
        useThreadMentionItems({ kind: "project", projectId: "project-1" }, undefined, enabled),
      { initialProps: true },
    );
    expect(hook.result.current).toHaveLength(2);
    act(() => {
      useAppStore.setState({ threads: [a, { ...b, archived: true }] });
    });
    expect(hook.result.current.map((item) => item.threadId)).toEqual(["a"]);
    hook.rerender(false);
    act(() => {
      useAppStore.setState({ threads: [{ ...a, title: "Updated" }, b] });
    });
    expect(hook.result.current).toEqual([]);
    hook.rerender(true);
    expect(hook.result.current.map((item) => item.title).sort()).toEqual(["Thread b", "Updated"]);
    hook.unmount();
  });

  it("orders by recency, caps nothing at the hook level, and excludes archived/current threads", () => {
    useAppStore.setState({
      threads: [
        makeThread({ id: "old", updatedAt: "2026-08-01T00:00:00.000Z" }),
        makeThread({ id: "archived", archived: true, updatedAt: "2026-08-29T00:00:00.000Z" }),
        makeThread({ id: "new", updatedAt: "2026-08-29T23:00:00.000Z" }),
        makeThread({ id: "other-project", projectId: "project-2" }),
      ],
    });

    const hook = renderHook(() =>
      useThreadMentionItems({ kind: "project", projectId: "project-1" }, "new"),
    );

    expect(hook.result.current.map((item) => item.threadId)).toEqual(["old", "other-project"]);
    expect(hook.result.current[0]?.projectName).toBeUndefined();
    expect(hook.result.current[1]?.projectName).toBe("Project project-2");
    hook.unmount();
  });

  it("deprioritizes Home threads partitioned into another workspace in project scope", () => {
    useSharedSettings.setState({
      workspaces: [
        {
          id: "ws-active",
          name: "Active",
          icon: "briefcase",
          createdAt: "2026-08-01T00:00:00.000Z",
        },
        { id: "ws-other", name: "Other", icon: "rocket", createdAt: "2026-08-01T00:00:00.000Z" },
      ],
    });
    useWorkspaceStore.getState().setActiveWorkspaceId("ws-active");
    useAppStore.setState({
      projects: [makeProject(HOME_PROJECT_ID)],
      threads: [
        makeThread({ id: "home-visible", projectId: HOME_PROJECT_ID }),
        makeThread({ id: "home-other", projectId: HOME_PROJECT_ID, workspaceId: "ws-other" }),
      ],
    });

    const hook = renderHook(() =>
      useThreadMentionItems({ kind: "project", projectId: HOME_PROJECT_ID }),
    );

    expect(hook.result.current.map((item) => item.threadId)).toEqual([
      "home-visible",
      "home-other",
    ]);
    expect(hook.result.current.every((item) => item.projectName === undefined)).toBe(true);
    hook.unmount();
  });

  it.each(["project", "workspace"] as const)(
    "includes other workspaces after local matches in %s scope and updates workspace priority",
    (kind) => {
      useSharedSettings.setState({
        workspaces: [
          { id: "ws-active", name: "Active", icon: "briefcase", createdAt: "2026-08-01" },
          { id: "ws-other", name: "Other", icon: "rocket", createdAt: "2026-08-01" },
        ],
      });
      useWorkspaceStore.getState().setActiveWorkspaceId("ws-active");
      useAppStore.setState({
        projects: [
          { ...makeProject("project-1"), workspaceId: "ws-active" },
          { ...makeProject("project-2"), workspaceId: "ws-active" },
          { ...makeProject("project-3"), workspaceId: "ws-other" },
          makeProject(HOME_PROJECT_ID),
        ],
        threads: [
          makeThread({ id: "same-project", updatedAt: "2026-08-01" }),
          makeThread({ id: "same-workspace", projectId: "project-2", updatedAt: "2026-08-02" }),
          makeThread({
            id: "other-workspace",
            projectId: "project-3",
            worktreePath: "/worktrees/other",
            worktreeBranch: "feature/other",
            updatedAt: "2026-08-30",
          }),
          makeThread({
            id: "home-other-workspace",
            projectId: HOME_PROJECT_ID,
            workspaceId: "ws-other",
            updatedAt: "2026-08-31",
          }),
          makeThread({ id: "archived-other", projectId: "project-3", archived: true }),
          makeThread({ id: "orphan", projectId: "missing-project" }),
        ],
      });
      const hook = renderHook(() =>
        useThreadMentionItems(kind === "project" ? { kind, projectId: "project-1" } : { kind }),
      );
      expect(hook.result.current.map((item) => item.threadId)).toEqual([
        ...(kind === "project"
          ? ["same-project", "same-workspace"]
          : ["same-workspace", "same-project"]),
        "other-workspace",
        "home-other-workspace",
      ]);
      expect(hook.result.current.find((item) => item.threadId === "other-workspace")).toMatchObject(
        {
          projectName: "Project project-3",
          worktreeName: "feature/other",
        },
      );

      act(() => useWorkspaceStore.getState().setActiveWorkspaceId("ws-other"));
      expect(hook.result.current.map((item) => item.threadId)).toEqual([
        ...(kind === "project" ? ["same-project"] : []),
        "other-workspace",
        "home-other-workspace",
        "same-workspace",
        ...(kind === "workspace" ? ["same-project"] : []),
      ]);
      act(() => {
        useAppStore.setState((state) => ({
          projects: state.projects.map((project) =>
            project.id === "project-3" ? { ...project, name: "Renamed project" } : project,
          ),
        }));
      });
      expect(
        hook.result.current.find((item) => item.threadId === "other-workspace")?.projectName,
      ).toBe("Renamed project");
      hook.unmount();
    },
  );

  it("offers no mentions when the app-controls server or its read_thread tool is disabled", () => {
    useAppStore.setState({
      threads: [makeThread({ id: "a" })],
    });

    const serverDisabled = renderHook(() =>
      useThreadMentionItems({ kind: "project", projectId: "project-1" }),
    );
    expect(serverDisabled.result.current).toHaveLength(1);
    serverDisabled.unmount();

    act(() => {
      useSharedSettings.setState({ disabledBuiltInMcpServers: { "app-controls": true } });
    });
    const hidden = renderHook(() =>
      useThreadMentionItems({ kind: "project", projectId: "project-1" }),
    );
    expect(hidden.result.current).toHaveLength(0);
    hidden.unmount();

    act(() => {
      useSharedSettings.setState({
        disabledBuiltInMcpServers: {},
        disabledBuiltInMcpTools: { "app-controls": ["read_thread"] },
      });
    });
    const toolDisabled = renderHook(() =>
      useThreadMentionItems({ kind: "project", projectId: "project-1" }),
    );
    expect(toolDisabled.result.current).toHaveLength(0);
    toolDisabled.unmount();
  });

  it("uses live-session tool availability instead of changed global settings", () => {
    useAppStore.setState({ threads: [makeThread({ id: "a" })] });
    useSharedSettings.setState({ disabledBuiltInMcpServers: { "app-controls": true } });

    const launchedWithTool = renderHook(() =>
      useThreadMentionItems({ kind: "project", projectId: "project-1" }, undefined, true),
    );
    expect(launchedWithTool.result.current).toHaveLength(1);
    launchedWithTool.unmount();

    useSharedSettings.setState({ disabledBuiltInMcpServers: {} });
    const launchedWithoutTool = renderHook(() =>
      useThreadMentionItems({ kind: "project", projectId: "project-1" }, undefined, false),
    );
    expect(launchedWithoutTool.result.current).toHaveLength(0);
    launchedWithoutTool.unmount();
  });

  it("prioritizes worktree threads over non-worktree threads and resolves full worktree name", () => {
    useAppStore.setState({
      threads: [
        makeThread({
          id: "main-recent",
          updatedAt: "2026-08-29T20:00:00.000Z",
        }),
        makeThread({
          id: "worktree-older",
          worktreePath: "C:\\worktrees\\feature-gpu",
          worktreeBranch: "feature/gpu-support",
          updatedAt: "2026-08-29T10:00:00.000Z",
        }),
        makeThread({
          id: "worktree-newer",
          worktreePath: "C:\\worktrees\\feature-audio",
          worktreeBranch: "feature/audio-driver",
          updatedAt: "2026-08-29T15:00:00.000Z",
        }),
      ],
    });

    const hook = renderHook(() =>
      useThreadMentionItems({ kind: "project", projectId: "project-1" }),
    );

    expect(hook.result.current.map((item) => item.threadId)).toEqual([
      "worktree-newer",
      "worktree-older",
      "main-recent",
    ]);
    expect(hook.result.current[0]?.worktreeName).toBe("feature/audio-driver");
    expect(hook.result.current[1]?.worktreeName).toBe("feature/gpu-support");
    expect(hook.result.current[2]?.worktreeName).toBeUndefined();
    hook.unmount();
  });

  it("falls back to the worktree folder name for threads without a recorded branch", () => {
    useAppStore.setState({
      threads: [
        makeThread({
          id: "branchless-worktree",
          worktreePath: "C:\\worktrees\\feature-gpu",
          updatedAt: "2026-08-29T10:00:00.000Z",
        }),
      ],
    });

    const hook = renderHook(() =>
      useThreadMentionItems({ kind: "project", projectId: "project-1" }),
    );

    expect(hook.result.current).toHaveLength(1);
    expect(hook.result.current[0]?.worktreeName).toBe("feature-gpu");
    hook.unmount();
  });

  it("prioritizes current worktree threads first when currentWorktreePath is provided", () => {
    useAppStore.setState({
      threads: [
        makeThread({
          id: "main-thread",
          updatedAt: "2026-08-29T20:00:00.000Z",
        }),
        makeThread({
          id: "other-worktree",
          worktreePath: "C:\\worktrees\\other-branch",
          worktreeBranch: "feature/other",
          updatedAt: "2026-08-29T18:00:00.000Z",
        }),
        makeThread({
          id: "current-worktree",
          worktreePath: "C:\\worktrees\\my-current-worktree",
          worktreeBranch: "feature/my-worktree",
          updatedAt: "2026-08-29T10:00:00.000Z",
        }),
      ],
    });

    const hook = renderHook(() =>
      useThreadMentionItems({
        kind: "project",
        projectId: "project-1",
        currentWorktreePath: "C:/worktrees/my-current-worktree",
      }),
    );

    expect(hook.result.current.map((item) => item.threadId)).toEqual([
      "current-worktree",
      "other-worktree",
      "main-thread",
    ]);
    hook.unmount();
  });

  it("treats remote environment mirrors of Home and grouped projects as same-scope and labels their environment", () => {
    useRemoteServersStore.setState({
      servers: [
        {
          connectionId: "env-mac",
          desktopId: "desktop-mac",
          label: "Poracode on MacBook",
          endpoint: "http://127.0.0.1:4100/api/environments/mac/proxy",
          accessToken: "token-1",
          scopes: ["session:read"],
          transport: {
            kind: "environment",
            environmentId: "mac",
            managedHostDesktopId: "local-host",
            childDesktopId: "desktop-mac",
          },
        },
      ],
    });
    const remoteHomeId = remoteProjectId("env-mac", HOME_PROJECT_ID);
    const remoteProject1Id = remoteProjectId("env-mac", "mac-p1");
    useAppStore.setState({
      projects: [
        { ...makeProject(HOME_PROJECT_ID), name: HOME_PROJECT_NAME },
        {
          id: remoteHomeId,
          name: HOME_PROJECT_NAME,
          remoteServerId: "env-mac",
          remoteId: HOME_PROJECT_ID,
          location: { kind: "posix", path: "/Users/me", remoteServerId: "env-mac" },
          createdAt: "2026-08-01T00:00:00.000Z",
        },
        makeProject("project-1"),
        {
          id: remoteProject1Id,
          name: "Project project-1",
          remoteServerId: "env-mac",
          remoteId: "mac-p1",
          location: { kind: "posix", path: "/Users/me/project-1", remoteServerId: "env-mac" },
          createdAt: "2026-08-01T00:00:00.000Z",
        },
      ],
      threads: [
        makeThread({
          id: "local-home-older",
          projectId: HOME_PROJECT_ID,
          title: "Improve stuck Apocalypse Warlock build now",
          updatedAt: "2026-08-26T12:00:00.000Z",
        }),
        makeThread({
          id: remoteThreadId("env-mac", "lume-5001"),
          remoteServerId: "env-mac",
          remoteId: "lume-5001",
          projectId: remoteHomeId,
          title: "PR #5001: Prepare macOS Lume certification",
          updatedAt: "2026-08-29T12:00:00.000Z",
        }),
        makeThread({
          id: remoteThreadId("env-mac", "mac-repo-thread"),
          remoteServerId: "env-mac",
          remoteId: "mac-repo-thread",
          projectId: remoteProject1Id,
          title: "Remote repo check",
          updatedAt: "2026-08-29T13:00:00.000Z",
        }),
      ],
    });

    let renders = 0;
    const homeHook = renderHook(() => {
      renders += 1;
      return useThreadMentionItems({ kind: "project", projectId: HOME_PROJECT_ID });
    });

    expect(homeHook.result.current).toEqual([
      {
        threadId: remoteThreadId("env-mac", "lume-5001"),
        title: "PR #5001: Prepare macOS Lume certification",
        updatedAt: "2026-08-29T12:00:00.000Z",
        environmentName: "MacBook",
      },
      {
        threadId: "local-home-older",
        title: "Improve stuck Apocalypse Warlock build now",
        updatedAt: "2026-08-26T12:00:00.000Z",
      },
      {
        threadId: remoteThreadId("env-mac", "mac-repo-thread"),
        title: "Remote repo check",
        updatedAt: "2026-08-29T13:00:00.000Z",
        projectName: "Project project-1",
        environmentName: "MacBook",
      },
    ]);

    // Token rotation on the remote server record must not re-render consumers.
    const rendersAfterMount = renders;
    act(() => {
      useRemoteServersStore.setState((state) => ({
        servers: state.servers.map((server) => ({ ...server, accessToken: "rotated-token" })),
      }));
    });
    expect(renders).toBe(rendersAfterMount);
    homeHook.unmount();

    const projectHook = renderHook(() =>
      useThreadMentionItems({ kind: "project", projectId: "project-1" }),
    );
    expect(projectHook.result.current[0]).toEqual({
      threadId: remoteThreadId("env-mac", "mac-repo-thread"),
      title: "Remote repo check",
      updatedAt: "2026-08-29T13:00:00.000Z",
      environmentName: "MacBook",
    });
    expect(projectHook.result.current[1]).toMatchObject({
      threadId: remoteThreadId("env-mac", "lume-5001"),
      projectName: HOME_PROJECT_NAME,
      environmentName: "MacBook",
    });
    projectHook.unmount();
  });

  it("does not let local desktop MCP settings hide mentions in a remote environment draft", () => {
    const remoteProject = remoteProjectId("env-mac", "p1");
    useSharedSettings.setState({ disabledBuiltInMcpServers: { "app-controls": true } });
    useAppStore.setState({
      projects: [
        makeProject("project-1"),
        {
          id: remoteProject,
          name: "Remote Project",
          remoteServerId: "env-mac",
          remoteId: "p1",
          location: { kind: "posix", path: "/repo", remoteServerId: "env-mac" },
          createdAt: "2026-08-01T00:00:00.000Z",
        },
      ],
      threads: [makeThread({ id: "local-1" })],
    });

    const remoteDraft = renderHook(() =>
      useThreadMentionItems({ kind: "project", projectId: remoteProject }),
    );
    expect(remoteDraft.result.current).toHaveLength(1);
    remoteDraft.unmount();

    const remoteHomeDraft = renderHook(() =>
      useThreadMentionItems({
        kind: "workspace",
        projectId: remoteProjectId("env-mac", HOME_PROJECT_ID),
      }),
    );
    expect(remoteHomeDraft.result.current).toHaveLength(1);
    remoteHomeDraft.unmount();

    const localHomeDraft = renderHook(() =>
      useThreadMentionItems({ kind: "workspace", projectId: HOME_PROJECT_ID }),
    );
    expect(localHomeDraft.result.current).toHaveLength(0);
    localHomeDraft.unmount();

    const remoteDisabledLive = renderHook(() =>
      useThreadMentionItems({ kind: "project", projectId: remoteProject }, undefined, false),
    );
    expect(remoteDisabledLive.result.current).toHaveLength(0);
    remoteDisabledLive.unmount();
  });
});
