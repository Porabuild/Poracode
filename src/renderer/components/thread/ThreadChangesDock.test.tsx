import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ForgeRepository, Project, Thread } from "@/shared/contracts";
import { AppProvider } from "@/renderer/components/ui/provider";
import { useAgentStatusesStore } from "@/renderer/state/agentStatusesStore";
import { useAppStore } from "@/renderer/state/appStore";
import { useGitStore } from "@/renderer/state/gitStore";
import { usePanelStore } from "@/renderer/state/panelStore";
import { ThreadChangesDock } from "./ThreadChangesDock";

const unlinkThreadPullRequestMock = vi.hoisted(() =>
  vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
);
const linkThreadPullRequestMock = vi.hoisted(() =>
  vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
);
const readyMock = vi.hoisted(() => vi.fn<() => Promise<void>>().mockResolvedValue(undefined));
const closeMock = vi.hoisted(() => vi.fn<() => Promise<void>>().mockResolvedValue(undefined));
const reopenMock = vi.hoisted(() => vi.fn<() => Promise<void>>().mockResolvedValue(undefined));
const updateBranchMock = vi.hoisted(() =>
  vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
);
const mergeMock = vi.hoisted(() => vi.fn<() => Promise<void>>().mockResolvedValue(undefined));
const convertToDraftMock = vi.hoisted(() =>
  vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
);
const enqueueMock = vi.hoisted(() => vi.fn<() => Promise<void>>().mockResolvedValue(undefined));
const dequeueMock = vi.hoisted(() => vi.fn<() => Promise<void>>().mockResolvedValue(undefined));
const listPrsMock = vi.hoisted(() =>
  vi.fn<() => Promise<{ pullRequests: never[] }>>().mockResolvedValue({ pullRequests: [] }),
);
const ghCreatePrMock = vi.hoisted(() =>
  vi.fn<() => Promise<unknown>>().mockResolvedValue({
    number: 1900,
    state: "open",
    title: "feat/changes-dock",
    url: "https://example.test/pr/1900",
    baseBranch: "main",
    isDraft: false,
    updatedAt: "2026-10-19",
  }),
);
const gitCommitMock = vi.hoisted(() =>
  vi.fn<() => Promise<{ ok: true; hash: string }>>().mockResolvedValue({
    ok: true,
    hash: "deadbeef",
  }),
);
const generateCommitMessageMock = vi.hoisted(() =>
  vi.fn<() => Promise<{ message: string }>>().mockResolvedValue({
    message: "feat: auto generated commit",
  }),
);
const generatePrSummaryMock = vi.hoisted(() =>
  vi.fn<() => Promise<{ title: string; description: string }>>().mockResolvedValue({
    title: "feat: auto generated PR",
    description: "Auto generated PR summary",
  }),
);
const gitPushMock = vi.hoisted(() =>
  vi.fn<() => Promise<{ ok: true }>>().mockResolvedValue({ ok: true }),
);
const gitFetchMock = vi.hoisted(() =>
  vi.fn<() => Promise<{ ok: true }>>().mockResolvedValue({ ok: true }),
);
const getGitStatusMock = vi.hoisted(() =>
  vi.fn<() => Promise<unknown>>().mockResolvedValue({
    isRepo: true,
    hasRemote: true,
    branch: "feat/changes-dock",
    tracking: "origin/feat/changes-dock",
    ahead: 0,
    behind: 0,
    staged: [],
    unstaged: [],
    totalInsertions: 0,
    totalDeletions: 0,
    remoteInfo: null,
  }),
);

vi.mock("@/renderer/actions/threadPrActions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/renderer/actions/threadPrActions")>();
  return {
    ...actual,
    unlinkThreadPullRequest: unlinkThreadPullRequestMock,
    linkThreadPullRequest: linkThreadPullRequestMock,
  };
});

vi.mock("@/renderer/utils/forgeReviews", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/renderer/utils/forgeReviews")>();
  return {
    ...actual,
    reviewClient: () => ({
      ready: readyMock,
      close: closeMock,
      reopen: reopenMock,
      updateBranch: updateBranchMock,
      merge: mergeMock,
      enqueue: enqueueMock,
      dequeue: dequeueMock,
    }),
    scopedReviewClient: () => ({
      convertToDraft: convertToDraftMock,
    }),
  };
});

vi.mock("@/renderer/state/gitRefresh", () => ({
  refreshPrAfterForgeActivity: vi.fn<() => void>(),
}));

