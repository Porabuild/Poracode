import "@/renderer/testUtils/clientDraftDatabase";
import { act, fireEvent, render, screen, within, type RenderResult } from "@testing-library/react";
import { toast } from "@heroui/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GitStatusResult, PrData, Project, Thread } from "@/shared/contracts";
import { gitPull, gitPush, gitSync } from "@/renderer/actions/gitActions";
import { openGitReview, showFilesPanel } from "@/renderer/actions/panelActions";
import { openExternalWithFeedback } from "@/renderer/utils/openExternal";
import {
  openNewTerminalTab,
  runProjectAction,
  showTerminalPanel,
  stopProjectAction,
} from "@/renderer/actions/terminalActions";
import { AppProvider } from "@/renderer/components/ui/provider";
import { useAppStore } from "@/renderer/state/appStore";
import { useDevTerminalStore, type DevTerminalTab } from "@/renderer/state/devTerminalStore";
import { useFileEditorStore } from "@/renderer/state/fileEditorStore";
import { resolvePrKey } from "@/renderer/state/gitSelectors";
import { useGitStore } from "@/renderer/state/gitStore";
import {
  __resetProjectRepositoriesForTest,
  useProjectRepositoriesStore,
} from "@/renderer/state/projectRepositories/projectRepositoriesStore";
import { testRepositories, testRepository } from "@/renderer/testUtils/repositories";
import { useNotesStore } from "@/renderer/state/notesStore";
import { usePanelStore } from "@/renderer/state/panelStore";
import { useGitReviewActionStore } from "@/renderer/state/gitReviewActionStore";
import { ThreadInfoPreview } from "./ThreadInfoButton";
import { ThreadToolPreview } from "./ThreadToolRailPreviews";

const bridge = vi.hoisted(() => ({
  revealProjectEntry: vi.fn<(input: { projectLocation: unknown; path: string }) => Promise<void>>(
    async () => undefined,
  ),
}));
const runtimeCaps = vi.hoisted(() => ({ nativeShell: true }));

vi.mock("@/renderer/bridge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/bridge")>()),
  readBridge: () => bridge,
}));

vi.mock("@/renderer/clientRuntime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/clientRuntime")>()),
  hasClientCapability: (capability: string) =>
    capability === "nativeShell" ? runtimeCaps.nativeShell : false,
}));

vi.mock("@/renderer/utils/openExternal", () => ({
  openExternalWithFeedback: vi.fn<(url: string) => void>(),
}));

vi.mock("@/renderer/actions/gitActions", () => ({
  gitPush: vi.fn<(projectId: string, worktreePath?: string) => void>(),
  gitPull: vi.fn<(projectId: string, worktreePath?: string) => void>(),
  gitSync: vi.fn<(projectId: string, worktreePath?: string) => void>(),
}));

vi.mock("@/renderer/actions/panelActions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/actions/panelActions")>()),
  openGitReview: vi.fn<(projectId: string, worktreePath?: string, origin?: string) => void>(),
  showFilesPanel: vi.fn<(projectId: string, worktreePath?: string) => void>(),
}));

vi.mock("@/renderer/actions/terminalActions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/actions/terminalActions")>()),
  openNewTerminalTab: vi.fn<(projectId: string, worktreePath?: string) => void>(),
  runProjectAction: vi.fn<(projectId: string, actionId: string, worktreePath?: string) => void>(),
  showTerminalPanel: vi.fn<(projectId: string, worktreePath?: string) => void>(),
  stopProjectAction: vi.fn<(projectId: string, actionId: string, worktreePath?: string) => void>(),
}));

const project: Project = {
  id: "project-1",
  name: "Repository",
  location: { kind: "posix", path: "/repo" },
  createdAt: "2026-10-19",
} as Project;

const thread: Thread = {
  id: "thread-1",
  projectId: project.id,
  title: "Preview thread",
  agentKind: "codex",
  config: { model: "gpt-5.4" },
  status: "idle",
  attention: "none",
  canResumeWithConfig: true,
  archived: false,
  done: false,
  starred: false,
  createdAt: "2026-10-19",
  updatedAt: "2026-10-19",
};

const WORKTREE = "/repo/.poracode/worktrees/feature";

function gitStatus(overrides: Partial<GitStatusResult> = {}): GitStatusResult {
  return {
    isRepo: true,
    branch: "feature/rail",
    tracking: "origin/feature/rail",
    hasRemote: true,
    remoteInfo: null,
    ahead: 0,
    behind: 0,
    staged: [],
    unstaged: [],
    totalInsertions: 0,
    totalDeletions: 0,
    ...overrides,
  };
}

