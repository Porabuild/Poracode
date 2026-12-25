import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  GitStatusResult,
  ProjectLocation,
  ProjectRepositories,
  WorktreeRepository,
} from "@/shared/contracts";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import {
  testRepositories,
  testRepository,
  testStatus,
  workspaceProject,
} from "@/renderer/testUtils/repositories";

type GitPayload = { projectLocation: ProjectLocation } & Record<string, unknown>;

const host = vi.hoisted(() => ({
  list: vi.fn<() => Promise<ProjectRepositories>>(),
  /** The repositories of the thread's worktree. */
  worktree: [] as WorktreeRepository[],
  /** Status by checkout path. A missing path fails, as a broken repository does. */
  statuses: {} as Record<string, GitStatusResult>,
  calls: [] as { name: string; path: string; payload: GitPayload }[],
}));

function pathOf(location: ProjectLocation): string {
  return location.kind === "wsl" ? location.linuxPath : location.path;
}

vi.mock("@/renderer/bridge", () => {
  const read = async (payload: GitPayload) => {
    const status = host.statuses[pathOf(payload.projectLocation)];
    if (!status) throw new Error("git failed");
    return status;
  };
  const known: Record<string, unknown> = {
    listProjectRepositories: host.list,
    listWorktreeRepositories: async () => host.worktree,
    getGitStatus: read,
    gitProjectSnapshot: async (payload: GitPayload) => ({
      status: await read(payload),
      branches: { current: "main", branches: [] },
      worktrees: [],
      ghAvailable: false,
    }),
    gitListBranches: async () => ({ current: "main", branches: [] }),
    onSupervisorEvent: () => () => undefined,
  };
  const bridge = new Proxy(known, {
    get: (target, name: string) => (payload: GitPayload) => {
      if (payload?.projectLocation) {
        host.calls.push({ name, path: pathOf(payload.projectLocation), payload });
      }
      const method = target[name];
      return typeof method === "function"
        ? (method as (value: unknown) => unknown)(payload)
        : Promise.resolve({});
    },
  });
  return {
    readBridge: () => bridge,
    isRemoteSession: () => false,
    isMac: () => false,
    isWindows: () => false,
  };
});

import { useWorktreeRepositoriesStore } from "@/renderer/state/projectRepositories/worktreeRepositoriesStore";
import { useAppStore } from "@/renderer/state/appStore";
import { useGitReviewActionStore } from "@/renderer/state/gitReviewActionStore";
import { useGitStore } from "@/renderer/state/gitStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { usePanelStore } from "@/renderer/state/panelStore";
import {
  __resetProjectRepositoriesForTest,
  useProjectRepositoriesStore,
} from "@/renderer/state/projectRepositories/projectRepositoriesStore";
import { GitReviewOverlay } from "../../GitReviewOverlay";
import { GitReviewPanel } from "../GitReviewPanel";

const ROOT = "/work/acme-workspace";
const API = `${ROOT}/api`;
const WEB = `${ROOT}/web-app`;

function renderPanel(props: { touchMode?: boolean } = {}) {
  return render(
    <GitReviewPanel
      project={workspaceProject}
      onClose={() => undefined}
      onExpandToOverlay={() => undefined}
      {...props}
    />,
  );
}

const callsOf = (name: string) =>
  host.calls.filter((call) => call.name === name).map((call) => call.path);