vi.mock(import("@/renderer/bridge"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    readBridge: () =>
      ({
        forgeListPullRequestsInState: listPrsMock,
        ghCreatePr: ghCreatePrMock,
        gitCommit: gitCommitMock,
        generateCommitMessage: generateCommitMessageMock,
        generatePrSummary: generatePrSummaryMock,
        gitPush: gitPushMock,
        gitFetch: gitFetchMock,
        getGitStatus: getGitStatusMock,
      }) as unknown as ReturnType<typeof actual.readBridge>,
  };
});

const project: Project = {
  id: "p1",
  name: "Poracode",
  location: { kind: "posix", path: "/repo" },
  createdAt: "2026-10-19",
};

const thread: Thread = {
  id: "t1",
  projectId: "p1",
  title: "Changes dock thread",
  agentKind: "codex",
  config: { model: "test" },
  status: "idle",
  attention: "none",
  canResumeWithConfig: false,
  presentationMode: "gui",
  archived: false,
  done: false,
  starred: false,
  worktreePath: "/repo/wt-1",
  worktreeBranch: "feat/changes-dock",
  createdAt: "2026-10-19",
  updatedAt: "2026-10-19",
};

const mockCommitGenAgent = {
  kind: "codex",
  installed: true,
  authState: "ready",
  version: "1.0.0",
  capabilities: {
    models: [{ id: "gpt-5.4", label: "GPT-5.4" }],
    modelEfforts: {},
    efforts: [],
    defaultEffort: "",
    supportsOneShot: true,
  },
} as never;