const change = (path: string, staged: boolean) => ({
  path,
  status: "M",
  staged,
  insertions: 0,
  deletions: 0,
});

function renderPreview(toolId: string, worktreePath?: string): RenderResult {
  return render(
    <AppProvider>
      <ThreadToolPreview
        toolId={toolId}
        threadId={thread.id}
        projectId={project.id}
        worktreePath={worktreePath}
      />
    </AppProvider>,
  );
}

function rowValue(label: string): HTMLElement {
  const term = screen.getByText(label, { selector: "dt" });
  const value = term.parentElement?.querySelector("dd");
  if (!value) throw new Error(`no value for ${label}`);
  return value;
}

function terminalTab(id: string, overrides: Partial<DevTerminalTab> = {}): DevTerminalTab {
  return { id, title: `Shell ${id}`, createdAt: "2026-10-19", projectId: project.id, ...overrides };
}

const initialNotesRefresh = useNotesStore.getState().refresh;
const initialNotesActions = {
  addTodo: useNotesStore.getState().addTodo,
  toggleTodo: useNotesStore.getState().toggleTodo,
};

function button(name: string | RegExp): HTMLElement {
  return screen.getByRole("button", { name });
}

function itemTexts(container: HTMLElement): string[] {
  return [...container.querySelectorAll("li")].map((item) => item.textContent ?? "");
}

beforeEach(() => {
  vi.clearAllMocks();
  runtimeCaps.nativeShell = true;
  bridge.revealProjectEntry.mockResolvedValue(undefined);
  useAppStore.setState({ projects: [project], threads: [thread], runtimeContextByThread: {} });
  useGitStore.setState({
    statuses: {},
    worktreeStatuses: {},
    worktreeSourceInfo: {},
    prData: {},
    prDetails: {},
    ghAvailable: {},
  });
  useGitReviewActionStore.setState({ panels: {} });
  useDevTerminalStore.setState({ tabs: [], runningTabs: {}, streamingTabs: {} });
  useFileEditorStore.setState({ rootContext: null, tabs: [], activePath: null, overlayMode: null });
  useNotesStore.setState({ byProject: {}, refresh: initialNotesRefresh });
  usePanelStore.setState({
    deviceWorkspaceThreadId: null,
    rightPanelSplit: null,
    bottomPanelDocks: { left: null, right: null },
  });
});

