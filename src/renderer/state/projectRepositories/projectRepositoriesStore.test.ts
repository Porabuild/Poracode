import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectRepositories } from "@/shared/contracts";
import { RemoteClientError } from "@/shared/remote/clientErrors";
import { useAppStore } from "@/renderer/state/appStore";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import {
  testRepositories,
  testRepository,
  workspaceProject,
} from "@/renderer/testUtils/repositories";

const list = vi.hoisted(() => vi.fn<(payload: unknown) => Promise<ProjectRepositories>>());
const update = vi.hoisted(() => vi.fn<(payload: unknown) => Promise<ProjectRepositories>>());
const managed = vi.hoisted(() => ({
  emit: undefined as ((type: string) => void) | undefined,
}));

vi.mock("@/renderer/bridge", () => ({
  readBridge: () => ({ listProjectRepositories: list, updateProjectRepository: update }),
}));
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

import {
  __resetProjectRepositoriesForTest,
  loadProjectRepositories,
  updateRepository,
  useProjectRepositoriesStore,
  watchProjectRepositories,
} from "./projectRepositoriesStore";
import { publishPairedProjectsChanged } from "./projectsChanged";

const id = workspaceProject.id;
const entry = (projectId = id) => useProjectRepositoriesStore.getState().entries[projectId];
const folder = testRepositories("folder", [testRepository("api"), testRepository("web-app")]);
const remoteProject = {
  ...workspaceProject,
  id: "remote:project-1",
  remoteServerId: "host-1",
  remoteId: "project-1",
  location: { ...workspaceProject.location, remoteServerId: "host-1" },
};

describe("projectRepositoriesStore", () => {
  beforeEach(() => {
    __resetProjectRepositoriesForTest();
    list.mockReset().mockResolvedValue(folder);
    update.mockReset();
    useAppStore.setState({ projects: [workspaceProject, remoteProject] });
    useRemoteServersStore.setState({
      runtime: { "host-1": { status: "online" } } as never,
    });
  });
  afterEach(() => __resetProjectRepositoriesForTest());

  it("reads a list once for simultaneous callers", async () => {
    await Promise.all([loadProjectRepositories(id), loadProjectRepositories(id)]);
    expect(list).toHaveBeenCalledOnce();
    expect(entry()).toEqual({ data: folder, loading: false });
  });

  it("keeps a failed read as an error, and keeps the last list beside it", async () => {
    const failure = new Error("scan failed");
    list.mockRejectedValueOnce(failure);
    await loadProjectRepositories(id);
    expect(entry()).toEqual({ error: failure, loading: false });

    await loadProjectRepositories(id);
    list.mockRejectedValueOnce(failure);
    await loadProjectRepositories(id, { refresh: true });
    expect(list).toHaveBeenLastCalledWith({ projectId: id, refresh: true });
    expect(entry()).toEqual({ data: folder, error: failure, loading: false });
  });

  it("treats only a host without this feature as a single repository", async () => {
    list.mockRejectedValueOnce(new RemoteClientError("no route", 404, "not_found"));
    await loadProjectRepositories(id);
    expect(entry()?.data?.layout).toBe("single");

    __resetProjectRepositoriesForTest();
    list.mockRejectedValueOnce(new RemoteClientError("gone", 404, "project_not_found"));
    await loadProjectRepositories(id);
    expect(entry()?.data).toBeUndefined();
    expect(entry()?.error).toBeInstanceOf(RemoteClientError);
  });

  it("does not ask an older host again until it may have been updated", async () => {
    const tooOld = new RemoteClientError("not available", 403, "git_procedure_not_allowed");
    list.mockRejectedValue(tooOld);
    await loadProjectRepositories(id);
    expect(entry()).toMatchObject({ data: { layout: "single" }, isUnsupported: true });
    expect(entry()?.error).toBeUndefined();
    watchProjectRepositories(id)();
    window.dispatchEvent(new Event("focus"));
    expect(list).toHaveBeenCalledOnce();

    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 11 * 60_000);
    list.mockResolvedValue(folder);
    await loadProjectRepositories(id);
    expect(entry()).toEqual({ data: folder, loading: false });
    now.mockRestore();
  });

  it("does not mistake a missing scope for an older host", async () => {
    list.mockRejectedValueOnce(new RemoteClientError("no access", 403, "insufficient_scope"));
    await loadProjectRepositories(id);
    expect(entry()?.data).toBeUndefined();
  });

  it("sends the Git calls of a paired host's repositories to that host", async () => {
    await loadProjectRepositories(remoteProject.id);
    expect(entry(remoteProject.id)?.data?.repositories.map((item) => item.location)).toEqual([
      { kind: "posix", path: "/work/acme-workspace/api", remoteServerId: "host-1" },
      { kind: "posix", path: "/work/acme-workspace/web-app", remoteServerId: "host-1" },
    ]);
    expect(entry()).toBeUndefined();
  });

  it("does not ask a host that cannot be reached", async () => {
    useRemoteServersStore.setState({ runtime: { "host-1": { status: "offline" } } as never });
    await loadProjectRepositories(remoteProject.id);
    expect(list).not.toHaveBeenCalled();
  });

  it("rereads the projects of the host that reported a change, and on focus", async () => {
    const stops = [watchProjectRepositories(id), watchProjectRepositories(remoteProject.id)];
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(entry(remoteProject.id)?.loading).toBe(false));

    publishPairedProjectsChanged("host-1");
    expect(list).toHaveBeenCalledTimes(3);
    expect(list).toHaveBeenLastCalledWith({ projectId: remoteProject.id });
    await vi.waitFor(() => expect(entry(remoteProject.id)?.loading).toBe(false));

    managed.emit?.("remote-projects-changed");
    expect(list).toHaveBeenCalledTimes(4);
    expect(list).toHaveBeenLastCalledWith({ projectId: id });
    await vi.waitFor(() => expect(entry()?.loading).toBe(false));

    window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new Event("focus"));
    expect(list).toHaveBeenCalledTimes(6);
    await vi.waitFor(() => expect(entry()?.loading).toBe(false));

    for (const stop of stops) stop();
    publishPairedProjectsChanged("host-1");
    expect(managed.emit).toBeUndefined();
    expect(list).toHaveBeenCalledTimes(6);
  });

  it("reads again when a change arrives during a read", async () => {
    let finish: (value: ProjectRepositories) => void = () => undefined;
    list.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    const stop = watchProjectRepositories(id);
    managed.emit?.("remote-projects-changed");
    expect(list).toHaveBeenCalledOnce();
    finish(testRepositories("single", []));
    await vi.waitFor(() => expect(entry()?.data).toEqual(folder));
    expect(list).toHaveBeenCalledTimes(2);
    stop();
  });

  it("does not let a slow list undo a saved setting", async () => {
    let finish: (value: ProjectRepositories) => void = () => undefined;
    list.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    const reading = loadProjectRepositories(id);
    const saved = testRepositories("folder", [testRepository("api", { hidden: true })]);
    update.mockResolvedValue(saved);
    await updateRepository(id, "api", { hidden: true });
    finish(folder);
    await reading;
    expect(entry()).toEqual({ data: saved, loading: false });
  });
});
