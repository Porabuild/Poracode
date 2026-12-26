import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@/renderer/tailwind.css";
import type { ProjectLocation, Thread, WorktreeRepository } from "@/shared/contracts";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { workspaceProject } from "@/renderer/testUtils/repositories";

const { TREE, checkouts, actual } = vi.hoisted(() => ({
  TREE: "/work/.trees/fix-login",
  checkouts: [] as WorktreeRepository[],
  /** The branch that api is really on. */
  actual: { api: "fix-login" },
}));

vi.mock("@/renderer/bridge", async () => {
  const { testRepositories, testRepository, testStatus } =
    await import("@/renderer/testUtils/repositories");
  const names = ["api", "web-app", "e2e-tests", "auth", "search", "uploads", "mcp-tools"];
  const repositories = testRepositories(
    "folder",
    [
      ...names.map((name, index) =>
        testRepository(name, { baseBranch: index % 2 ? "main" : "dev" }),
      ),
      testRepository("docs", { state: "missing" }),
      testRepository("vendor-sdk", { state: "not_downloaded", submodule: true }),
    ],
    { lastSelection: ["api", "web-app"] },
  );
  const pathOf = (location: ProjectLocation) => (location.kind === "wsl" ? "" : location.path);
  const branches = {
    current: "main",
    branches: ["main", "dev", "release"].map((name) => ({ name })),
  };
  const bridge = {
    platform: "darwin",
    listProjectRepositories: async () => repositories,
    listWorktreeRepositories: async () => checkouts,
    inspectWorktreeRemoval: async () => [
      { repositoryId: "api", name: "api", uncommitted: 0, unpushed: 0 },
      { repositoryId: "web-app", name: "web-app", uncommitted: 1, unpushed: 2 },
    ],
    listWslDistros: async () => [],
    pickFolder: async () =>
      document.querySelector("[role=listitem]") ? "/Users/me/work/web-app" : "/Users/me/work/api",
    getGitStatus: async (payload: { projectLocation: ProjectLocation }) => {
      const path = pathOf(payload.projectLocation);
      const files = path.endsWith("/api")
        ? ["src/auth/session.ts", "src/auth/login.ts"]
        : path.endsWith("/web-app")
          ? ["src/pages/Login.tsx"]
          : [];
      const branch = path === `${TREE}/api` ? actual.api : "fix-login";
      return testStatus(files, { branch: path.startsWith(TREE) ? branch : "main" });
    },
    getHomeScopeLocation: async () => ({ kind: "posix", path: "/Users/me" }),
    gitGetWorktreeSourceBranch: async () => ({
      sourceBranch: null,
      commitsAhead: 0,
      sourceAhead: 0,
    }),
    gitListBranches: async () => branches,
    gitProjectSnapshot: async (payload: { projectLocation: ProjectLocation }) => ({
      status: testStatus([], {
        branch: pathOf(payload.projectLocation).startsWith(TREE) ? "fix-login" : "main",
      }),
      branches,
      worktrees: [],
    }),
    onSupervisorEvent: () => () => undefined,
  };
  return {
    readBridge: () => bridge,
    isRemoteSession: () => false,
    isMac: () => true,
    isWindows: () => false,
  };
});