describe("ThreadChangesDock", () => {
  beforeEach(() => {
    unlinkThreadPullRequestMock.mockClear();
    linkThreadPullRequestMock.mockClear();
    readyMock.mockClear();
    closeMock.mockClear();
    reopenMock.mockClear();
    updateBranchMock.mockClear();
    mergeMock.mockClear();
    convertToDraftMock.mockClear();
    enqueueMock.mockClear();
    dequeueMock.mockClear();
    listPrsMock.mockClear();
    ghCreatePrMock.mockClear();
    gitCommitMock.mockClear();
    generateCommitMessageMock.mockClear();
    generatePrSummaryMock.mockClear();
    gitPushMock.mockClear();
    gitFetchMock.mockClear();
    getGitStatusMock.mockClear();
    useAgentStatusesStore.setState({
      agentStatuses: [mockCommitGenAgent],
      wslAgentStatuses: [],
    });
    usePanelStore.setState({
      prReviewContext: null,
      gitReviewContext: null,
      gitReviewAsPanel: false,
      rightPanelTab: "docks",
    });
    useGitStore.setState({
      ghAvailable: { p1: true },
      prData: {},
      prDetails: {},
      statuses: {},
      worktreeSourceInfo: {
        "/repo/wt-1": { sourceBranch: "origin/main", commitsAhead: 2, sourceAhead: 0 },
      },
      worktreeStatuses: {
        "/repo/wt-1": {
          isRepo: true,
          hasRemote: true,
          branch: "feat/changes-dock",
          tracking: "origin/feat/changes-dock",
          ahead: 0,
          behind: 0,
          staged: [],
          unstaged: [],
          totalInsertions: 17,
          totalDeletions: 10,
          remoteInfo: {
            platform: "github",
            owner: "owner",
            repo: "repo",
            url: "https://github.com/owner/repo.git",
          },
        },
      },
    });
  });

  it("renders repo diff row, Create PR split action, linked PRs, checks ratio, overflow, and right-click actions", async () => {
    const links = [1, 2, 3, 4, 5, 6].map((n) => ({
      projectId: "p1",
      repository: "owner/repo",
      number: n,
      url: `https://example.test/pr/${n}`,
      source: "manual" as const,
      title: `Linked PR ${n}`,
      state: (n === 5 ? "merged" : "open") as "open" | "merged",
      isDraft: false,
      ...(n === 6
        ? {
            isInMergeQueue: true,
            mergeQueue: { state: "awaiting-checks" as const, position: 1 },
            stack: { kind: "native" as const, number: 4, position: 2, size: 3, base: "main" },
            additions: 120,
            deletions: 15,
          }
        : {}),
      linkedAt: "2026-10-19",
      updatedAt: "2026-10-19",
    }));
    useAppStore.setState({
      projects: [project],
      threads: [{ ...thread, pullRequests: links }],
    });
    useGitStore.setState({
      prDetails: {
        "p1#6": {
          isInMergeQueue: true,
          mergeQueue: { state: "awaiting-checks", position: 1 },
          additions: 120,
          deletions: 15,
          checks: [
            { name: "lint", state: "COMPLETED", conclusion: "SUCCESS" },
            { name: "build", state: "IN_PROGRESS", conclusion: "" },
          ],
        } as never,
      },
    });

    render(
      <AppProvider>
        <ThreadChangesDock threadId="t1" />
      </AppProvider>,
    );

    const dock = within(screen.getByRole("region", { name: "Changes" }));
    expect(dock.getByText("Poracode")).toBeInTheDocument();
    expect(dock.getByText("+17")).toBeInTheDocument();
    expect(dock.getByText("-10")).toBeInTheDocument();
    expect(dock.getByRole("button", { name: "Commit & Push" })).toBeInTheDocument();
    expect(dock.getByText("Queued #1")).toBeInTheDocument();
    expect(dock.getByText("2/3")).toBeInTheDocument();
    expect(dock.getByText("+120")).toBeInTheDocument();
    expect(dock.getByText("−15")).toBeInTheDocument();
    expect(dock.getByText("1/2")).toBeInTheDocument();
    expect(dock.queryByText("Linked PR 5")).toBeNull();
    expect(dock.queryByRole("button", { name: /Actions for PR/ })).toBeNull();

    fireEvent.click(dock.getByRole("button", { name: /Show more/ }));
    expect(dock.getByText("Linked PR 5")).toBeInTheDocument();

    const pr6Row = dock.getByRole("button", { name: /Linked PR 6/ });
    expect(pr6Row.className).toContain("rounded-3xl");
    fireEvent.click(pr6Row);
    expect(usePanelStore.getState().prReviewContext).toEqual({
      projectId: "p1",
      prNumber: 6,
      prKey: "__review:p1#6",
      skipLocalSync: true,
    });

    fireEvent.contextMenu(pr6Row, { clientX: 120, clientY: 160 });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Remove from merge queue" }));
    await waitFor(() =>
      expect(dequeueMock).toHaveBeenCalledWith({ projectLocation: project.location, prNumber: 6 }),
    );

    const pr4Row = dock.getByRole("button", { name: /Linked PR 4/ });
    fireEvent.contextMenu(pr4Row, { clientX: 120, clientY: 220 });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Add to merge queue" }));
    await waitFor(() =>
      expect(enqueueMock).toHaveBeenCalledWith({ projectLocation: project.location, prNumber: 4 }),
    );

    fireEvent.contextMenu(pr6Row, { clientX: 120, clientY: 160 });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Unlink from thread" }));
    await waitFor(() =>
      expect(unlinkThreadPullRequestMock).toHaveBeenCalledWith({
        threadId: "t1",
        projectId: "p1",
        repository: "owner/repo",
        prNumber: 6,
      }),
    );

    fireEvent.click(dock.getByRole("button", { name: "More actions" }));
    expect(await screen.findByRole("menuitem", { name: "Commit & Create PR" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Create PR" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Create Draft PR" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Open Git" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "Link PR…" }));
    await waitFor(() => expect(listPrsMock).toHaveBeenCalled());
  });

  it("falls back to live branch PR without unlink, offers Open Git opt-in, and opens the Git panel for this thread", async () => {
    useAppStore.setState({
      projects: [project],
      threads: [thread],
    });
    useGitStore.setState({
      worktreeStatuses: {
        "/repo/wt-1": {
          isRepo: true,
          hasRemote: true,
          branch: "feat/changes-dock",
          tracking: "origin/feat/changes-dock",
          ahead: 0,
          behind: 0,
          staged: [],
          unstaged: [],
          totalInsertions: 0,
          totalDeletions: 0,
          remoteInfo: {
            platform: "github",
            owner: "owner",
            repo: "repo",
            url: "https://github.com/owner/repo.git",
          },
        },
      },
      prData: {
        "/repo/wt-1": {
          number: 77,
          state: "open",
          title: "Live branch PR",
          url: "https://example.test/pr/77",
          baseBranch: "main",
          isDraft: false,
          isInMergeQueue: true,
          mergeQueue: { state: "queued", position: 2 },
          updatedAt: "2026-10-19",
        },
      },
      prDetails: {
        "p1#77": {
          isInMergeQueue: true,
          mergeQueue: { state: "queued", position: 2 },
          additions: 9,
          deletions: 3,
        } as never,
      },
    });

    render(
      <AppProvider>
        <ThreadChangesDock threadId="t1" />
      </AppProvider>,
    );

    const dock = within(screen.getByRole("region", { name: "Changes" }));
    expect(dock.getByText("Live branch PR")).toBeInTheDocument();
    expect(dock.getByText("Queued #2")).toBeInTheDocument();
    expect(dock.getByRole("button", { name: "Open Git" })).toBeInTheDocument();
    expect(dock.getByRole("button", { name: "More actions (#77)" })).toBeInTheDocument();
    fireEvent.click(dock.getByRole("button", { name: "More actions" }));
    expect(await screen.findByRole("menuitem", { name: "Link PR…" })).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("menuitem", { name: "Link PR…" }), { key: "Escape" });
    fireEvent.click(dock.getByRole("button", { name: "Open Git" }));
    expect(usePanelStore.getState().gitReviewContext).toEqual({
      projectId: "p1",
      worktreePath: "/repo/wt-1",
      originComposerId: "t1",
    });
  });

  it("delivers Ready for review, Create PR, and Push & Create PR as the primary next action", async () => {
    useAppStore.setState({
      projects: [project],
      threads: [thread],
    });
    // Clean branch with an active draft PR -> primary action is Ready for review.
    useGitStore.setState({
      worktreeStatuses: {
        "/repo/wt-1": {
          isRepo: true,
          hasRemote: true,
          branch: "feat/changes-dock",
          tracking: "origin/feat/changes-dock",
          ahead: 0,
          behind: 0,
          staged: [],
          unstaged: [],
          totalInsertions: 0,
          totalDeletions: 0,
          remoteInfo: {
            platform: "github",
            owner: "owner",
            repo: "repo",
            url: "https://github.com/owner/repo.git",
          },
        },
      },
      prData: {
        "/repo/wt-1": {
          number: 1861,
          state: "draft",
          title: "Draft PR",
          url: "https://example.test/pr/1861",
          baseBranch: "main",
          isDraft: true,
          updatedAt: "2026-10-19",
        },
      },
    });

    const { rerender } = render(
      <AppProvider>
        <ThreadChangesDock threadId="t1" />
      </AppProvider>,
    );

    const dock = within(screen.getByRole("region", { name: "Changes" }));
    expect(dock.getByRole("button", { name: "Open Git" })).toBeInTheDocument();
    fireEvent.click(dock.getByRole("button", { name: "Ready for review (#1861)" }));
    await waitFor(() =>
      expect(readyMock).toHaveBeenCalledWith({ projectLocation: project.location, prNumber: 1861 }),
    );

    // Clean tracked branch with commits ahead and no PR -> primary action is Create PR.
    act(() => {
      useGitStore.setState({
        prData: {},
        worktreeSourceInfo: {
          "/repo/wt-1": { sourceBranch: "origin/main", commitsAhead: 2, sourceAhead: 0 },
        },
      });
    });
    rerender(
      <AppProvider>
        <ThreadChangesDock threadId="t1" />
      </AppProvider>,
    );

    // Clean tracked branch with commits ahead and no PR -> primary action runs automatic Create PR directly (no modal).
    const createPrButton = dock.getByRole("button", { name: "Create PR" });
    expect(createPrButton).toBeInTheDocument();
    fireEvent.click(createPrButton);
    await waitFor(() =>
      expect(ghCreatePrMock).toHaveBeenCalledWith(
        expect.objectContaining({
          branch: "feat/changes-dock",
          baseBranch: "main",
          isDraft: false,
        }),
      ),
    );
    expect(screen.queryByRole("heading", { name: "Create PR" })).toBeNull();

    // Create Draft PR from dropdown also runs directly without opening a custom modal.
    ghCreatePrMock.mockClear();
    act(() => {
      useGitStore.setState({ prData: {} });
    });
    rerender(
      <AppProvider>
        <ThreadChangesDock threadId="t1" />
      </AppProvider>,
    );
    fireEvent.click(dock.getByRole("button", { name: "More actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Create Draft PR" }));
    await waitFor(() =>
      expect(ghCreatePrMock).toHaveBeenCalledWith(
        expect.objectContaining({
          branch: "feat/changes-dock",
          baseBranch: "main",
          isDraft: true,
        }),
      ),
    );
    expect(screen.queryByRole("heading", { name: "Create PR" })).toBeNull();

    // Unpushed commits with no PR -> primary action is Push & Create PR.
    act(() => {
      useGitStore.setState({
        prData: {},
        worktreeStatuses: {
          "/repo/wt-1": {
            isRepo: true,
            hasRemote: true,
            branch: "feat/changes-dock",
            tracking: "",
            ahead: 2,
            behind: 0,
            staged: [],
            unstaged: [],
            totalInsertions: 0,
            totalDeletions: 0,
            remoteInfo: {
              platform: "github",
              owner: "owner",
              repo: "repo",
              url: "https://github.com/owner/repo.git",
            },
          },
        },
      });
    });
    rerender(
      <AppProvider>
        <ThreadChangesDock threadId="t1" />
      </AppProvider>,
    );
    expect(dock.getByRole("button", { name: "Push & Create PR" })).toBeInTheDocument();
  });

  it("controls draft, open, behind, and closed PRs directly from the Changes dock context menu", async () => {
    const githubSource: ForgeRepository = {
      forge: "github",
      host: "https://github.com",
      repository: "owner/repo",
      remote: "origin",
      account: { forge: "github", host: "https://github.com", login: "alice" },
      capabilities: {
        mergeMethods: ["squash", "merge", "rebase"],
        reviewDecisions: ["approve", "request-changes", "comment"],
        draft: true,
        reopen: true,
        updateBranch: true,
        rebaseBranch: true,
        edit: true,
        checks: true,
        reviewThreads: true,
        expectedHeadMerge: true,
        autoMerge: true,
        autoFix: true,
        adminMerge: true,
        convertToDraft: true,
        mergeQueue: true,
      },
    };
    useAppStore.setState({
      projects: [project],
      threads: [
        {
          ...thread,
          pullRequests: [
            {
              projectId: "p1",
              repository: "owner/repo",
              number: 1861,
              url: "https://example.test/pr/1861",
              source: "branch",
              title: "Draft feature PR",
              state: "draft",
              isDraft: true,
              linkedAt: "2026-10-19",
              updatedAt: "2026-10-19",
            },
            {
              projectId: "p1",
              repository: "owner/repo",
              number: 1862,
              url: "https://example.test/pr/1862",
              source: "manual",
              title: "Behind open PR",
              state: "open",
              isDraft: false,
              mergeStateStatus: "BEHIND",
              linkedAt: "2026-10-19",
              updatedAt: "2026-10-19",
            },
            {
              projectId: "p1",
              repository: "owner/repo",
              number: 1863,
              url: "https://example.test/pr/1863",
              source: "manual",
              title: "Closed PR",
              state: "closed",
              isDraft: false,
              linkedAt: "2026-10-19",
              updatedAt: "2026-10-19",
            },
          ],
        },
      ],
    });
    useGitStore.setState({
      prData: {
        "/repo/wt-1": {
          number: 1861,
          state: "draft",
          title: "Draft feature PR",
          url: "https://example.test/pr/1861",
          baseBranch: "main",
          isDraft: true,
          source: githubSource,
          updatedAt: "2026-10-19",
        },
      },
    });

    render(
      <AppProvider>
        <ThreadChangesDock threadId="t1" />
      </AppProvider>,
    );

    const dock = within(screen.getByRole("region", { name: "Changes" }));

    // Draft PR offers Ready for review and Close, never Add to merge queue.
    const draftRow = dock.getByRole("button", { name: /Draft feature PR/ });
    fireEvent.contextMenu(draftRow, { clientX: 120, clientY: 160 });
    expect(screen.queryByRole("menuitem", { name: "Add to merge queue" })).toBeNull();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Ready for review" }));
    await waitFor(() =>
      expect(readyMock).toHaveBeenCalledWith({ projectLocation: project.location, prNumber: 1861 }),
    );

    // Open behind PR offers Update branch, Convert to draft, and Close pull request.
    const openRow = dock.getByRole("button", { name: /Behind open PR/ });
    fireEvent.contextMenu(openRow, { clientX: 120, clientY: 200 });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Update branch" }));
    await waitFor(() =>
      expect(updateBranchMock).toHaveBeenCalledWith({
        projectLocation: project.location,
        prNumber: 1862,
        rebase: false,
      }),
    );

    fireEvent.contextMenu(openRow, { clientX: 120, clientY: 200 });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Convert to draft" }));
    await waitFor(() =>
      expect(convertToDraftMock).toHaveBeenCalledWith({
        projectLocation: project.location,
        prNumber: 1862,
      }),
    );

    fireEvent.contextMenu(openRow, { clientX: 120, clientY: 200 });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Close pull request" }));
    await waitFor(() =>
      expect(closeMock).toHaveBeenCalledWith({ projectLocation: project.location, prNumber: 1862 }),
    );

    // Closed PR offers Reopen pull request.
    const closedRow = dock.getByRole("button", { name: /Closed PR/ });
    fireEvent.contextMenu(closedRow, { clientX: 120, clientY: 240 });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Reopen pull request" }));
    await waitFor(() =>
      expect(reopenMock).toHaveBeenCalledWith({
        projectLocation: project.location,
        prNumber: 1863,
      }),
    );
  });

  it("guards direct commit on conflicts or missing commit-gen, respects staged files, and refreshes git status", async () => {
    useAppStore.setState({
      projects: [project],
      threads: [thread],
    });
    // Merge conflict falls back to Open Git instead of offering direct commit.
    useGitStore.setState({
      worktreeStatuses: {
        "/repo/wt-1": {
          isRepo: true,
          hasRemote: true,
          branch: "feat/changes-dock",
          tracking: "origin/feat/changes-dock",
          ahead: 0,
          behind: 0,
          mergeInProgress: true,
          conflictFiles: [
            { path: "src/a.ts", status: "modified", insertions: 1, deletions: 1 } as never,
          ],
          staged: [],
          unstaged: [
            { path: "src/a.ts", status: "modified", insertions: 1, deletions: 1 } as never,
          ],
          totalInsertions: 1,
          totalDeletions: 1,
          remoteInfo: {
            platform: "github",
            owner: "owner",
            repo: "repo",
            url: "https://github.com/owner/repo.git",
          },
        },
      },
    });
    const { rerender } = render(
      <AppProvider>
        <ThreadChangesDock threadId="t1" />
      </AppProvider>,
    );
    const dock = within(screen.getByRole("region", { name: "Changes" }));
    expect(dock.getByRole("button", { name: "Open Git" })).toBeInTheDocument();

    // Missing commit-gen candidates also falls back to Open Git.
    act(() => {
      useAgentStatusesStore.setState({ agentStatuses: [], wslAgentStatuses: [] });
      useGitStore.setState({
        worktreeStatuses: {
          "/repo/wt-1": {
            isRepo: true,
            hasRemote: true,
            branch: "feat/changes-dock",
            tracking: "origin/feat/changes-dock",
            ahead: 0,
            behind: 0,
            staged: [
              { path: "src/a.ts", status: "modified", insertions: 2, deletions: 0 } as never,
            ],
            unstaged: [
              { path: "src/b.ts", status: "modified", insertions: 3, deletions: 0 } as never,
            ],
            totalInsertions: 5,
            totalDeletions: 0,
            remoteInfo: {
              platform: "github",
              owner: "owner",
              repo: "repo",
              url: "https://github.com/owner/repo.git",
            },
          },
        },
      });
    });
    rerender(
      <AppProvider>
        <ThreadChangesDock threadId="t1" />
      </AppProvider>,
    );
    expect(dock.getByRole("button", { name: "Open Git" })).toBeInTheDocument();

    // With staged + unstaged files and commit-gen available, Commit uses addAll: false and refreshes git status immediately.
    act(() => {
      useAgentStatusesStore.setState({
        agentStatuses: [mockCommitGenAgent],
        wslAgentStatuses: [],
      });
    });
    rerender(
      <AppProvider>
        <ThreadChangesDock threadId="t1" />
      </AppProvider>,
    );
    fireEvent.click(dock.getByRole("button", { name: "More actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Commit" }));
    await waitFor(() =>
      expect(gitCommitMock).toHaveBeenCalledWith(
        expect.objectContaining({
          addAll: false,
          message: "feat: auto generated commit",
        }),
      ),
    );
    await waitFor(() => expect(getGitStatusMock).toHaveBeenCalled());
  });

  it("blocks cross-repo controls, guards PR eligibility on missing target or merged head, and handles non-draft-capable forges", async () => {
    const noDraftSource: ForgeRepository = {
      forge: "bitbucket",
      host: "https://bitbucket.org",
      repository: "owner/repo",
      remote: "origin",
      account: { forge: "bitbucket", host: "https://bitbucket.org", login: "alice" },
      capabilities: {
        mergeMethods: ["squash", "merge"],
        reviewDecisions: ["approve"],
        draft: false,
        reopen: false,
        updateBranch: false,
        rebaseBranch: false,
        edit: true,
        checks: true,
        reviewThreads: true,
        expectedHeadMerge: false,
        autoMerge: false,
        autoFix: false,
        adminMerge: false,
        convertToDraft: true,
        mergeQueue: true,
      },
    };
    useAppStore.setState({
      projects: [project],
      threads: [
        {
          ...thread,
          pullRequests: [
            {
              projectId: "p1",
              repository: "other/external",
              number: 99,
              url: "https://example.test/other/external/pull/99",
              source: "manual",
              title: "External repo PR",
              state: "draft",
              isDraft: true,
              linkedAt: "2026-10-19",
              updatedAt: "2026-10-19",
            },
          ],
        },
      ],
    });
    // No sourceBranch -> PR creation not eligible; cross-repo PR does not become primary control target.
    useGitStore.setState({
      worktreeSourceInfo: {},
      worktreeStatuses: {
        "/repo/wt-1": {
          isRepo: true,
          hasRemote: true,
          branch: "feat/changes-dock",
          tracking: "origin/feat/changes-dock",
          headSha: "same-sha",
          ahead: 0,
          behind: 0,
          staged: [],
          unstaged: [],
          totalInsertions: 0,
          totalDeletions: 0,
          remoteInfo: {
            platform: "github",
            owner: "owner",
            repo: "repo",
            url: "https://github.com/owner/repo.git",
          },
        },
      },
    });
    const { rerender } = render(
      <AppProvider>
        <ThreadChangesDock threadId="t1" />
      </AppProvider>,
    );
    const dock = within(screen.getByRole("region", { name: "Changes" }));
    expect(dock.getByRole("button", { name: "Open Git" })).toBeInTheDocument();

    // Cross-repo PR context menu hides mutation actions.
    fireEvent.contextMenu(dock.getByRole("button", { name: /External repo PR/ }), {
      clientX: 120,
      clientY: 160,
    });
    expect(await screen.findByRole("menuitem", { name: "Open review" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Ready for review" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Close pull request" })).toBeNull();
    fireEvent.keyDown(screen.getByRole("menuitem", { name: "Open review" }), { key: "Escape" });

    // Merged PR with unchanged headSha does not offer Create PR even when sourceBranch exists.
    act(() => {
      useGitStore.setState({
        worktreeSourceInfo: {
          "/repo/wt-1": { sourceBranch: "origin/main", commitsAhead: 2, sourceAhead: 0 },
        },
        prData: {
          "/repo/wt-1": {
            number: 50,
            state: "merged",
            title: "Merged PR",
            url: "https://example.test/pr/50",
            baseBranch: "main",
            headSha: "same-sha",
            isDraft: false,
            updatedAt: "2026-10-19",
          },
        },
      });
    });
    rerender(
      <AppProvider>
        <ThreadChangesDock threadId="t1" />
      </AppProvider>,
    );
    expect(dock.getByRole("button", { name: "Open Git" })).toBeInTheDocument();
    expect(dock.queryByRole("button", { name: "Create PR" })).toBeNull();

    // Draft PR when capabilities.draft === false falls back to Open review without offering Enqueue or Convert to draft.
    act(() => {
      useAppStore.setState({
        projects: [project],
        threads: [thread],
      });
      useGitStore.setState({
        prData: {
          "/repo/wt-1": {
            number: 51,
            state: "draft",
            title: "Forge draft PR",
            url: "https://bitbucket.org/owner/repo/pull-requests/51",
            baseBranch: "main",
            isDraft: true,
            isMergeQueueEnabled: true,
            source: noDraftSource,
            updatedAt: "2026-10-19",
          },
        },
      });
    });
    rerender(
      <AppProvider>
        <ThreadChangesDock threadId="t1" />
      </AppProvider>,
    );
    // Draft PR when capabilities.draft === false renders only the per-row chevron (no Ready, Enqueue, or Convert to draft).
    expect(dock.getByRole("button", { name: "Open Git" })).toBeInTheDocument();
    expect(dock.queryByRole("button", { name: "Ready for review (#51)" })).toBeNull();
    fireEvent.click(dock.getByRole("button", { name: "More actions (#51)" }));
    expect(await screen.findByRole("menuitem", { name: "Close pull request" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Add to merge queue" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Convert to draft" })).toBeNull();
  });

  it("manages multiple PRs independently with per-row quick actions, repo labels, stack indentation, and live branch PR inclusion", async () => {
    useAppStore.setState({
      projects: [project],
      threads: [
        {
          ...thread,
          pullRequests: [
            {
              projectId: "p1",
              repository: "owner/repo",
              number: 201,
              url: "https://example.test/pr/201",
              source: "manual",
              title: "Stack base draft PR",
              state: "draft",
              isDraft: true,
              headBranch: "feat/stack-1",
              baseBranch: "main",
              linkedAt: "2026-10-19",
              updatedAt: "2026-10-19",
            },
            {
              projectId: "p1",
              repository: "owner/repo",
              number: 202,
              url: "https://example.test/pr/202",
              source: "manual",
              title: "Stack child behind PR",
              state: "open",
              isDraft: false,
              mergeStateStatus: "BEHIND",
              headBranch: "feat/stack-2",
              baseBranch: "feat/stack-1",
              linkedAt: "2026-10-19",
              updatedAt: "2026-10-19",
            },
            {
              projectId: "p1",
              repository: "other/external",
              number: 203,
              url: "https://example.test/other/external/pull/203",
              source: "manual",
              title: "Cross-repo linked PR",
              state: "open",
              isDraft: false,
              linkedAt: "2026-10-19",
              updatedAt: "2026-10-19",
            },
          ],
        },
      ],
    });
    useGitStore.setState({
      worktreeStatuses: {
        "/repo/wt-1": {
          isRepo: true,
          hasRemote: true,
          branch: "feat/changes-dock",
          tracking: "origin/feat/changes-dock",
          ahead: 0,
          behind: 0,
          staged: [],
          unstaged: [],
          totalInsertions: 0,
          totalDeletions: 0,
          remoteInfo: {
            platform: "github",
            owner: "owner",
            repo: "repo",
            url: "https://github.com/owner/repo.git",
          },
        },
      },
      // Live branch PR (#204) is NOT in thread.pullRequests yet, and must still appear alongside linked PRs.
      prData: {
        "/repo/wt-1": {
          number: 204,
          state: "open",
          title: "Unlinked live branch PR",
          url: "https://example.test/pr/204",
          baseBranch: "main",
          headSha: "sha-live-204",
          isDraft: false,
          updatedAt: "2026-10-19",
        },
      },
      prDetails: {
        "p1#202": {
          headSha: "sha-linked-202",
          isInMergeQueue: false,
          checks: [],
        } as never,
      },
    });

    render(
      <AppProvider>
        <ThreadChangesDock threadId="t1" />
      </AppProvider>,
    );

    const dock = within(screen.getByRole("region", { name: "Changes" }));

    // With 2+ active controllable PRs on a clean checkout, the repo header stays unambiguous ("Open Git").
    expect(dock.getByRole("button", { name: "Open Git" })).toBeInTheDocument();

    // Live branch PR #204 appears alongside the linked PRs instead of being hidden.
    expect(dock.getByText("Unlinked live branch PR")).toBeInTheDocument();

    // Cross-repo label is shown when multiple repositories are present.
    expect(dock.getByText("other/external")).toBeInTheDocument();

    // Stacked PRs (#201 -> #202) connect vertically along the icon axis without shifting horizontally.
    const parentRowContainer = dock
      .getByRole("button", { name: /Stack base draft PR/ })
      .closest("div");
    const childRowContainer = dock
      .getByRole("button", { name: /Stack child behind PR/ })
      .closest("div");
    expect(parentRowContainer).toHaveAttribute("data-stack-connect-bottom", "true");
    expect(parentRowContainer).not.toHaveAttribute("data-stack-connect-top");
    expect(childRowContainer).toHaveAttribute("data-stack-connect-top", "true");
    expect(childRowContainer).not.toHaveAttribute("data-stack-connect-bottom");
    expect(childRowContainer?.style.marginLeft).toBe("");

    // 1-click inline quick actions work independently on each PR row.
    fireEvent.click(dock.getByRole("button", { name: "Ready for review (#201)" }));
    await waitFor(() =>
      expect(readyMock).toHaveBeenCalledWith({ projectLocation: project.location, prNumber: 201 }),
    );

    fireEvent.click(dock.getByRole("button", { name: "Update branch (#202)" }));
    await waitFor(() =>
      expect(updateBranchMock).toHaveBeenCalledWith({
        projectLocation: project.location,
        prNumber: 202,
        rebase: false,
      }),
    );

    // Per-row More actions button opens the menu for #202 and forwards cached prDetails.headSha on merge.
    fireEvent.click(dock.getByRole("button", { name: "More actions (#202)" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Close pull request" }));
    await waitFor(() =>
      expect(closeMock).toHaveBeenCalledWith({ projectLocation: project.location, prNumber: 202 }),
    );

    // Cross-repo PR (#203) has no inline quick action button.
    expect(dock.queryByRole("button", { name: "Ready for review (#203)" })).toBeNull();
    expect(dock.queryByRole("button", { name: "Update branch (#203)" })).toBeNull();
    expect(dock.queryByRole("button", { name: "Add to merge queue (#203)" })).toBeNull();
  });
});
