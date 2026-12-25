import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GitStatusResult, ProjectLocation } from "@/shared/contracts";
import { useGitStore } from "@/renderer/state/gitStore";
import { testRepository, testStatus, workspaceProject } from "@/renderer/testUtils/repositories";

const getGitStatus = vi.hoisted(() =>
  vi.fn<(payload: { projectLocation: ProjectLocation }) => Promise<GitStatusResult>>(),
);
const events = vi.hoisted(() => ({ emit: undefined as ((event: unknown) => void) | undefined }));
vi.mock("@/renderer/bridge", () => ({
  readBridge: () => ({
    getGitStatus,
    onSupervisorEvent: (listener: (event: unknown) => void) => {
      events.emit = listener;
      return () => undefined;
    },
  }),
}));

import {
  __resetProjectRepositoriesForTest,
  useProjectRepositoriesStore,
} from "./projectRepositoriesStore";
import { repositoryProject } from "./repositoryScope";
import {
  readRepositoryStatus,
  refreshRepositoryStatuses,
  watchRepositoryStatuses,
} from "./repositoryStatuses";

const scoped = (id: string) => repositoryProject(workspaceProject, testRepository(id));

describe("repository statuses", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    __resetProjectRepositoriesForTest();
    getGitStatus.mockReset().mockResolvedValue(testStatus(["a.ts"]));
    useGitStore.setState({ statuses: {} });
  });
  afterEach(() => vi.useRealTimers());

  it("reports a failed read, or a folder that is no repository, as an error", async () => {
    const api = scoped("api");
    getGitStatus.mockRejectedValueOnce(new Error("git failed"));
    await readRepositoryStatus(api);
    expect(useProjectRepositoriesStore.getState().statusErrors[api.id]).toBeInstanceOf(Error);

    getGitStatus.mockResolvedValueOnce(testStatus([], { isRepo: false }));
    await readRepositoryStatus(api);
    expect(useProjectRepositoriesStore.getState().statusErrors[api.id]).toBeInstanceOf(Error);
    expect(useGitStore.getState().statuses[api.id]).toBeUndefined();

    await readRepositoryStatus(api);
    expect(useProjectRepositoriesStore.getState().statusErrors).toEqual({});
    expect(useGitStore.getState().statuses[api.id]?.unstaged).toHaveLength(1);
  });

  it("follows a change that names the repository's own folder", async () => {
    const shared = repositoryProject(
      workspaceProject,
      testRepository("added:1", { location: { kind: "posix", path: "/work/shared" } }),
    );
    const stop = watchRepositoryStatuses([scoped("api"), shared], { isPassive: true });
    await vi.advanceTimersByTimeAsync(0);
    getGitStatus.mockClear();
    const changed = (worktreePath: string) =>
      events.emit?.({ type: "git-changed", projectId: workspaceProject.id, worktreePath });
    changed("/work/other");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(getGitStatus).not.toHaveBeenCalled();
    changed("/work/shared");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(getGitStatus).toHaveBeenCalledWith({ projectLocation: shared.location });
    stop();
  });

  it("leaves out the repository that the caller reads itself", async () => {
    const api = scoped("api");
    const web = scoped("web-app");
    const stop = watchRepositoryStatuses([api, web]);
    await vi.advanceTimersByTimeAsync(0);
    getGitStatus.mockClear();
    await refreshRepositoryStatuses(workspaceProject.id, undefined, api.id);
    expect(getGitStatus.mock.calls).toEqual([[{ projectLocation: web.location }]]);
    stop();
  });

  it("reads at most four repositories at a time, once for all surfaces, until they close", async () => {
    let running = 0;
    let most = 0;
    getGitStatus.mockImplementation(async () => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, 10));
      running -= 1;
      return testStatus();
    });
    const projects = Array.from({ length: 10 }, (_, index) => scoped(`repo-${index}`));
    const stopPanel = watchRepositoryStatuses(projects);
    await vi.advanceTimersByTimeAsync(100);
    expect(getGitStatus).toHaveBeenCalledTimes(10);
    expect(most).toBe(4);

    const stopDock = watchRepositoryStatuses(projects);
    await vi.advanceTimersByTimeAsync(100);
    expect(getGitStatus).toHaveBeenCalledTimes(20);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(getGitStatus).toHaveBeenCalledTimes(30);

    stopPanel();
    stopDock();
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(getGitStatus).toHaveBeenCalledTimes(30);
  });
});