import { showGitReviewPanel } from "@/renderer/actions/panelActions";
import {
  __resetProjectRepositoriesForTest,
  loadProjectRepositories,
} from "@/renderer/state/projectRepositories/projectRepositoriesStore";
import { ThreadRuntimeRequestPanel } from "@/renderer/components/thread/ThreadRuntimeRequestPanel/ThreadRuntimeRequestPanel";
import { useAppStore } from "@/renderer/state/appStore";
import { useGitStore } from "@/renderer/state/gitStore";
import { useMoveThreadDialogStore } from "@/renderer/state/projectRepositories/moveThreadDialogStore";
import { __resetRepositorySelectionForTest } from "@/renderer/state/projectRepositories/repositorySelectionStore";
import { __resetWorktreeRepositoriesForTest } from "@/renderer/state/projectRepositories/worktreeRepositoriesStore";
import { FlatListProjectTag } from "@/renderer/views/MainView/parts/Sidebar/parts/FlatListProjectTag";
import { GitBadge } from "@/renderer/views/MainView/parts/Sidebar/parts/GitBadge";
import { CreateProjectModal } from "@/renderer/views/MainView/parts/CreateProject/CreateProjectModal";
import { GitReviewPanel } from "@/renderer/views/GitReviewOverlay/parts/GitReviewPanel";
import { usePanelStore } from "@/renderer/state/panelStore";
import { DraftRepositoryControl } from "./DraftRepositoryControl";
import { MoveThreadDialog } from "./MoveThreadDialog";
import { RemoveThreadsDialog } from "./RemoveThreadsDialog";
import { RemoveWorktreeDialog } from "./RemoveWorktreeDialog";
import { RepositoryLaunchFailure } from "./RepositoryLaunchFailure";
import { RepositorySummaryProvider } from "./RepositorySummary";
import { useDraftRepositories } from "./useDraftRepositories";
import { WorktreeRepositoryControl } from "./WorktreeRepositoryControl";

// Lays the virtualized branch list out in a test run as in the app.
vi.stubGlobal("process", { env: { VIRT_ON: "1" } });

type Page = {
  viewport: (width: number, height: number) => Promise<void>;
  screenshot: (options: { path: string }) => Promise<string>;
};

async function browserPage(): Promise<Page> {
  return ((await import("vitest/browser")) as unknown as { page: Page }).page;
}

/** Only for a person looking at the result: `VITE_REPOSITORY_SHOTS=1`. */
async function shot(name: string) {
  if (!import.meta.env.VITE_REPOSITORY_SHOTS) return;
  await new Promise((resolve) => setTimeout(resolve, 400));
  const page = await browserPage();
  const root = document.documentElement;
  for (const theme of ["light", "dark"] as const) {
    root.classList.add(theme);
    root.dataset.theme = theme;
    await new Promise((resolve) => setTimeout(resolve, 250));
    const suffix = theme === "dark" ? "-dark" : "";
    await page.screenshot({
      path: `../../../../tmp/multi-repo-build/shots/${name}${suffix}.png`,
    });
    root.classList.remove(theme);
    delete root.dataset.theme;
  }
}

const thread = {
  id: "thread-1",
  projectId: workspaceProject.id,
  title: "Fix login redirect",
  status: "idle",
} as Thread;

function checkout(name: string): WorktreeRepository {
  return {
    repositoryId: name,
    name,
    location: { kind: "posix", path: `${TREE}/${name}` },
    branch: "fix-login",
    state: "ready",
  } as WorktreeRepository;
}

/** Elements that reach past the right edge of the window without being clipped. */
function overflowing(): string[] {
  return [...document.querySelectorAll<HTMLElement>("button, input, p, [role=listitem]")]
    .filter((element) => element.getBoundingClientRect().right > window.innerWidth + 0.5)
    .map((element) => element.textContent ?? "");
}

function Draft(props: { isOpen: boolean }) {
  const repositories = useDraftRepositories(workspaceProject, {
    enabled: true,
    mode: "worktree",
    bringChanges: false,
  });
  return (
    <DraftRepositoryControl
      repositories={repositories}
      mode="worktree"
      isOpen={props.isOpen}
      onOpenChange={() => undefined}
    />
  );
}

function Frame(props: { children: React.ReactNode }) {
  return (
    <div className="flex h-screen flex-col justify-end bg-background p-4 text-foreground">
      {props.children}
    </div>
  );
}