afterEach(() => {
  useNotesStore.setState({ refresh: initialNotesRefresh, ...initialNotesActions });
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function expectOnlyHeader(container: HTMLElement, title: string) {
  expect(screen.getByText(title)).toBeInTheDocument();
  expect(container.querySelector("dl")).toBeNull();
  expect(container.querySelector("p")).toBeNull();
}

describe("Git preview", () => {
  it("shows branch, changed files with line counts, sync, conflicts, and the PR", () => {
    useGitStore.setState({
      worktreeStatuses: {
        [WORKTREE]: gitStatus({
          staged: [change("a.ts", true), change("b.ts", true)],
          unstaged: [change("a.ts", false), change("c.ts", false)],
          totalInsertions: 12,
          totalDeletions: 3,
          ahead: 2,
          behind: 0,
          conflictFiles: [change("c.ts", false)],
        }),
      },
      prData: {
        [WORKTREE]: {
          number: 42,
          state: "open",
          title: "Rail previews",
          url: "https://example.test/pr/42",
          baseBranch: "master",
          isDraft: false,
          checksStatus: "SUCCESS",
          updatedAt: "2026-10-19",
        } satisfies PrData,
      },
    });
    renderPreview("git", WORKTREE);

    expect(screen.getByText("Git")).toBeInTheDocument();
    expect(rowValue("Branch")).toHaveTextContent("feature/rail");
    expect(rowValue("Changes")).toHaveTextContent("3 files+12-3");
    expect(rowValue("Sync")).toHaveTextContent(/^↑2$/);
    expect(rowValue("Conflicts")).toHaveTextContent("1");
    const pr = rowValue("Pull request");
    expect(pr).toHaveTextContent("#42 Checks passed");
    expect(within(pr).getByText("Checks passed")).toHaveClass("text-success");
    expect(itemTexts(document.body)).toEqual(["c.ts", "a.ts", "b.ts"]);
    expect(screen.getByText("Rail previews")).toBeInTheDocument();
    expect(screen.getByText("master ← feature/rail")).toBeInTheDocument();

    fireEvent.click(button("Push (2)"));
    expect(gitPush).toHaveBeenCalledExactlyOnceWith(project.id, WORKTREE);
    fireEvent.click(button("Open PR #42"));
    expect(openExternalWithFeedback).toHaveBeenCalledExactlyOnceWith("https://example.test/pr/42");
    expect(screen.queryByRole("button", { name: "Create Pull Request" })).toBeNull();
  });

  it("shows the base, changed-file lines, merge state, fetch problem, and PR details", () => {
    const files = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"].map((path, index) => ({
      ...change(`src/deep/${path}`, false),
      insertions: index,
      deletions: 0,
    }));
    useGitStore.setState({
      worktreeStatuses: {
        [WORKTREE]: gitStatus({
          unstaged: files,
          staged: [{ ...change("src/deep/e.ts", true), insertions: 9 }],
          mergeInProgress: true,
          behind: 3,
          remoteFetchProblem: { remote: "origin", message: "offline", failedAt: "2026-10-19" },
        }),
      },
      worktreeSourceInfo: {
        [WORKTREE]: { sourceBranch: "a".repeat(60), commitsAhead: 4, sourceAhead: 2 },
      },
      prData: {
        [WORKTREE]: {
          number: 9,
          state: "open",
          title: "Card details",
          url: "https://example.test/pr/9",
          baseBranch: "main",
          isDraft: false,
          updatedAt: "2026-10-19",
        },
      },
      prDetails: {
        [`${project.id}#9`]: {
          headBranch: "feature/card",
          checks: [
            { name: "a", state: "COMPLETED", conclusion: "SUCCESS" },
            { name: "b", state: "COMPLETED", conclusion: "SUCCESS" },
            { name: "s", state: "COMPLETED", conclusion: "SKIPPED" },
            { name: "c", state: "COMPLETED", conclusion: "FAILURE" },
            { name: "d", state: "IN_PROGRESS", conclusion: "" },
          ],
        } as never,
      },
    });
    renderPreview("git", WORKTREE);

    const baseRow = rowValue("Base");
    expect(baseRow).toHaveTextContent(`${"a".repeat(60)} · 4 ahead · 2 behind`);
    expect(baseRow.querySelector(".truncate")).toHaveTextContent("a".repeat(60));
    expect(itemTexts(document.body)).toEqual([
      "src/deep/e.ts+9",
      "src/deep/a.ts",
      "src/deep/b.ts+1",
      "+2 more",
    ]);
    expect(screen.getByText("Merge in progress")).toBeInTheDocument();
    expect(screen.getByText("Couldn't fetch from origin")).toBeInTheDocument();
    expect(screen.getByText("Card details")).toBeInTheDocument();
    expect(screen.getByText("main ← feature/card")).toBeInTheDocument();
    expect(screen.getByText("2 passed · 1 failed · 1 running")).toBeInTheDocument();

    fireEvent.click(button("Pull (3)"));
    expect(gitPull).toHaveBeenCalledExactlyOnceWith(project.id, WORKTREE);
  });

  it("offers a first push and Create Pull Request like the sidebar worktree menu", () => {
    useGitStore.setState({
      worktreeStatuses: { [WORKTREE]: gitStatus({ tracking: "" }) },
      ghAvailable: { [project.id]: true },
    });
    const { unmount } = renderPreview("git", WORKTREE);
    expect(button("Push")).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Create Pull Request" })).toBeNull();
    unmount();

    // Pushed and in sync: no sync control, but a pull request can be created.
    useGitStore.setState({ worktreeStatuses: { [WORKTREE]: gitStatus() } });
    renderPreview("git", WORKTREE);
    expect(screen.queryByRole("button", { name: /^(Push|Pull|Sync)/ })).toBeNull();
    fireEvent.click(button("Create Pull Request"));
    expect(openGitReview).toHaveBeenCalledExactlyOnceWith(project.id, WORKTREE, thread.id);
  });

  it("marks sync pending while the scope's git lease is held without dropping focus", () => {
    useGitStore.setState({ worktreeStatuses: { [WORKTREE]: gitStatus({ ahead: 1, behind: 1 }) } });
    useGitReviewActionStore.getState().patch(WORKTREE, { isCommitting: true });
    renderPreview("git", WORKTREE);
    const syncButton = button("Sync");
    expect(syncButton).toHaveAttribute("aria-disabled", "true");
    syncButton.focus();
    expect(syncButton).toHaveFocus();
    fireEvent.click(syncButton);
    expect(gitSync).not.toHaveBeenCalled();
  });

  it("offers only Sync for the main checkout, and only with an upstream and a remote", () => {
    useGitStore.setState({ statuses: { [project.id]: gitStatus({ ahead: 2 }) } });
    const { unmount } = renderPreview("git");
    fireEvent.click(button("Sync"));
    expect(gitSync).toHaveBeenCalledExactlyOnceWith(project.id);
    expect(gitPush).not.toHaveBeenCalled();
    unmount();

    useGitStore.setState({
      statuses: { [project.id]: gitStatus({ ahead: 2, tracking: "", hasRemote: true }) },
    });
    const second = renderPreview("git");
    expect(screen.queryByRole("button", { name: "Sync" })).toBeNull();
    second.unmount();

    useGitStore.setState({ statuses: { [project.id]: gitStatus({ ahead: 2, hasRemote: false }) } });
    renderPreview("git");
    expect(screen.queryByRole("button", { name: "Sync" })).toBeNull();
  });

  it("leaves pushing to the Git panel in a project with several repositories", () => {
    useProjectRepositoriesStore.setState({
      entries: {
        [project.id]: {
          loading: false,
          data: testRepositories("superproject", [testRepository(""), testRepository("api")]),
        },
      },
    });
    useGitStore.setState({ statuses: { [project.id]: gitStatus({ ahead: 2 }) } });
    renderPreview("git");
    expect(screen.queryByRole("button", { name: "Sync" })).toBeNull();
    __resetProjectRepositoriesForTest();
  });

  it("shows only the file count for a summary-detail status that reports 0/0", () => {
    useGitStore.setState({
      statuses: {
        [project.id]: gitStatus({
          detail: "summary",
          unstaged: [change("only.ts", false)],
          ahead: 0,
          behind: 0,
        } as Partial<GitStatusResult>),
      },
    });
    renderPreview("git");

    expect(rowValue("Changes")).toHaveTextContent(/^1 file$/);
    expect(screen.queryByText("Sync")).toBeNull();
    expect(screen.queryByText("Conflicts")).toBeNull();
    expect(screen.queryByText("Pull request")).toBeNull();
  });

  it("reports a clean tree, both sync directions, and hides a closed PR", () => {
    useGitStore.setState({
      statuses: { [project.id]: gitStatus({ ahead: 1, behind: 4 }) },
      prData: {
        [resolvePrKey(project.id, undefined)]: {
          number: 7,
          state: "closed",
          title: "Old",
          url: "https://example.test/pr/7",
          baseBranch: "master",
          isDraft: false,
          updatedAt: "2026-10-19",
        },
      },
    });
    renderPreview("git");
    expect(rowValue("Changes")).toHaveTextContent(/^Clean$/);
    expect(rowValue("Sync")).toHaveTextContent("↑1 ↓4");
    expect(screen.queryByText("Pull request")).toBeNull();
  });

  it("says when the scope is not a repository, and shows only the header before status loads", () => {
    useGitStore.setState({ statuses: { [project.id]: gitStatus({ isRepo: false }) } });
    const { unmount } = renderPreview("git");
    expect(screen.getByText("Not a Git repository")).toBeInTheDocument();
    expect(screen.queryByText("Branch")).toBeNull();
    unmount();

    useGitStore.setState({ statuses: {} });
    expectOnlyHeader(renderPreview("git").container, "Git");
  });

  it("shows merge queue position, ejection alert, stack chip, and linked PR rows", () => {
    const links = [
      {
        projectId: project.id,
        repository: "owner/repo",
        number: 42,
        url: "https://example.test/pr/42",
        source: "created" as const,
        title: "Primary queued PR",
        state: "open" as const,
        isDraft: false,
        isInMergeQueue: true,
        mergeQueue: { state: "awaiting-checks" as const, position: 1 },
        stack: { kind: "native" as const, number: 4, position: 2, size: 3, base: "main" },
        linkedAt: "2026-10-19",
        updatedAt: "2026-10-19",
      },
      {
        projectId: project.id,
        repository: "owner/repo",
        number: 43,
        url: "https://example.test/pr/43",
        source: "manual" as const,
        title: "Follow-up layer",
        state: "open" as const,
        isDraft: false,
        isInMergeQueue: true,
        mergeQueue: { state: "queued" as const, position: 2 },
        stack: { kind: "native" as const, number: 4, position: 3, size: 3, base: "main" },
        linkedAt: "2026-10-19",
        updatedAt: "2026-10-19",
      },
      {
        projectId: project.id,
        repository: "owner/repo",
        number: 44,
        url: "https://example.test/pr/44",
        source: "manual" as const,
        title: "Third linked PR",
        state: "merged" as const,
        isDraft: false,
        linkedAt: "2026-10-19",
        updatedAt: "2026-10-19",
      },
      {
        projectId: project.id,
        repository: "owner/repo",
        number: 45,
        url: "https://example.test/pr/45",
        source: "manual" as const,
        title: "Fourth linked PR",
        state: "open" as const,
        isDraft: false,
        linkedAt: "2026-10-19",
        updatedAt: "2026-10-19",
      },
      {
        projectId: project.id,
        repository: "owner/repo",
        number: 46,
        url: "https://example.test/pr/46",
        source: "manual" as const,
        title: "Fifth linked PR",
        state: "open" as const,
        isDraft: false,
        linkedAt: "2026-10-19",
        updatedAt: "2026-10-19",
      },
    ];
    useAppStore.setState({ threads: [{ ...thread, pullRequests: links }] });
    useGitStore.setState({
      worktreeStatuses: { [WORKTREE]: gitStatus() },
      prData: {
        [WORKTREE]: {
          number: 42,
          state: "open",
          title: "Primary queued PR",
          url: "https://example.test/pr/42",
          baseBranch: "main",
          isDraft: false,
          isInMergeQueue: true,
          mergeQueue: { state: "awaiting-checks", position: 1 },
          stack: { kind: "native", number: 4, position: 2, size: 3, base: "main" },
          updatedAt: "2026-10-19",
        },
      },
      prDetails: {
        [`${project.id}#42`]: {
          headBranch: "feature/rail",
          isInMergeQueue: true,
          mergeQueue: { state: "awaiting-checks", position: 1 },
        } as never,
      },
    });
    const first = renderPreview("git", WORKTREE);
    expect(rowValue("Pull request")).toHaveTextContent("#42 Queued #12/3");
    expect(rowValue("Pull requests")).toHaveTextContent("4");
    expect(screen.getByText("+1 more")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Follow-up layer/ }));
    expect(usePanelStore.getState().prReviewContext).toEqual({
      projectId: project.id,
      prNumber: 43,
      prKey: `__review:${project.id}#43`,
      skipLocalSync: true,
    });
    first.unmount();

    // Ejected state when no longer queued
    useGitStore.setState({
      prData: {
        [WORKTREE]: {
          number: 42,
          state: "open",
          title: "Primary ejected PR",
          url: "https://example.test/pr/42",
          baseBranch: "main",
          isDraft: false,
          isInMergeQueue: false,
          updatedAt: "2026-10-19",
        },
      },
      prDetails: {
        [`${project.id}#42`]: {
          headBranch: "feature/rail",
          isInMergeQueue: false,
          mergeQueueRemoval: {
            id: "rm-1",
            removedAt: "2026-10-19T00:00:00.000Z",
            reason: "checks-failed",
          },
        } as never,
      },
    });
    renderPreview("git", WORKTREE);
    expect(screen.getByText("Removed from merge queue: checks failed")).toBeInTheDocument();
  });
});