describe("Git panel of a project with several repositories", () => {
  beforeEach(() => {
    __resetProjectRepositoriesForTest();
    host.calls = [];
    host.statuses = {
      [API]: testStatus(["src/index.ts"]),
      [WEB]: testStatus(["src/index.ts", "src/app.ts"]),
    };
    host.list
      .mockReset()
      .mockResolvedValue(
        testRepositories("folder", [
          testRepository(""),
          testRepository("api"),
          testRepository("web-app"),
        ]),
      );
    useAppStore.setState({ projects: [workspaceProject], threads: [] });
    useGitStore.setState({ statuses: {}, worktreeStatuses: {}, ghAvailable: {}, prData: {} });
    useGitReviewActionStore.setState({ panels: {} });
    usePanelStore.setState({
      rightPanelTab: "git",
      gitOverlayOpen: false,
      rightPanelSplit: null,
      mobileUtilityPage: null,
    });
  });

  it("lists each repository's files under its name, and never offers to set up Git", async () => {
    host.statuses[WEB] = testStatus();
    host.list.mockResolvedValue(
      testRepositories("folder", [
        testRepository("api"),
        testRepository("web-app"),
        testRepository("docs"),
      ]),
    );
    host.statuses[`${ROOT}/docs`] = testStatus(["guide.md"]);
    renderPanel();
    const api = await screen.findByRole("region", { name: "api" });
    const docs = await screen.findByRole("region", { name: "docs" });
    expect(within(api).getByText("index.ts")).toBeInTheDocument();
    expect(within(docs).getByText("guide.md")).toBeInTheDocument();
    expect(within(api).queryByText("guide.md")).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "web-app" })).not.toBeInTheDocument();
    expect(screen.queryByText("Initialize Repository")).not.toBeInTheDocument();
    // One read, from before the list was there. A plain folder is not read again.
    expect(callsOf("getGitStatus").filter((path) => path === ROOT)).toHaveLength(1);
  });

  it("does not read hidden or missing repositories", async () => {
    host.list.mockResolvedValue(
      testRepositories("folder", [
        testRepository("api"),
        testRepository("web-app", { hidden: true }),
        testRepository("docs", { state: "missing" }),
      ]),
    );
    renderPanel();
    await screen.findByRole("button", { name: /Commit.* · api/ });
    expect(new Set(host.calls.map((call) => call.path))).toEqual(new Set([ROOT, API]));
  });

  it("shows a repository that failed to read instead of leaving it out", async () => {
    host.statuses = { [API]: host.statuses[API]! };
    renderPanel();
    expect(await screen.findByText("Couldn't read changes in web-app.")).toBeInTheDocument();
    host.statuses[WEB] = testStatus(["src/app.ts"]);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByRole("region", { name: "web-app" });
    expect(screen.queryByText("Couldn't read changes in web-app.")).not.toBeInTheDocument();
  });

  it("stages a file in its own repository when another has the same path", async () => {
    renderPanel();
    const web = await screen.findByRole("region", { name: "web-app" });
    const file = within(web).getByText("index.ts");
    fireEvent.pointerMove(file);
    fireEvent.click(within(web).getByTitle("Stage"));
    await waitFor(() => expect(callsOf("gitStage")).toEqual([WEB]));
    expect(host.calls.find((call) => call.name === "gitStage")?.payload).toMatchObject({
      projectLocation: { kind: "posix", path: WEB },
      filePath: "src/index.ts",
    });
  });

  it("collapses one repository without touching the other", async () => {
    renderPanel();
    const api = await screen.findByRole("region", { name: "api" });
    const web = await screen.findByRole("region", { name: "web-app" });
    fireEvent.click(within(api).getByRole("button", { name: /^api/ }));
    expect(within(api).queryByText("index.ts")).not.toBeInTheDocument();
    expect(within(web).getByText("index.ts")).toBeInTheDocument();
  });

  it("asks which repository to commit, then commits only that one", async () => {
    renderPanel();
    const choose = await screen.findByRole("button", { name: "Choose a repository to commit" });
    expect(screen.queryByRole("button", { name: /^Commit/ })).not.toBeInTheDocument();
    fireEvent.click(choose);
    fireEvent.click(await screen.findByRole("menuitem", { name: "web-app" }));

    const commit = await screen.findByRole("button", { name: /^Commit.* · web-app$/ });
    expect(useProjectRepositoriesStore.getState().filters).toEqual({
      [workspaceProject.id]: "web-app",
    });
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "feat: change the page" } });
    await act(async () => {
      fireEvent.click(commit);
    });
    await waitFor(() => expect(callsOf("gitCommit")).toEqual([WEB]));
    const writes = host.calls.filter((call) => /Commit$|Push|Stage/.test(call.name));
    expect(new Set(writes.map((call) => call.path))).toEqual(new Set([WEB]));
    // The list comes back, as it was before the repository was picked.
    await waitFor(() => expect(useProjectRepositoriesStore.getState().filters).toEqual({}));
  });

  describe("after a commit", () => {
    beforeEach(() => useSharedSettings.setState({ commitDefaultAction: "commit" }));
    afterEach(() => {
      useSharedSettings.setState({ commitDefaultAction: "commit-push" });
      useWorktreeRepositoriesStore.setState({ entries: {} });
    });

    const pushes = () => callsOf("gitPush");
    const pushButtons = () =>
      screen.getAllByRole("button", { name: /Push|Sync/ }).map((button) => button.ariaLabel);

    async function commit(name: string) {
      const button = await screen.findByRole("button", {
        name: new RegExp(`^Commit.* · ${name}$`),
      });
      fireEvent.change(screen.getByRole("textbox"), { target: { value: "feat: change it" } });
      host.statuses[`${ROOT}/${name}`] = testStatus([], { ahead: 1 });
      await act(async () => {
        fireEvent.click(button);
      });
      await waitFor(() => expect(callsOf("gitCommit")).toEqual([`${ROOT}/${name}`]));
    }

    it("offers the push of that repository, not of another with older commits", async () => {
      host.list.mockResolvedValue(
        testRepositories("superproject", [
          testRepository(""),
          testRepository("api"),
          testRepository("web-app"),
        ]),
      );
      host.statuses[ROOT] = testStatus([], { ahead: 3 });
      host.statuses[WEB] = testStatus([], { ahead: 2 });
      renderPanel();
      await commit("api");
      const footer = await screen.findByText("Push (1) · api");
      expect(pushButtons().filter((name) => name !== null)).toEqual(["Push (1) · api"]);
      fireEvent.click(footer);
      await waitFor(() => expect(pushes()).toEqual([API]));
    });

    it("still offers a thread branch that was never pushed, but only once it has commits", async () => {
      const folder = "/work/threads/one";
      const names = ["api", "web-app"];
      host.worktree = names.map((name) => ({
        repositoryId: name,
        name,
        location: { kind: "posix", path: `${folder}/${name}` },
        branch: "thread/one",
        baseCommit: "base",
        createdByUs: true,
        state: "ready",
      }));
      const fresh = { branch: "thread/one", tracking: "", headSha: "base" };
      for (const name of names) host.statuses[`${folder}/${name}`] = testStatus([], fresh);
      const panel = (
        <GitReviewPanel
          project={workspaceProject}
          locationOverride={{ kind: "posix", path: folder }}
          statusKey={folder}
          worktreePath={folder}
          onClose={() => undefined}
          onExpandToOverlay={() => undefined}
        />
      );
      const first = render(panel);
      await waitFor(() => expect(callsOf("getGitStatus")).toContain(`${folder}/web-app`));
      expect(await screen.findByText("No changes in any repository")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /Push|push/ })).not.toBeInTheDocument();
      first.unmount();
      // A commit made by the agent, so nothing in the panel knows about it.
      host.statuses[`${folder}/web-app`] = testStatus([], { ...fresh, headSha: "commit" });
      useGitStore.setState({ statuses: {} });
      render(panel);
      fireEvent.click(await screen.findByRole("button", { name: "Push · web-app" }));
      await waitFor(() => expect(pushes()).toEqual([`${folder}/web-app`]));
    });

    it("offers its push beside the changes of the others", async () => {
      renderPanel();
      fireEvent.click(await screen.findByRole("button", { name: "Choose a repository to commit" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "api" }));
      await commit("api");
      const push = await screen.findByRole("button", { name: "Push · api" });
      expect(screen.getByRole("button", { name: "Commit · web-app" })).toBeInTheDocument();
      host.statuses[API] = testStatus();
      fireEvent.click(push);
      await waitFor(() => expect(pushes()).toEqual([API]));
      expect(await screen.findByRole("button", { name: /^Commit.* · web-app$/ })).toBeVisible();
      await waitFor(() =>
        expect(screen.queryByRole("button", { name: "Push · api" })).not.toBeInTheDocument(),
      );
    });
  });

  it("keeps a repository that the user filtered by after a commit", async () => {
    useProjectRepositoriesStore.getState().setFilter(workspaceProject.id, "web-app");
    renderPanel();
    const commit = await screen.findByRole("button", { name: /^Commit.* · web-app$/ });
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "feat: change the page" } });
    await act(async () => {
      fireEvent.click(commit);
    });
    await waitFor(() => expect(callsOf("gitCommit")).toEqual([WEB]));
    await act(async () => undefined);
    expect(useProjectRepositoriesStore.getState().filters).toEqual({
      [workspaceProject.id]: "web-app",
    });
  });

  it("names the repository before it reverts all of its changes", async () => {
    renderPanel();
    const web = await screen.findByRole("region", { name: "web-app" });
    fireEvent.click(within(web).getByTitle("Revert all"));
    expect(await screen.findByRole("alertdialog")).toHaveTextContent(
      "revert all unstaged changes in web-app?",
    );
  });

  it("names the only repository with changes on the commit button", async () => {
    host.statuses[WEB] = testStatus();
    renderPanel();
    expect(await screen.findByRole("button", { name: /^Commit.* · api$/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Repository" })).toHaveTextContent("All repos");
  });

  it("shows the project's own repository only when it has changes", async () => {
    host.list.mockResolvedValue(
      testRepositories("superproject", [
        testRepository(""),
        testRepository("api"),
        testRepository("web-app"),
      ]),
    );
    host.statuses[ROOT] = testStatus();
    const view = renderPanel();
    await screen.findByRole("region", { name: "web-app" });
    expect(screen.queryByRole("region", { name: "acme-workspace" })).not.toBeInTheDocument();
    view.unmount();

    host.statuses[ROOT] = testStatus(["README.md"]);
    renderPanel();
    const root = await screen.findByRole("region", { name: "acme-workspace" });
    expect(within(root).getByText("README.md")).toBeInTheDocument();
  });

  it("opens the diff of the chosen repository on the full page", async () => {
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    render(<GitReviewOverlay project={workspaceProject} onClose={() => undefined} />);
    const web = await screen.findByRole("region", { name: "web-app" });
    host.calls = [];
    fireEvent.click(within(web).getByText("index.ts"));
    await waitFor(() => expect(host.calls.some((call) => /Diff/.test(call.name))).toBe(true));
    const reads = host.calls.filter((call) => /Diff/.test(call.name));
    expect(new Set(reads.map((call) => call.path))).toEqual(new Set([WEB]));
    // The other repository's file of the same path is not marked as open.
    const rows = screen.getAllByText("index.ts").flatMap((text) => text.closest("button") ?? []);
    const open = rows.filter((row) => row.className.includes("bg-[var(--row-active)]"));
    expect(open).toHaveLength(1);
    expect(web).toContainElement(open[0]!);
  });

  it("groups by repository on phones too", async () => {
    renderPanel({ touchMode: true });
    expect(await screen.findByRole("region", { name: "api" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "web-app" })).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Choose a repository to commit" }),
    ).toBeInTheDocument();
  });
});

