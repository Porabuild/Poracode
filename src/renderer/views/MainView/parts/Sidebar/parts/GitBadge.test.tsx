import "fake-indexeddb/auto";
import { act, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import type { GitStatusResult, PrData, ProjectLocation } from "@/shared/contracts";
import { useAppStore } from "@/renderer/state/appStore";
import { useGitStore } from "@/renderer/state/gitStore";
import { buildBranchPrKey } from "@/renderer/state/gitSelectors";
import { HOME_PROJECT_ID } from "@/shared/homeScope";
import { getWorktreeActionVisibility } from "./useWorktreeActions";
import { GitBadge } from "./GitBadge";
import { ThreadItemBottomSuffix } from "./SortableThreadItem/parts/ThreadItemSuffix";

const ghGetPrForBranchMock = vi.hoisted(() =>
  vi.fn<
    (payload: { projectLocation: ProjectLocation; branch: string }) => Promise<PrData | null>
  >(),
);

vi.mock("@/renderer/bridge", () => ({
  readBridge: () => ({
    ghGetPrForBranch: ghGetPrForBranchMock,
    ghPollPullRequests: async (input: { projectLocation: ProjectLocation; branch: string }) => {
      const pr = await ghGetPrForBranchMock(input);
      return { status: "ready", prs: pr ? { [input.branch]: pr } : {}, pullRequests: [] };
    },
  }),
}));

vi.mock("@dnd-kit/react", () => ({
  useDraggable: () => undefined,
}));

vi.mock("@heroui/react", async (importOriginal) => {
  const Tooltip = Object.assign((props: { children: ReactNode }) => <>{props.children}</>, {
    Trigger: (props: { children: ReactNode }) => <>{props.children}</>,
    Content: (props: { children: ReactNode }) => <div>{props.children}</div>,
  });
  return { ...(await importOriginal<typeof import("@heroui/react")>()), Tooltip };
});

function makeStatus(overrides: Partial<GitStatusResult> = {}): GitStatusResult {
  return {
    isRepo: true,
    branch: "feature/pr",
    tracking: "origin/feature/pr",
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

const basePr: PrData = {
  number: 1,
  state: "open",
  title: "PR",
  url: "https://github.com/o/r/pull/1",
  baseBranch: "main",
  isDraft: false,
  updatedAt: "2026-06-02T00:00:00.000Z",
};

describe("GitBadge", () => {
  it("keeps a compact badge at the inline size and active treatment when PR polling is blocked", () => {
    useGitStore.getState().setGithubPollingProblem("project-1", {
      kind: "authentication",
      executionHost: "host",
      retryAt: "later",
    });
    render(<GitBadge projectId="project-1" projectName="Project" compact isActive />);
    const badge = screen.getByRole("button", { name: "Git status for Project" });
    expect(badge.className).toContain("poracode-compact-git-badge");
    expect(badge.className).toContain("bg-accent/15");
    expect(badge.querySelector(".lucide-triangle-alert")).toBeNull();
  });
  beforeEach(() => {
    ghGetPrForBranchMock.mockReset();
    useAppStore.setState({
      projects: [],
    });
    useGitStore.setState({
      statuses: {},
      worktreeStatuses: {},
      worktrees: {},
      branches: {},
      ghAvailable: {},
      githubPollingProblems: {},
      prData: {},
      worktreeSourceInfo: {},
      prFiles: {},
      prDiffs: {},
      prDetails: {},
    });
  });

  it("shows a branch-tone PR icon when a pushed worktree can create a PR", () => {
    useGitStore.setState({
      worktreeStatuses: { "/wt/feature": makeStatus() },
      ghAvailable: { "project-1": true },
    });

    render(<GitBadge projectId="project-1" projectName="feature/pr" worktreePath="/wt/feature" />);

    const badge = screen.getByRole("button", { name: "Git status for feature/pr" });
    const icon = badge.querySelector("svg");

    expect(icon).not.toBeNull();
    expect(icon).toHaveClass("text-[color:var(--git-branch-tone)]");
    expect(icon).toHaveClass("lucide-git-pull-request");
  });

  it("keeps the latest merged PR status visible while allowing another PR", () => {
    useGitStore.setState({
      worktreeStatuses: { "/wt/feature": makeStatus() },
      ghAvailable: { "project-1": true },
      prData: {
        "/wt/feature": { ...basePr, number: 2, state: "merged" },
      },
    });

    render(<GitBadge projectId="project-1" projectName="feature/pr" worktreePath="/wt/feature" />);

    const badge = screen.getByRole("button", { name: "Git status for feature/pr: Merged" });
    const icon = badge.querySelector(".lucide-git-pull-request");
    const actions = getWorktreeActionVisibility("project-1", "/wt/feature");

    expect(icon).toHaveClass("text-[color:var(--pr-merged)]");
    expect(actions.showCreatePr).toBe(true);
    expect(actions.showOpenPr).toBe(false);
  });

  it("renders amber warning styling and Queued label when an open PR is in the merge queue", () => {
    useGitStore.setState({
      worktreeStatuses: { "/wt/feature": makeStatus() },
      ghAvailable: { "project-1": true },
      prData: {
        "/wt/feature": {
          ...basePr,
          number: 4,
          state: "open",
          isInMergeQueue: true,
          mergeQueue: { state: "QUEUED", position: 2 },
        },
      },
    });

    render(<GitBadge projectId="project-1" projectName="feature/pr" worktreePath="/wt/feature" />);

    const badge = screen.getByRole("button", { name: "Git status for feature/pr: Queued" });
    const icon = badge.querySelector("svg");

    expect(icon).not.toBeNull();
    expect(icon).toHaveClass("text-warning");
  });

  it("falls back to a worktree fork icon when a clean worktree has no PR", () => {
    useGitStore.setState({
      worktreeStatuses: { "/wt/feature": makeStatus() },
    });

    render(
      <GitBadge
        projectId="project-1"
        projectName="feature/pr"
        worktreePath="/wt/feature"
        fallbackToWorktreeIcon
      />,
    );

    const badge = screen.getByRole("button", { name: "Git status for feature/pr" });
    const icon = badge.querySelector("svg");

    expect(icon).not.toBeNull();
    expect(icon).toHaveClass("lucide-git-fork");
  });

  it("shows the worktree fork while its first git status is still loading", () => {
    useGitStore.setState({
      statuses: { "project-1": makeStatus({ totalInsertions: 42, behind: 3 }) },
    });

    render(
      <GitBadge
        projectId="project-1"
        projectName="feature/pr"
        worktreePath="/wt/feature"
        fallbackToWorktreeIcon
      />,
    );

    const badge = screen.getByRole("button", { name: "Git status for feature/pr" });
    expect(badge.querySelector(".lucide-git-fork")).toBeInTheDocument();
    expect(badge).not.toHaveClass("opacity-0");
    expect(screen.queryByText("+42")).not.toBeInTheDocument();
    expect(ghGetPrForBranchMock).not.toHaveBeenCalled();
  });

  it("shows a hover affordance for a clean worktree without the fallback", () => {
    useGitStore.setState({
      worktreeStatuses: { "/wt/feature": makeStatus() },
    });

    render(<GitBadge projectId="project-1" projectName="feature/pr" worktreePath="/wt/feature" />);

    const badge = screen.getByRole("button", { name: "Git status for feature/pr" });
    const icon = badge.querySelector("svg");

    expect(badge).toHaveClass("opacity-0");
    expect(badge).toHaveClass("p-[3px]");
    expect(badge).not.toHaveClass("w-[18px]");
    expect(badge).not.toHaveClass("w-0");
    expect(icon).not.toBeNull();
    expect(icon).toHaveClass("lucide-git-branch");
    expect(screen.getByText("Open Git panel")).toBeInTheDocument();
  });

  it("shows a not-repo badge after git status reports a non-repo", () => {
    useGitStore.setState({
      statuses: {
        "project-1": makeStatus({
          isRepo: false,
          branch: "",
          tracking: "",
          hasRemote: false,
          remoteInfo: null,
        }),
      },
    });

    render(<GitBadge projectId="project-1" projectName="Project" />);

    const badge = screen.getByRole("button", {
      name: "Git status for Project: not a Git repository",
    });
    const icon = badge.querySelector("svg");

    expect(icon).not.toBeNull();
    expect(icon).toHaveClass("lucide-git-branch-minus");
    expect(screen.getByText("Not a Git repository")).toBeInTheDocument();
  });

  it.each([{ id: HOME_PROJECT_ID }, { id: "remote:host:project:home", remoteId: HOME_PROJECT_ID }])(
    "omits the not-repo badge for Home scope $id",
    (identity) => {
      useAppStore.setState({
        projects: [
          {
            ...identity,
            name: "Home",
            location: { kind: "posix", path: "/home/user" },
            createdAt: "2026-06-02T00:00:00.000Z",
          },
        ],
      });
      useGitStore.setState({
        statuses: { [identity.id]: makeStatus({ isRepo: false }) },
      });

      const { container } = render(<GitBadge projectId={identity.id} projectName="Home" />);

      expect(container).toBeEmptyDOMElement();
    },
  );

  it("shows a hover affordance before git status loads", () => {
    render(<GitBadge projectId="project-1" projectName="Project" />);

    const badge = screen.getByRole("button", { name: "Git status for Project" });
    const icon = badge.querySelector("svg");

    expect(badge).toHaveClass("opacity-0");
    expect(badge).toHaveClass("p-[3px]");
    expect(badge).not.toHaveClass("w-[18px]");
    expect(badge).not.toHaveClass("w-0");
    expect(icon).not.toBeNull();
    expect(icon).toHaveClass("lucide-git-branch");
  });

  it("pads a glyph-only badge into a square, and only widens one carrying diff counts", () => {
    useGitStore.setState({
      worktreeStatuses: { "/wt/feature": makeStatus() },
      prData: { "/wt/feature": basePr },
    });

    const { unmount } = render(
      <GitBadge projectId="project-1" projectName="feature/pr" worktreePath="/wt/feature" />,
    );

    // PR icon only: an 18px square, matching the row's other icon buttons.
    expect(screen.getByRole("button", { name: "Git status for feature/pr: Open" })).toHaveClass(
      "p-[3px]",
    );
    unmount();

    useGitStore.setState({
      worktreeStatuses: {
        "/wt/feature": makeStatus({ totalInsertions: 12, totalDeletions: 3 }),
      },
      prData: { "/wt/feature": basePr },
    });
    render(<GitBadge projectId="project-1" projectName="feature/pr" worktreePath="/wt/feature" />);

    const withCounts = screen.getByRole("button", { name: "Git status for feature/pr: Open" });
    expect(withCounts).toHaveClass("px-1");
    expect(withCounts).not.toHaveClass("p-[3px]");
  });

  it("renders diff stats before the PR icon so the icon stays aligned with the timestamp", () => {
    useGitStore.setState({
      worktreeStatuses: {
        "/wt/feature": makeStatus({ totalInsertions: 12, totalDeletions: 3 }),
      },
      prData: {
        "/wt/feature": basePr,
      },
    });

    render(<GitBadge projectId="project-1" projectName="feature/pr" worktreePath="/wt/feature" />);

    const badge = screen.getByRole("button", { name: "Git status for feature/pr: Open" });
    const insertion = screen.getByText("+12");
    const prIcon = badge.querySelector(".lucide-git-pull-request");

    expect(prIcon).not.toBeNull();
    expect(
      insertion.compareDocumentPosition(prIcon!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it.each(["github", "gitlab", "bitbucket", "unknown"] as const)(
    "verifies the current %s branch without showing a stale project PR",
    async (platform) => {
      let resolvePr: (pr: PrData | null) => void = () => {};
      ghGetPrForBranchMock.mockReturnValue(
        new Promise<PrData | null>((resolve) => {
          resolvePr = resolve;
        }),
      );
      useAppStore.setState({
        projects: [
          {
            id: "project-1",
            name: "Project",
            location: { kind: "posix", path: "/repo" },
            createdAt: "2026-06-02T00:00:00.000Z",
          },
        ],
      });
      useGitStore.setState({
        statuses: {
          "project-1": makeStatus({
            branch: "feature/current",
            remoteInfo: { platform, owner: "o", repo: "r", url: "https://example.com/o/r" },
          }),
        },
        ghAvailable: { "project-1": true },
        prData: {
          [buildBranchPrKey("project-1")]: { ...basePr, number: 99, title: "Stale PR" },
        },
      });

      render(<GitBadge projectId="project-1" projectName="Project" />);

      const loadingBadge = screen.getByRole("button", { name: "Git status for Project" });
      expect(loadingBadge.querySelector(".lucide-git-pull-request")).toBeNull();
      expect(loadingBadge.querySelector(".lucide-git-branch")).not.toBeNull();
      expect(ghGetPrForBranchMock).toHaveBeenCalledWith({
        projectLocation: { kind: "posix", path: "/repo" },
        branch: "feature/current",
      });

      resolvePr({ ...basePr, number: 2, title: "Current PR" });

      await waitFor(() => {
        expect(screen.getByRole("button", { name: "Git status for Project" })).toBeInTheDocument();
      });
      expect(useGitStore.getState().prData[buildBranchPrKey("project-1")]?.number).toBe(2);
    },
  );

  it.each([basePr, null])(
    "keeps a merge observed during project PR verification: %j",
    async (pr) => {
      const response = Promise.withResolvers<PrData | null>();
      ghGetPrForBranchMock.mockReturnValueOnce(response.promise);
      useAppStore.setState({
        projects: [
          {
            id: "project-1",
            name: "Project",
            location: { kind: "posix", path: "/repo" },
            createdAt: "2026-06-02T00:00:00.000Z",
          },
        ],
      });
      useGitStore.setState({
        statuses: {
          "project-1": makeStatus({
            remoteInfo: {
              platform: "github",
              owner: "o",
              repo: "r",
              url: "https://github.com/o/r",
            },
          }),
        },
        ghAvailable: { "project-1": true },
      });
      const key = buildBranchPrKey("project-1");
      const merged: PrData = { ...basePr, state: "merged" };
      render(<GitBadge projectId="project-1" projectName="Project" />);
      await act(async () => {
        useGitStore.getState().setPrData(key, merged);
        response.resolve(pr);
        await response.promise;
      });

      expect(useGitStore.getState().prData[key]).toBe(merged);
    },
  );

  it("shares one PR lookup across concurrent badges for the same project branch", async () => {
    let resolvePr: (pr: PrData | null) => void = () => {};
    ghGetPrForBranchMock.mockReturnValue(
      new Promise<PrData | null>((resolve) => {
        resolvePr = resolve;
      }),
    );
    useAppStore.setState({
      projects: [
        {
          id: "project-1",
          name: "Project",
          location: { kind: "posix", path: "/repo" },
          createdAt: "2026-06-02T00:00:00.000Z",
        },
      ],
    });
    useGitStore.setState({
      statuses: {
        "project-1": makeStatus({
          branch: "feature/current",
          remoteInfo: { platform: "github", owner: "o", repo: "r", url: "https://github.com/o/r" },
        }),
      },
      ghAvailable: { "project-1": true },
    });

    render(
      <>
        <GitBadge projectId="project-1" projectName="Project" />
        <GitBadge projectId="project-1" projectName="Project" />
      </>,
    );

    expect(ghGetPrForBranchMock).toHaveBeenCalledTimes(1);

    resolvePr({ ...basePr, number: 2, title: "Current PR" });

    await waitFor(() => {
      const badges = screen.getAllByRole("button", { name: "Git status for Project: Open" });
      expect(badges).toHaveLength(2);
      for (const badge of badges) {
        expect(badge.querySelector(".lucide-git-pull-request")).not.toBeNull();
      }
    });
    expect(useGitStore.getState().prData[buildBranchPrKey("project-1")]?.number).toBe(2);
  });

  it("shows local diff counts and worktree icon while PR polling is blocked", () => {
    useGitStore.setState({
      worktreeStatuses: {
        "/wt/feature": makeStatus({ totalInsertions: 199, totalDeletions: 53 }),
      },
      ghAvailable: { "project-1": true },
      githubPollingProblems: {
        "project-1": { kind: "authentication", executionHost: "host", retryAt: "later" },
      },
    });

    render(
      <GitBadge
        projectId="project-1"
        projectName="feature/pr"
        worktreePath="/wt/feature"
        fallbackToWorktreeIcon
      />,
    );

    const badge = screen.getByRole("button", { name: "Git status for feature/pr" });
    expect(screen.getByText("+199")).toBeInTheDocument();
    expect(screen.getByText("-53")).toBeInTheDocument();
    expect(badge.querySelector(".lucide-git-fork")).not.toBeNull();
    expect(badge.querySelector(".lucide-triangle-alert")).toBeNull();
    expect(screen.queryByText(/PR data is unavailable/)).toBeNull();
  });

  it("does not synthesize a create-PR icon while PR polling is blocked", () => {
    useGitStore.setState({
      worktreeStatuses: { "/wt/feature": makeStatus() },
      ghAvailable: { "project-1": true },
      githubPollingProblems: {
        "project-1": { kind: "authentication", executionHost: "host", retryAt: "later" },
      },
    });

    render(
      <GitBadge
        projectId="project-1"
        projectName="feature/pr"
        worktreePath="/wt/feature"
        fallbackToWorktreeIcon
      />,
    );

    const badge = screen.getByRole("button", { name: "Git status for feature/pr" });
    expect(badge.querySelector(".lucide-git-pull-request")).toBeNull();
    expect(badge.querySelector(".lucide-git-fork")).not.toBeNull();
  });

  it("keeps cached PR status alongside local changes when PR polling is blocked", () => {
    useGitStore.setState({
      worktreeStatuses: {
        "/wt/feature": makeStatus({ totalInsertions: 12, totalDeletions: 3 }),
      },
      prData: { "/wt/feature": basePr },
      ghAvailable: { "project-1": true },
      githubPollingProblems: {
        "project-1": { kind: "authentication", executionHost: "host", retryAt: "later" },
      },
    });

    render(
      <GitBadge
        projectId="project-1"
        projectName="feature/pr"
        worktreePath="/wt/feature"
        fallbackToWorktreeIcon
      />,
    );

    const badge = screen.getByRole("button", { name: "Git status for feature/pr: Open" });
    expect(screen.getByText("+12")).toBeInTheDocument();
    expect(screen.getByText("-3")).toBeInTheDocument();
    expect(badge.querySelector(".lucide-git-pull-request")).not.toBeNull();
    expect(badge.querySelector(".lucide-triangle-alert")).toBeNull();
  });

  it("skips background project PR lookup while blocked and still renders project diff counts", async () => {
    useAppStore.setState({
      projects: [
        {
          id: "project-1",
          name: "Project",
          location: { kind: "posix", path: "/repo" },
          createdAt: "2026-06-02T00:00:00.000Z",
        },
      ],
    });
    useGitStore.setState({
      statuses: {
        "project-1": makeStatus({ totalInsertions: 8, totalDeletions: 2 }),
      },
      ghAvailable: { "project-1": true },
      githubPollingProblems: {
        "project-1": { kind: "authentication", executionHost: "host", retryAt: "later" },
      },
    });

    render(<GitBadge projectId="project-1" projectName="Project" />);

    expect(screen.getByText("+8")).toBeInTheDocument();
    expect(screen.getByText("-2")).toBeInTheDocument();
    expect(ghGetPrForBranchMock).not.toHaveBeenCalled();

    // Recovery: clearing the polling problem resumes background project PR lookup.
    ghGetPrForBranchMock.mockResolvedValueOnce(basePr);
    await act(async () => {
      useGitStore.getState().setGithubPollingProblem("project-1", null);
    });
    await waitFor(() => {
      expect(ghGetPrForBranchMock).toHaveBeenCalledTimes(1);
    });
    const recoveredBadge = screen.getByRole("button", { name: "Git status for Project: Open" });
    expect(recoveredBadge.querySelector(".lucide-git-pull-request")).not.toBeNull();
  });

  it("restores worktree create-PR icon when a PR polling problem clears", async () => {
    useGitStore.setState({
      worktreeStatuses: { "/wt/feature": makeStatus() },
      ghAvailable: { "project-1": true },
      githubPollingProblems: {
        "project-1": { kind: "authentication", executionHost: "host", retryAt: "later" },
      },
    });

    render(
      <GitBadge
        projectId="project-1"
        projectName="feature/pr"
        worktreePath="/wt/feature"
        fallbackToWorktreeIcon
      />,
    );

    const blocked = screen.getByRole("button", { name: "Git status for feature/pr" });
    expect(blocked.querySelector(".lucide-git-pull-request")).toBeNull();
    expect(blocked.querySelector(".lucide-git-fork")).not.toBeNull();

    await act(async () => {
      useGitStore.getState().setGithubPollingProblem("project-1", null);
    });

    expect(blocked.querySelector(".lucide-git-pull-request")).not.toBeNull();
    expect(blocked.querySelector(".lucide-git-fork")).toBeNull();
  });

  it("preserves non-repo indicator and dirty compact sizing while PR polling is blocked", () => {
    useGitStore.setState({
      statuses: { "project-1": makeStatus({ isRepo: false }) },
      githubPollingProblems: {
        "project-1": { kind: "authentication", executionHost: "host", retryAt: "later" },
      },
    });

    const { rerender } = render(<GitBadge projectId="project-1" projectName="Project" />);
    const nonRepo = screen.getByRole("button", {
      name: "Git status for Project: not a Git repository",
    });
    expect(nonRepo.querySelector(".lucide-git-branch-minus")).not.toBeNull();
    expect(nonRepo.querySelector(".lucide-triangle-alert")).toBeNull();

    act(() => {
      useGitStore.setState({
        statuses: { "project-1": makeStatus({ totalInsertions: 5, totalDeletions: 1 }) },
        githubPollingProblems: {
          "project-1": { kind: "authentication", executionHost: "host", retryAt: "later" },
        },
      });
      rerender(<GitBadge projectId="project-1" projectName="Project" compact isActive />);
    });

    const dirtyCompact = screen.getByRole("button", { name: "Git status for Project" });
    expect(dirtyCompact.className).toContain("poracode-compact-git-badge");
    expect(dirtyCompact.className).toContain("bg-accent/15");
    expect(screen.getByText("+5")).toBeInTheDocument();
    expect(screen.getByText("-1")).toBeInTheDocument();
    expect(dirtyCompact.querySelector(".lucide-triangle-alert")).toBeNull();
  });

  it("keeps a single PR icon as the branch lookup catches up with the saved thread link", () => {
    const worktreePath = "/wt/feature";
    useGitStore.setState({ worktreeStatuses: { [worktreePath]: makeStatus() } });
    const { container } = render(
      <ThreadItemBottomSuffix
        thread={{
          id: "thread-1",
          projectId: "project-1",
          title: "Thread",
          agentKind: "codex",
          config: { model: "test" },
          status: "idle",
          attention: "none",
          canResumeWithConfig: false,
          archived: false,
          done: false,
          starred: false,
          createdAt: basePr.updatedAt,
          updatedAt: basePr.updatedAt,
          worktreePath,
          worktreeBranch: "feature/pr",
          pullRequests: [
            {
              ...basePr,
              projectId: "project-1",
              repository: "o/r",
              source: "manual",
              linkedAt: basePr.updatedAt,
            },
          ],
        }}
        projectName="Project"
        showWorktreeBadge
        showWorktreeFilesButton
        isExperimentCandidate={false}
      />,
    );

    expect(screen.getByRole("button", { name: "Linked pull request #1" })).toBeInTheDocument();
    expect(container.querySelectorAll(".lucide-git-pull-request")).toHaveLength(1);
    expect(container.querySelector(".lucide-git-fork")).toBeNull();
    expect(screen.getByRole("button", { name: "Git status for feature/pr" })).toHaveClass(
      "opacity-0",
    );

    act(() => useGitStore.getState().setPrData(worktreePath, basePr));

    expect(screen.queryByRole("button", { name: "Linked pull request #1" })).toBeNull();
    expect(screen.getByRole("button", { name: "Git status for feature/pr: Open" })).toBeVisible();
    expect(container.querySelectorAll(".lucide-git-pull-request")).toHaveLength(1);
    expect(container.querySelector(".lucide-git-fork")).toBeNull();
  });

  it("keeps diff stats and the Git action without a fork when another badge shows the PR", () => {
    useGitStore.setState({
      worktreeStatuses: { "/wt/feature": makeStatus({ totalInsertions: 17, totalDeletions: 10 }) },
      ghAvailable: { "project-1": true },
      prData: { "/wt/feature": basePr },
    });

    const { rerender } = render(
      <GitBadge
        projectId="project-1"
        projectName="feature/pr"
        worktreePath="/wt/feature"
        fallbackToWorktreeIcon
        hidePrIcon
      />,
    );

    const badgeWithDiff = screen.getByRole("button", { name: "Git status for feature/pr" });
    expect(badgeWithDiff.querySelector(".lucide-git-pull-request")).toBeNull();
    expect(screen.getByText("+17")).toBeInTheDocument();
    expect(screen.getByText("-10")).toBeInTheDocument();
    expect(badgeWithDiff.querySelector(".lucide-git-fork")).toBeNull();

    act(() => {
      useGitStore.setState({
        worktreeStatuses: { "/wt/feature": makeStatus() },
      });
      rerender(
        <GitBadge
          projectId="project-1"
          projectName="feature/pr"
          worktreePath="/wt/feature"
          fallbackToWorktreeIcon
          hidePrIcon
        />,
      );
    });

    const badgeClean = screen.getByRole("button", { name: "Git status for feature/pr" });
    expect(badgeClean.querySelector(".lucide-git-pull-request")).toBeNull();
    expect(badgeClean.querySelector(".lucide-git-fork")).toBeNull();
    expect(badgeClean).toHaveClass("opacity-0");
  });
});
