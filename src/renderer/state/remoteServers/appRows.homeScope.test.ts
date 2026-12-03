import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GitStatusResult, Project, Thread } from "@/shared/contracts";
import { PORACODE_CLIENT_RUNTIME_VERSION } from "@/shared/clientRuntime";
import type { PoracodeBridge } from "@/shared/ipc";
import { HOME_PROJECT_ID, HOME_PROJECT_NAME } from "@/shared/homeScope";
import {
  installBrowserClientRuntime,
  installClientRuntime,
  resetClientRuntimeForTest,
} from "@/renderer/clientRuntime";
import { useAppStore } from "../appStore";
import { useGitStore } from "../gitStore";
import { useSharedSettings } from "../sharedSettingsStore";
import { useWorkspaceStore } from "../workspaceStore";
import { useRemoteServersStore, __resetRemoteServersStoreForTest } from "../remoteServersStore";
import { remoteProjectId } from "../remoteProjection";
import { syncRemoteAppRows } from "./appRows";

const gitRefresh = vi.hoisted(() => ({
  refreshGitProject: vi.fn<
    (project: { id: string }, reason: string, mode: string) => Promise<void>
  >(async () => {}),
}));
vi.mock("../gitRefresh", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../gitRefresh")>()),
  refreshGitProject: gitRefresh.refreshGitProject,
}));

const createdAt = "2026-01-01T00:00:00.000Z";
const home: Project = {
  id: HOME_PROJECT_ID,
  name: HOME_PROJECT_NAME,
  location: { kind: "windows", path: "C:\\Users\\me" },
  disabled: true,
  createdAt,
};
const repo: Project = {
  id: "p1",
  name: "Repo",
  location: { kind: "windows", path: "C:\\repo" },
  createdAt,
};
const secondRepo: Project = {
  id: "p2",
  name: "Second Repo",
  location: { kind: "windows", path: "C:\\repo-2" },
  createdAt,
};
function status(url: string): GitStatusResult {
  return {
    isRepo: true,
    branch: "main",
    tracking: "origin/main",
    hasRemote: true,
    remoteInfo: { url, platform: "github", owner: "acme", repo: "repo" },
    ahead: 0,
    behind: 0,
    staged: [],
    unstaged: [],
    totalInsertions: 0,
    totalDeletions: 0,
  };
}
const appId = (projectId: string) => remoteProjectId("d1", projectId);
const homeChat: Thread = {
  id: "t1",
  projectId: HOME_PROJECT_ID,
  title: "Plan a trip",
  agentKind: "test-agent",
  config: { model: "default" },
  status: "idle",
  attention: "none",
  canResumeWithConfig: false,
  archived: false,
  done: false,
  starred: false,
  createdAt,
  updatedAt: createdAt,
};

