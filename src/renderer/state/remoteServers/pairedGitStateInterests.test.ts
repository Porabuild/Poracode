import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { Project, Thread } from "@/shared/contracts";
import { RemoteSocketReconnectPolicy } from "@/shared/remote/socketPolicy";
import { useAppStore } from "@/renderer/state/appStore";
import { projectRemoteProject, projectRemoteThread } from "@/renderer/state/remoteProjection";
import {
  __resetEventSocketRegistryForTest,
  setRemoteServerEventSocketEntry,
} from "./eventSocketRegistry";
import { installPairedGitStateInterests, pairedGitStateInterests } from "./pairedGitStateInterests";

const hostProject: Project = {
  id: "project-1",
  name: "Repo",
  location: { kind: "posix", path: "/repo" },
  createdAt: "2026-12-10T00:00:00.000Z",
};

function hostThread(id: string, overrides: Partial<Thread> = {}): Thread {
  return {
    id,
    projectId: hostProject.id,
    title: id,
    agentKind: "codex",
    config: { model: "gpt-5" },
    status: "idle",
    attention: "none",
    canResumeWithConfig: false,
    archived: false,
    done: false,
    starred: false,
    createdAt: "2026-12-10T00:00:00.000Z",
    updatedAt: "2026-12-10T00:00:00.000Z",
    ...overrides,
  } as Thread;
}

function resetAppStore(): void {
  useAppStore.setState({
    projects: [],
    threads: [],
    view: { kind: "home" },
    focusedPaneId: null,
  });
}

afterEach(() => {
  resetAppStore();
  __resetEventSocketRegistryForTest();
});

describe("pairedGitStateInterests", () => {
  it("projects selected and turn-active remote threads to host git targets", () => {
    const selected = projectRemoteThread(
      "pc",
      hostThread("selected", {
        worktreePath: "/repo/wt-selected",
        updatedAt: "2026-12-10T12:00:00.000Z",
      }),
    );
    const working = projectRemoteThread(
      "pc",
      hostThread("working", {
        status: "working",
        worktreePath: "/repo/wt-working",
        updatedAt: "2026-12-10T11:00:00.000Z",
      }),
    );
    const recentIdle = projectRemoteThread(
      "pc",
      hostThread("recent-idle", { updatedAt: "2026-12-10T13:00:00.000Z" }),
    );
    useAppStore.setState({
      projects: [projectRemoteProject("pc", hostProject)],
      threads: [selected, working, recentIdle],
      view: { kind: "thread", panes: [selected.id] },
      focusedPaneId: selected.id,
    });

    expect(pairedGitStateInterests("pc")).toEqual([
      {
        kind: "target",
        projectId: hostProject.id,
        worktreePath: "/repo/wt-selected",
        includePrDetails: true,
      },
      {
        kind: "target",
        projectId: hostProject.id,
        worktreePath: "/repo/wt-working",
        includePrDetails: true,
      },
    ]);
  });

  it("ignores local threads and threads owned by another remote server", () => {
    const localProject: Project = {
      ...hostProject,
      id: "local-project",
      name: "Local",
    };
    const selected = projectRemoteThread("pc", hostThread("selected"));
    const otherServer = projectRemoteThread(
      "other",
      hostThread("other-thread", { status: "working" }),
    );
    // A remote thread whose project row has no host identity and is not a
    // projected id cannot name a git target.
    const orphaned = {
      ...projectRemoteThread("pc", hostThread("orphaned-thread")),
      projectId: localProject.id,
    };
    useAppStore.setState({
      projects: [projectRemoteProject("pc", hostProject), localProject],
      threads: [
        selected,
        otherServer,
        orphaned,
        hostThread("local-thread", { projectId: localProject.id }),
      ],
      view: { kind: "thread", panes: [selected.id] },
      focusedPaneId: selected.id,
    });

    expect(pairedGitStateInterests("pc")).toEqual([
      { kind: "target", projectId: hostProject.id, includePrDetails: true },
    ]);
    expect(pairedGitStateInterests("other")).toEqual([
      { kind: "target", projectId: hostProject.id, includePrDetails: true },
    ]);
  });

  it("sends, deduplicates and clears git-state interests over the active socket", () => {
    const selected = projectRemoteThread("pc", hostThread("selected"));
    const localThread = hostThread("local-thread", { projectId: "local-project" });
    const localProject: Project = { ...hostProject, id: "local-project", name: "Local" };
    useAppStore.setState({
      projects: [projectRemoteProject("pc", hostProject), localProject],
      threads: [selected, localThread],
      view: { kind: "home" },
      focusedPaneId: null,
    });
    const send = vi.fn<(data: string) => void>();
    setRemoteServerEventSocketEntry("pc", {
      serverKey: "http://pc.test/",
      socket: { close: () => {}, send, onmessage: null, onclose: null, readyState: 1 },
      reconnectTimer: null,
      reconnectPolicy: new RemoteSocketReconnectPolicy(),
      connecting: false,
      connectTimeout: null,
      healthPingInterval: null,
      health: null,
    });
    const uninstall = installPairedGitStateInterests(() => ["pc"]);
    onTestFinished(uninstall);

    useAppStore.setState({
      view: { kind: "thread", panes: [selected.id] },
      focusedPaneId: selected.id,
    });
    expect(send).toHaveBeenLastCalledWith(
      JSON.stringify({
        type: "git-state-interests",
        interests: [{ kind: "target", projectId: hostProject.id, includePrDetails: true }],
      }),
    );

    // Same interests behind a fresh projects array: no duplicate frame.
    const frameCount = send.mock.calls.length;
    useAppStore.setState({ projects: [projectRemoteProject("pc", hostProject), localProject] });
    expect(send).toHaveBeenCalledTimes(frameCount);

    // Selecting the local, idle thread leaves no remote target.
    useAppStore.setState({
      view: { kind: "thread", panes: [localThread.id] },
      focusedPaneId: localThread.id,
    });
    expect(send).toHaveBeenLastCalledWith(
      JSON.stringify({ type: "git-state-interests", interests: [] }),
    );
  });
});