describe.each([
  ["1360", 1000, 640],
  ["390", 390, 760],
])("several repositories at %s", (size, width, height) => {
  const isPhone = size === "390";
  beforeEach(async () => {
    __resetProjectRepositoriesForTest();
    __resetWorktreeRepositoriesForTest();
    __resetRepositorySelectionForTest();
    actual.api = "fix-login";
    checkouts.splice(0, checkouts.length, checkout("api"), checkout("web-app"));
    await (await browserPage()).viewport(width, height);
    useAppStore.setState({ projects: [workspaceProject], threads: [thread] });
    useGitStore.setState({ statuses: {}, branches: {}, ghAvailable: {}, prData: {} });
    await loadProjectRepositories(workspaceProject.id);
  });
  afterEach(cleanup);

  it("chooses repositories and a branch in one surface", async () => {
    render(
      <Frame>
        <Draft isOpen />
      </Frame>,
    );
    const row = await screen.findByRole("checkbox", { name: "api" });
    await screen.findByRole("button", { name: "Branch of api: dev" });
    expect(screen.getAllByText(/api, web-app from 2 branches/).length).toBeGreaterThan(0);
    expect(screen.getByText("Folder not found")).toBeTruthy();
    const box = row.closest("[data-picker-row]")!;
    expect(box.getBoundingClientRect().height).toBeGreaterThanOrEqual(isPhone ? 44 : 32);
    await waitFor(() => expect(overflowing()).toEqual([]));
    expect(screen.queryByRole("button", { name: "Done" }) !== null).toBe(isPhone);
    await shot(`${size}-choose`);
    fireEvent.click(screen.getByRole("button", { name: "Branch of api: dev" }));
    await screen.findByRole("button", { name: /Back/ });
    await shot(`${size}-choose-branch`);
    fireEvent.click(screen.getByRole("button", { name: /Back/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Use one branch" }));
    await screen.findByRole("button", { name: /Back/ });
    await shot(`${size}-one-branch`);
  });

  it("adds a repository to a running thread", async () => {
    render(
      <Frame>
        <WorktreeRepositoryControl
          project={workspaceProject}
          worktreePath={TREE}
          branch="fix-login"
        />
      </Frame>,
    );
    const triggers = await screen.findAllByRole("button", { name: /api, web-app on fix-login/ });
    fireEvent.click(triggers.at(-1)!);
    fireEvent.click(await screen.findByRole("checkbox", { name: "e2e-tests" }));
    await screen.findByRole("button", { name: "Add e2e-tests" });
    expect(screen.getByRole<HTMLInputElement>("checkbox", { name: "api" }).disabled).toBe(true);
    await waitFor(() => expect(overflowing()).toEqual([]));
    await shot(`${size}-running-add`);
  });

  it("shows the agent's request and a failed launch above the composer", async () => {
    render(
      <Frame>
        <ThreadRuntimeRequestPanel
          threadId="thread-1"
          request={{
            requestId: "r1",
            threadId: "thread-1",
            requestType: "tool_call_approval",
            payload: {
              summary: "Add web-app",
              details: {
                kind: "add_repository",
                repositoryId: "web-app",
                name: "web-app",
                reason: "The login form reads the old error code.",
              },
            },
            receivedAt: "2026-12-01T00:00:00.000Z",
          }}
          onResolve={async () => undefined}
        />
        <RepositoryLaunchFailure
          message="web-app: not enough disk space. No worktrees were left behind."
          canRetry
          onChange={() => undefined}
          onRetry={() => undefined}
        />
      </Frame>,
    );
    await screen.findByText("Add web-app to this thread?");
    await waitFor(() => expect(overflowing()).toEqual([]));
    await shot(`${size}-request-and-failure`);
  });

  it("names the repositories in the sidebar with one total", async () => {
    render(
      <div className="w-64 bg-background p-3 text-foreground">
        <RepositorySummaryProvider projectId={workspaceProject.id} worktreePath={TREE}>
          <span className="flex h-[18px] items-center gap-1.5">
            <FlatListProjectTag
              project={workspaceProject}
              remote={{ isRemote: false } as never}
              stacked
            />
            <GitBadge projectId={workspaceProject.id} projectName="fix-login" worktreePath={TREE} />
          </span>
        </RepositorySummaryProvider>
      </div>,
    );
    await screen.findByText("api, web-app");
    await waitFor(() => expect(document.querySelector(".text-success")).toBeTruthy());
    await shot(`${size}-sidebar-row`);
  });

  it("warns about a repository that left the branch, under one total", async () => {
    actual.api = "other-branch";
    usePanelStore.setState({ rightPanelSplit: null, mobileUtilityPage: "workspace" });
    showGitReviewPanel(workspaceProject.id, TREE, thread.id);
    render(
      <div className="bg-background" style={{ width: isPhone ? 390 : 340, height: 620 }}>
        <GitReviewPanel
          project={workspaceProject}
          worktreePath={TREE}
          statusKey={TREE}
          onClose={() => undefined}
          onExpandToOverlay={() => undefined}
          {...(isPhone ? { touchMode: true } : {})}
        />
      </div>,
    );
    await screen.findByRole("button", { name: "Restore branch" });
    await screen.findByText("session.ts");
    expect(screen.getByText("On other-branch instead of fix-login.")).toBeTruthy();
    await waitFor(() => expect(screen.getAllByText(/^Changes/)).toHaveLength(1));
    await waitFor(() => expect(overflowing()).toEqual([]));
    await shot(`${size}-git-panel`);
  });

  it("lists only work at risk before a removal", async () => {
    render(
      <RemoveWorktreeDialog
        isOpen
        projectId={workspaceProject.id}
        worktreePath={TREE}
        branch="fix-login"
        threadCount={1}
        onClose={() => undefined}
        onConfirm={() => undefined}
      />,
    );
    const list = await screen.findByRole("list", { name: "Repositories" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
    expect(list.textContent).toContain("2 commits, 1 changed file");
    await waitFor(() => expect(overflowing()).toEqual([]));
    await shot(`${size}-remove`);
  });

  it("lists the work of several worktrees before a bulk removal", async () => {
    render(
      <RemoveThreadsDialog
        worktrees={[
          {
            projectId: workspaceProject.id,
            worktreePath: "fix-login",
            atRisk: [{ repositoryId: "api", name: "api", uncommitted: 3, unpushed: 0 }],
          },
          {
            projectId: workspaceProject.id,
            worktreePath: "new-search",
            atRisk: [],
            failure: { repositoryName: "web-app" },
          },
        ]}
        onClose={() => undefined}
        onConfirm={() => undefined}
      />,
    );
    await screen.findByText("Couldn't check web-app for work that has not been pushed.");
    await waitFor(() => expect(overflowing()).toEqual([]));
    await shot(`${size}-remove-several`);
  });

  it("confirms which changes move with a thread", async () => {
    useMoveThreadDialogStore.setState({ request: { threadId: "thread-1", withChanges: true } });
    render(<MoveThreadDialog />);
    await screen.findByText("These changes move with the thread.");
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    await shot(`${size}-move`);
    cleanup();
    useMoveThreadDialogStore.setState({ request: { threadId: "thread-1", withChanges: false } });
    render(<MoveThreadDialog />);
    await screen.findByRole("checkbox", { name: "api" });
    await screen.findByRole("button", { name: "Branch of api: dev" });
    await waitFor(() => expect(overflowing()).toEqual([]));
    await shot(`${size}-move-clean`);
    useMoveThreadDialogStore.setState({ request: null });
  });

  it("makes a project from folders", async () => {
    usePanelStore.setState({ createProjectModalOpen: true });
    render(<CreateProjectModal />);
    const add = await screen.findByRole("button", { name: "Add folder" });
    fireEvent.click(add);
    await screen.findByRole("list", { name: "Folders" });
    fireEvent.click(screen.getByRole("button", { name: "Add folder" }));
    await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(2));
    fireEvent.change(screen.getByRole("textbox", { name: "Project name" }), {
      target: { value: "UI libraries" },
    });
    await waitFor(() => expect(overflowing()).toEqual([]));
    await shot(`${size}-project-from-folders`);
  });
});