describe("browser client Home mirror", () => {
  beforeEach(() => {
    localStorage.clear();
    __resetRemoteServersStoreForTest();
    installBrowserClientRuntime({} as PoracodeBridge);
    useRemoteServersStore.setState({
      servers: [],
      runtime: { d1: { status: "online" } },
      projectWorkspaceIds: {},
      projectNameOverrides: {},
      excludedProjectIds: {},
      lastKnownProjects: {},
    } as never);
    useAppStore.setState({ projects: [], threads: [], view: { kind: "home" } });
    useGitStore.setState({ statuses: {} });
    useSharedSettings.setState({ workspaces: [] } as never);
    useWorkspaceStore.setState({ activeWorkspaceId: null });
    gitRefresh.refreshGitProject.mockClear();
  });

  afterEach(() => {
    __resetRemoteServersStoreForTest();
    resetClientRuntimeForTest();
    vi.restoreAllMocks();
  });

  it("mirrors the host's Home chats without running Git in the host's home folder", () => {
    syncRemoteAppRows("d1", [home, repo], [homeChat]);

    const homeRowId = remoteProjectId("d1", HOME_PROJECT_ID);
    expect(useAppStore.getState().projects.map((project) => project.id)).toContain(homeRowId);
    expect(useAppStore.getState().threads.map((thread) => thread.projectId)).toEqual([homeRowId]);
    expect(gitRefresh.refreshGitProject.mock.calls.map(([project]) => project.id)).toEqual([
      remoteProjectId("d1", "p1"),
    ]);
  });

  it("mirrors the host's Home on the desktop client too, unfiled and without Git", () => {
    resetClientRuntimeForTest();
    installClientRuntime({
      version: PORACODE_CLIENT_RUNTIME_VERSION,
      host: "electron",
      surface: "adaptive",
      transport: "electron-backend-host",
      capabilities: {
        localBackend: true,
        manageRemoteEnvironments: true,
        nativeAppUpdates: true,
        nativeBrowserWebContents: true,
        nativeShell: true,
        nativeSsh: true,
        osNotifications: true,
      },
      procedures: {} as never,
      native: {} as never,
    });
    useSharedSettings.setState({
      workspaces: [{ id: "w1", name: "Work", createdAt, icon: "briefcase" }],
    } as never);
    useWorkspaceStore.setState({ activeWorkspaceId: "w1" });

    syncRemoteAppRows("d1", [home, repo], [homeChat]);

    const homeRowId = remoteProjectId("d1", HOME_PROJECT_ID);
    const byId = new Map(useAppStore.getState().projects.map((project) => [project.id, project]));
    expect(byId.get(homeRowId)).toBeDefined();
    expect(byId.get(homeRowId)?.workspaceId).toBeUndefined();
    expect(useAppStore.getState().threads.map((thread) => thread.projectId)).toEqual([homeRowId]);
    expect(gitRefresh.refreshGitProject.mock.calls.map(([project]) => project.id)).toEqual([
      remoteProjectId("d1", "p1"),
    ]);
  });

  it("leaves the mirrored Home unfiled while other mirrored projects join the active workspace", () => {
    useSharedSettings.setState({
      workspaces: [{ id: "w1", name: "Work", createdAt, icon: "briefcase" }],
    } as never);
    useWorkspaceStore.setState({ activeWorkspaceId: "w1" });

    syncRemoteAppRows("d1", [home, repo], [homeChat]);

    const byId = new Map(useAppStore.getState().projects.map((project) => [project.id, project]));
    const homeRowId = remoteProjectId("d1", HOME_PROJECT_ID);
    expect(byId.get(homeRowId)).toBeDefined();
    expect(byId.get(homeRowId)?.workspaceId).toBeUndefined();
    expect(byId.get(remoteProjectId("d1", "p1"))?.workspaceId).toBe("w1");
    expect(useRemoteServersStore.getState().projectWorkspaceIds.d1).toEqual({ p1: "w1" });
  });

  it("refreshes every inactive project whose cached origin is still a raw SSH alias", () => {
    useGitStore.setState({
      statuses: {
        [appId(repo.id)]: status("git@gh-personal:acme/repo.git"),
        [appId(secondRepo.id)]: status("git@gitlab-work:acme/repo.git"),
      },
    });

    syncRemoteAppRows("d1", [home, repo, secondRepo], [homeChat]);

    expect(
      gitRefresh.refreshGitProject.mock.calls.map(([project, reason, mode]) => [
        project.id,
        reason,
        mode,
      ]),
    ).toEqual([
      [appId(repo.id), "poll", "status"],
      [appId(secondRepo.id), "poll", "status"],
    ]);
  });

  it("refreshes a project with no cached status fully and skips confirmed or originless caches", () => {
    useGitStore.setState({
      statuses: {
        [appId(repo.id)]: status("https://github.com/acme/repo.git"),
        [appId(secondRepo.id)]: { ...status("https://github.com/acme/repo.git"), remoteInfo: null },
      },
    });

    syncRemoteAppRows("d1", [home, repo, secondRepo], [homeChat]);
    expect(gitRefresh.refreshGitProject).not.toHaveBeenCalled();

    useGitStore.setState({ statuses: {} });
    syncRemoteAppRows("d1", [home, secondRepo], [homeChat]);
    expect(
      gitRefresh.refreshGitProject.mock.calls.map(([project, , mode]) => [project.id, mode]),
    ).toEqual([[appId(secondRepo.id), "full"]]);
  });

  it("does not refresh cached origins while the paired host is offline", () => {
    useRemoteServersStore.setState({
      runtime: { d1: { status: "offline" } },
    } as never);
    useGitStore.setState({
      statuses: { [appId(repo.id)]: status("git@gh-personal:acme/repo.git") },
    });

    syncRemoteAppRows("d1", [home, repo], [homeChat]);

    expect(gitRefresh.refreshGitProject).not.toHaveBeenCalled();
  });

  it("stops retrying a project after its host-confirmed origin arrives", () => {
    useGitStore.setState({
      statuses: { [appId(repo.id)]: status("git@github.com-work:acme/repo.git") },
    });
    syncRemoteAppRows("d1", [home, repo], [homeChat]);
    expect(gitRefresh.refreshGitProject).toHaveBeenCalledTimes(1);

    useGitStore.setState({
      statuses: { [appId(repo.id)]: status("https://github.com/acme/repo.git") },
    });
    syncRemoteAppRows("d1", [home, repo], [homeChat]);
    expect(gitRefresh.refreshGitProject).toHaveBeenCalledTimes(1);
  });
});