describe("Files preview", () => {
  it("shows the project root without open tabs from another scope", () => {
    useFileEditorStore.setState({
      rootContext: {
        projectId: project.id,
        projectName: project.name,
        projectLocation: project.location,
        rootLabel: "feature",
        worktreePath: WORKTREE,
      },
      tabs: ["/repo/a.ts"],
      activePath: "/repo/a.ts",
    });
    const { container } = renderPreview("files");

    expect(rowValue("Root")).toHaveTextContent("/repo");
    expect(within(rowValue("Root")).getByRole("button", { name: "Copy" })).toBeInTheDocument();
    expect(container.querySelector("li")).toBeNull();
    expect(screen.queryByText("Open tabs")).toBeNull();
    fireEvent.click(button("Reveal in File Explorer"));
    expect(bridge.revealProjectEntry).toHaveBeenCalledExactlyOnceWith({
      projectLocation: project.location,
      path: "",
    });
  });

  it("lists up to four tabs of the matching scope, opens the modal editor, and undocks files", () => {
    const tabs = ["a", "b", "c", "d", "e"].map((name) => `${WORKTREE}/src/${name}.ts`);
    usePanelStore.setState({ bottomPanelDocks: { left: "files", right: null } });
    useFileEditorStore.setState({
      rootContext: {
        projectId: project.id,
        projectName: project.name,
        projectLocation: project.location,
        rootLabel: "feature",
        worktreePath: WORKTREE,
      },
      tabs,
      activePath: tabs[1]!,
      overlayMode: null,
    });
    renderPreview("files", WORKTREE);

    expect(rowValue("Root")).toHaveTextContent(WORKTREE);
    expect(screen.queryByText("Active")).toBeNull();
    expect(button("b.ts")).toHaveAttribute("aria-current", "true");
    expect(button("a.ts")).not.toHaveAttribute("aria-current");
    expect(screen.queryByRole("button", { name: "e.ts" })).toBeNull();
    expect(screen.getByText("+1 more")).toBeInTheDocument();

    fireEvent.click(button("c.ts"));
    expect(showFilesPanel).toHaveBeenCalledExactlyOnceWith(project.id, WORKTREE);
    expect(useFileEditorStore.getState()).toMatchObject({
      activePath: tabs[2],
      overlayMode: "modal",
    });
    expect(usePanelStore.getState().bottomPanelDocks.left).toBeNull();
  });

  it("omits reveal for paired hosts or browser clients, and surfaces reveal errors", async () => {
    const danger = vi.spyOn(toast, "danger").mockImplementation(() => "");
    useAppStore.setState({ projects: [{ ...project, remoteServerId: "host-2" }] });
    const remote = renderPreview("files");
    expect(screen.queryByRole("button", { name: "Reveal in File Explorer" })).toBeNull();
    remote.unmount();

    useAppStore.setState({ projects: [project] });
    runtimeCaps.nativeShell = false;
    const browser = renderPreview("files");
    expect(screen.queryByRole("button", { name: "Reveal in File Explorer" })).toBeNull();
    browser.unmount();

    runtimeCaps.nativeShell = true;
    bridge.revealProjectEntry.mockRejectedValueOnce(new Error("Finder unavailable"));
    renderPreview("files");
    fireEvent.click(button("Reveal in File Explorer"));
    await vi.waitFor(() => expect(danger).toHaveBeenCalledWith("Finder unavailable"));
  });
});