describe("Git panel of a project with one repository", () => {
  beforeEach(() => {
    __resetProjectRepositoriesForTest();
    host.calls = [];
    host.statuses = { [ROOT]: testStatus(["README.md"]), "/work/wt": testStatus(["wt.ts"]) };
    host.list.mockReset().mockResolvedValue(testRepositories("single", [testRepository("")]));
    useAppStore.setState({ projects: [workspaceProject], threads: [] });
    useGitStore.setState({ statuses: {}, worktreeStatuses: {}, ghAvailable: {}, prData: {} });
    usePanelStore.setState({ rightPanelTab: "git", gitOverlayOpen: false, rightPanelSplit: null });
  });

  it("adds no control and reads its status once", async () => {
    renderPanel();
    expect(await screen.findByText("README.md")).toBeInTheDocument();
    await waitFor(() => expect(host.list).toHaveBeenCalledOnce());
    expect(screen.queryByRole("button", { name: "Repository" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: / · / })).not.toBeInTheDocument();
    expect(callsOf("getGitStatus")).toEqual([ROOT]);
  });

  it("asks nothing about a worktree's repositories", async () => {
    render(
      <GitReviewPanel
        project={workspaceProject}
        locationOverride={{ kind: "posix", path: "/work/wt" }}
        statusKey="/work/wt"
        worktreePath="/work/wt"
        onClose={() => undefined}
        onExpandToOverlay={() => undefined}
      />,
    );
    expect(await screen.findByText("wt.ts")).toBeInTheDocument();
    await waitFor(() => expect(host.list).toHaveBeenCalledOnce());
    expect(callsOf("getGitStatus")).toEqual(["/work/wt"]);
    expect(useWorktreeRepositoriesStore.getState().entries).toEqual({});
  });

  it("does not offer to set up Git while it is unknown whether the folder holds repositories", async () => {
    host.statuses[ROOT] = testStatus([], { isRepo: false });
    host.list.mockRejectedValueOnce(new Error("scan failed"));
    renderPanel();
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(screen.queryByText("Initialize Repository")).not.toBeInTheDocument();
    fireEvent.click(retry);
    expect(await screen.findByText("Initialize Repository")).toBeInTheDocument();
  });
});
