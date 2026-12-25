import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Project, Thread } from "@/shared/contracts";
import { AppProvider } from "@/renderer/components/ui/provider";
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
const enqueueMock = vi.hoisted(() => vi.fn<() => Promise<void>>().mockResolvedValue(undefined));
const dequeueMock = vi.hoisted(() => vi.fn<() => Promise<void>>().mockResolvedValue(undefined));
const listPrsMock = vi.hoisted(() =>
  vi.fn<() => Promise<{ pullRequests: never[] }>>().mockResolvedValue({ pullRequests: [] }),
);

vi.mock("@/renderer/actions/threadPrActions", () => ({
  unlinkThreadPullRequest: unlinkThreadPullRequestMock,
  linkThreadPullRequest: linkThreadPullRequestMock,
}));

vi.mock("@/renderer/utils/forgeReviews", () => ({
  reviewClient: () => ({
    enqueue: enqueueMock,
    dequeue: dequeueMock,
  }),
}));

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

describe("ThreadChangesDock", () => {
  beforeEach(() => {
    unlinkThreadPullRequestMock.mockClear();
    linkThreadPullRequestMock.mockClear();
    enqueueMock.mockClear();
    dequeueMock.mockClear();
    listPrsMock.mockClear();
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
    expect(dock.getByRole("button", { name: "Open Git" })).toBeInTheDocument();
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
    expect(dequeueMock).toHaveBeenCalledWith({ projectLocation: project.location, prNumber: 6 });

    const pr4Row = dock.getByRole("button", { name: /Linked PR 4/ });
    fireEvent.contextMenu(pr4Row, { clientX: 120, clientY: 220 });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Add to merge queue" }));
    expect(enqueueMock).toHaveBeenCalledWith({ projectLocation: project.location, prNumber: 4 });

    fireEvent.contextMenu(pr6Row, { clientX: 120, clientY: 160 });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Unlink from thread" }));
    expect(unlinkThreadPullRequestMock).toHaveBeenCalledWith({
      threadId: "t1",
      projectId: "p1",
      repository: "owner/repo",
      prNumber: 6,
    });

    fireEvent.click(dock.getByRole("button", { name: "More pull request options" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Link PR…" }));
    await waitFor(() => expect(listPrsMock).toHaveBeenCalled());
  });

  it("falls back to live branch PR without unlink and opens the Git panel for this thread", async () => {
    useAppStore.setState({
      projects: [project],
      threads: [thread],
    });
    useGitStore.setState({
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
    fireEvent.click(dock.getByRole("button", { name: "More pull request options" }));
    expect(await screen.findByRole("menuitem", { name: "Link PR…" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Open Git" })).toBeNull();
    fireEvent.keyDown(screen.getByRole("menuitem", { name: "Link PR…" }), { key: "Escape" });

    fireEvent.click(dock.getByRole("button", { name: "Open Git" }));
    expect(usePanelStore.getState().gitReviewContext).toEqual({
      projectId: "p1",
      worktreePath: "/repo/wt-1",
      originComposerId: "t1",
    });
  });
});