describe("Terminal preview", () => {
  it("says when no terminals are open for this scope and still offers a new one", () => {
    useDevTerminalStore.setState({
      tabs: [
        terminalTab("wt", { worktreePath: WORKTREE }),
        terminalTab("other", { projectId: "x" }),
      ],
    });
    renderPreview("terminal");
    expect(screen.getByText("No terminals open")).toBeInTheDocument();
    fireEvent.click(button("New terminal"));
    expect(openNewTerminalTab).toHaveBeenCalledExactlyOnceWith(project.id, undefined);
  });

  it("lists up to four scoped tabs with running state and opens the pressed tab", () => {
    useDevTerminalStore.setState({
      tabs: [
        terminalTab("1", { worktreePath: WORKTREE }),
        terminalTab("2", { worktreePath: WORKTREE, splitId: "2b" }),
        terminalTab("root", { title: "Root shell" }),
        terminalTab("3", { worktreePath: WORKTREE }),
        terminalTab("4", { worktreePath: WORKTREE }),
        terminalTab("5", { worktreePath: WORKTREE }),
        terminalTab("6", { worktreePath: WORKTREE }),
      ],
      runningTabs: { "1": true },
      streamingTabs: { "2b": true },
    });
    const { container } = renderPreview("terminal", WORKTREE);

    expect(itemTexts(container)).toEqual([
      "Shell 1Running",
      "Shell 2Running",
      "Shell 3",
      "Shell 4",
    ]);
    expect(button("Shell 1, Running")).toBeInTheDocument();
    expect(screen.queryByText("Root shell")).toBeNull();
    expect(screen.getByText("+2 more")).toBeInTheDocument();

    fireEvent.click(button("Shell 3"));
    expect(showTerminalPanel).toHaveBeenCalledExactlyOnceWith(project.id, WORKTREE, "3");
  });

  it("runs or stops up to three project actions for this scope", () => {
    const actions = ["dev", "test", "lint", "build"].map((id) => ({
      id,
      name: id,
      command: `bun run ${id}`,
    }));
    useAppStore.setState({ projects: [{ ...project, scripts: { actions } }] });
    useDevTerminalStore.setState({
      tabs: [terminalTab("run-test", { worktreePath: WORKTREE, runActionId: "test" })],
      runningTabs: { "run-test": true },
    });
    renderPreview("terminal", WORKTREE);

    expect(screen.queryByRole("button", { name: "Run build" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Run test" })).toBeNull();
    fireEvent.click(button("Run dev"));
    expect(runProjectAction).toHaveBeenCalledExactlyOnceWith(project.id, "dev", WORKTREE);
    fireEvent.click(button("Stop test"));
    expect(stopProjectAction).toHaveBeenCalledExactlyOnceWith(project.id, "test", WORKTREE);
  });
});

describe("Notes preview", () => {
  it("summarizes to-dos, toggles open ones, moves focus cleanly, adds a to-do, and guards IME", () => {
    const toggleTodo = vi.fn<typeof initialNotesActions.toggleTodo>((pid, id) =>
      initialNotesActions.toggleTodo(pid, id),
    );
    const addTodo = vi.fn<typeof initialNotesActions.addTodo>();
    useNotesStore.setState({
      toggleTodo,
      addTodo,
      byProject: {
        [project.id]: {
          status: "ready",
          doc: {
            type: "doc",
            content: [
              { type: "paragraph" },
              { type: "paragraph", content: [{ type: "text", text: "Ship rail previews" }] },
            ],
          },
          todos: [
            { id: "a", text: "Write tests", done: false, createdAt: "2026-10-19" },
            { id: "b", text: "Done item", done: true, createdAt: "2026-10-19" },
            { id: "c", text: "Take screenshots", done: false, createdAt: "2026-10-19" },
            { id: "d", text: "Update catalogs", done: false, createdAt: "2026-10-19" },
            { id: "e", text: "Fourth open", done: false, createdAt: "2026-10-19" },
            { id: "f", text: "Fifth open", done: false, createdAt: "2026-10-19" },
          ],
        },
      },
    });
    const refresh = vi.fn<typeof initialNotesRefresh>();
    useNotesStore.setState({ refresh });
    const { container } = renderPreview("notes");

    expect(rowValue("To-dos")).toHaveTextContent("5 open · 1 done");
    expect(itemTexts(container)).toEqual([
      "Write tests",
      "Take screenshots",
      "Update catalogs",
      "Fourth open",
    ]);
    expect(rowValue("Note")).toHaveTextContent("Ship rail previews");
    expect(refresh).not.toHaveBeenCalled();

    const checks = screen.getAllByRole("button", { name: "Mark as done" });
    expect(checks).toHaveLength(4);
    expect(checks[0]).not.toHaveAttribute("title");
    expect(checks[0]).toHaveAccessibleDescription("Write tests");

    act(() => checks[1]!.focus());
    fireEvent.click(checks[1]!);
    expect(toggleTodo).toHaveBeenCalledExactlyOnceWith(project.id, "c");
    const nextChecks = screen.getAllByRole("button", { name: "Mark as done" });
    expect(nextChecks[1]).toHaveAccessibleDescription("Update catalogs");
    expect(nextChecks[1]).toHaveFocus();

    const input = screen.getByPlaceholderText("Add a to-do…");
    fireEvent.change(input, { target: { value: "  " } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(addTodo).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: "にほ" } });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(addTodo).not.toHaveBeenCalled();
    expect(input).toHaveValue("にほ");

    fireEvent.change(input, { target: { value: " New task " } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(addTodo).toHaveBeenCalledExactlyOnceWith(project.id, "New task");
    expect(input).toHaveValue("");
  });

  it("moves focus to the add input when the last open to-do is checked off", () => {
    useNotesStore.setState({
      byProject: {
        [project.id]: {
          status: "ready",
          doc: null,
          todos: [{ id: "only", text: "Only", done: false, createdAt: "2026-10-19" }],
        },
      },
    });
    renderPreview("notes");
    expect(rowValue("To-dos")).toHaveTextContent(/^1 open$/);
    expect(screen.queryByText("Note")).toBeNull();

    const check = screen.getByRole("button", { name: "Mark as done" });
    act(() => check.focus());
    fireEvent.click(check);
    expect(screen.getByPlaceholderText("Add a to-do…")).toHaveFocus();
  });

  it("says when a ready project has no notes and still takes a to-do", () => {
    useNotesStore.setState({
      byProject: { [project.id]: { status: "ready", doc: { type: "doc" }, todos: [] } },
    });
    renderPreview("notes");
    expect(screen.getByText("No notes yet")).toBeInTheDocument();
    expect(screen.getByPlaceholderText("Add a to-do…")).toBeInTheDocument();
  });

  it("disables edits and offers Load saved notes on conflict, and hides edits while non-ready", () => {
    const refresh = vi.fn<typeof initialNotesRefresh>();
    useNotesStore.setState({
      refresh,
      byProject: {
        [project.id]: {
          status: "ready",
          conflict: true,
          doc: null,
          todos: [{ id: "a", text: "Local edit", done: false, createdAt: "2026-10-19" }],
        },
      },
    });
    const conflictView = renderPreview("notes");
    expect(
      screen.getByText("Project Notes changed elsewhere. Your draft is still here."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Mark as done" })).toBeNull();
    expect(screen.queryByPlaceholderText("Add a to-do…")).toBeNull();
    fireEvent.click(button("Load saved notes"));
    expect(refresh).toHaveBeenCalledExactlyOnceWith(project.id, true);
    conflictView.unmount();

    useNotesStore.setState({
      byProject: {
        [project.id]: {
          status: "error",
          doc: null,
          todos: [{ id: "a", text: "Cached", done: false, createdAt: "2026-10-19" }],
        },
      } as never,
    });
    const { container } = renderPreview("notes");
    expect(itemTexts(container)).toEqual(["Cached"]);
    expect(screen.queryByRole("button", { name: "Mark as done" })).toBeNull();
    expect(screen.queryByPlaceholderText("Add a to-do…")).toBeNull();
  });

  it("quietly loads unloaded notes once and never refreshes a loading entry", () => {
    const refresh = vi.fn<typeof initialNotesRefresh>();
    useNotesStore.setState({ refresh });
    const { unmount } = renderPreview("notes");
    expect(refresh).toHaveBeenCalledExactlyOnceWith(project.id, false, { quiet: true });
    expect(screen.queryByText("No notes yet")).toBeNull();
    unmount();

    refresh.mockClear();
    useNotesStore.setState({
      byProject: { [project.id]: { status: "loading", doc: null, todos: [] } },
    });
    expectOnlyHeader(renderPreview("notes").container, "Notes");
    expect(refresh).not.toHaveBeenCalled();
  });
});

describe("Devices preview", () => {
  it("describes the workspace, noting when it is open for this thread", () => {
    const { unmount } = renderPreview("devices");
    expect(screen.getByText("Simulators, emulators, and devices")).toBeInTheDocument();
    unmount();

    usePanelStore.setState({ deviceWorkspaceThreadId: thread.id });
    renderPreview("devices");
    expect(screen.getByText("Open for this thread")).toBeInTheDocument();
  });
});

describe("Thread info preview", () => {
  const infoThread: Thread = {
    ...thread,
    worktreePath: WORKTREE,
    worktreeBranch: "feature/rail",
    updatedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
  };

  it("adds model, context, and updated rows with copy feedback on copyable rows", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn<(value: string) => Promise<void>>().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    useAppStore.setState({
      threads: [infoThread],
      runtimeContextByThread: { [thread.id]: { usedTokens: 84_000, maxTokens: 200_000 } },
    });
    renderPreview("thread-info");

    expect(rowValue("Model")).toHaveTextContent("gpt-5.4");
    expect(rowValue("Context")).toHaveTextContent("42% · 84K / 200K");
    expect(rowValue("Updated")).toHaveTextContent("5m");
    const copyBranch = within(rowValue("Branch")).getByRole("button", { name: "Copy" });
    expect(within(rowValue("Worktree")).getByRole("button", { name: "Copy" })).toBeInTheDocument();
    expect(within(rowValue("Workspace")).queryByRole("button")).toBeNull();
    expect(within(rowValue("Model")).queryByRole("button")).toBeNull();

    await act(async () => {
      fireEvent.click(copyBranch);
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledExactlyOnceWith("feature/rail");
    expect(within(rowValue("Branch")).getByRole("button", { name: "Copied" })).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(1500);
    });
    expect(within(rowValue("Branch")).getByRole("button", { name: "Copy" })).toBeInTheDocument();

    writeText.mockRejectedValueOnce(new Error("clipboard denied"));
    await act(async () => {
      fireEvent.click(copyBranch);
      await Promise.resolve();
    });
    expect(within(rowValue("Branch")).getByRole("button", { name: "Copy" })).toBeInTheDocument();
  });

  it("omits an unknown context and shows no copy buttons outside the card", () => {
    useAppStore.setState({ threads: [infoThread] });
    render(
      <AppProvider>
        <ThreadInfoPreview threadId={thread.id} />
      </AppProvider>,
    );
    expect(screen.queryByText("Context")).toBeNull();
    expect(rowValue("Model")).toHaveTextContent("gpt-5.4");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("shows Creating worktree… for git, files, and terminal while worktreePending without reading base checkout", () => {
    useGitStore.setState({
      statuses: {
        [project.id]: gitStatus({ branch: "main", unstaged: [change("src/base.ts", false)] }),
      },
    });
    useFileEditorStore.setState({
      rootContext: { projectId: project.id, worktreePath: undefined } as never,
      tabs: ["/repo/src/base.ts"],
      activePath: "/repo/src/base.ts",
    });
    useDevTerminalStore.setState({
      tabs: [terminalTab("base-term")],
    });

    for (const [toolId, title] of [
      ["git", "Git"],
      ["files", "Files"],
      ["terminal", "Terminal"],
    ] as const) {
      const { unmount } = render(
        <AppProvider>
          <ThreadToolPreview
            toolId={toolId}
            threadId={thread.id}
            projectId={project.id}
            worktreePending
          />
        </AppProvider>,
      );
      expect(screen.getByText(title)).toBeInTheDocument();
      expect(screen.getByText("Creating worktree…")).toBeInTheDocument();
      expect(screen.queryByText("main")).toBeNull();
      expect(screen.queryByText("base.ts")).toBeNull();
      expect(screen.queryByText("Shell base-term")).toBeNull();
      expect(screen.queryByText("/repo")).toBeNull();
      unmount();
    }
  });
});
