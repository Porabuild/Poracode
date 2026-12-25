import { fireEvent, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import type { GitStatusResult, Project, Thread } from "@/shared/contracts";
import { useAppStore } from "@/renderer/state/appStore";
import {
  __resetProjectRepositoriesForTest,
  useProjectRepositoriesStore,
} from "@/renderer/state/projectRepositories/projectRepositoriesStore";
import { testRepositories, testRepository } from "@/renderer/testUtils/repositories";
import { useGitStore } from "@/renderer/state/gitStore";
import { resetGitReviewActionStore } from "@/renderer/state/gitReviewActionStore";
import { SyncBadge } from "./SyncBadge";

const bridgeMock = vi.hoisted(() => ({
  gitPull: vi.fn<() => Promise<void>>(),
  gitPush: vi.fn<(input: unknown) => Promise<void>>(),
  gitSync: vi.fn<() => Promise<void>>(),
  getGitStatus: vi.fn<() => Promise<GitStatusResult>>(),
}));

const toastMock = vi.hoisted(() => ({
  danger: vi.fn<(message: string) => void>(),
}));

vi.mock("@heroui/react", () => {
  const Tooltip = Object.assign((props: { children: ReactNode }) => <div>{props.children}</div>, {
    Trigger: (props: { children: ReactNode }) => <>{props.children}</>,
    Content: (props: { children: ReactNode }) => <div>{props.children}</div>,
  });

  return {
    Tooltip,
    toast: toastMock,
  };
});

vi.mock("@/renderer/bridge", () => ({
  readBridge: () => bridgeMock,
}));

const project: Project = {
  id: "project-1",
  name: "Project",
  location: { kind: "posix", path: "/repo" },
  createdAt: "2026-05-23T00:00:00.000Z",
};

function makeStatus(overrides: Partial<GitStatusResult> = {}): GitStatusResult {
  return {
    isRepo: true,
    branch: "main",
    tracking: "origin/main",
    hasRemote: true,
    remoteInfo: null,
    ahead: 0,
    behind: 1,
    staged: [],
    unstaged: [],
    totalInsertions: 0,
    totalDeletions: 0,
    ...overrides,
  };
}

describe("SyncBadge", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    resetGitReviewActionStore();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    useAppStore.setState({ projects: [project] });
    useGitStore.setState({
      statuses: { [project.id]: makeStatus() },
      worktreeStatuses: {},
      worktrees: {},
      branches: {},
      ghAvailable: {},
      prData: {},
      worktreeSourceInfo: {},
      prFiles: {},
      prDiffs: {},
      prDetails: {},
    });
  });

  it("shows a toast when pulling from the sidebar badge fails", async () => {
    bridgeMock.gitPull.mockRejectedValueOnce(new Error("remote rejected"));

    render(<SyncBadge projectId={project.id} />);

    fireEvent.click(screen.getByRole("button", { name: "Pull ↓1" }));

    await waitFor(() => {
      expect(toastMock.danger).toHaveBeenCalledWith("remote rejected");
    });
  });

  it("offers no push that would reach one of several repositories without its name", () => {
    useProjectRepositoriesStore.setState({
      entries: {
        [project.id]: {
          loading: false,
          data: testRepositories("superproject", [testRepository(""), testRepository("api")]),
        },
      },
    });
    const { container } = render(<SyncBadge projectId={project.id} />);
    expect(container).toBeEmptyDOMElement();
    __resetProjectRepositoriesForTest();
  });

  it("pushes the branch the worktree is on now, not the one its thread started with", async () => {
    const worktreePath = "/repo/wt";
    useAppStore.setState({
      threads: [
        { id: "t1", projectId: project.id, worktreePath, worktreeBranch: "old-branch" } as Thread,
      ],
    });
    useGitStore.setState({
      worktreeStatuses: {
        [worktreePath]: makeStatus({ branch: "new-branch", ahead: 1, behind: 0 }),
      },
      worktrees: {
        [project.id]: [{ path: worktreePath, branch: "new-branch", commit: "abc", isMain: false }],
      },
    });

    render(<SyncBadge projectId={project.id} worktreePath={worktreePath} />);
    fireEvent.click(screen.getByRole("button", { name: /^Push/ }));

    await waitFor(() =>
      expect(bridgeMock.gitPush).toHaveBeenCalledWith(
        expect.objectContaining({ branch: "new-branch" }),
      ),
    );
  });

  it("shares in-flight state across duplicate project badges", async () => {
    let releasePull!: () => void;
    bridgeMock.gitPull.mockImplementationOnce(
      () => new Promise<void>((resolve) => (releasePull = resolve)),
    );
    bridgeMock.getGitStatus.mockResolvedValue(makeStatus({ behind: 0 }));

    render(
      <>
        <SyncBadge projectId={project.id} />
        <SyncBadge projectId={project.id} />
      </>,
    );

    const badges = screen.getAllByRole("button", { name: "Pull ↓1" });
    fireEvent.click(badges[0]!);
    await waitFor(() => {
      for (const badge of badges) {
        expect(badge).toHaveAttribute("aria-busy", "true");
        expect(badge).toHaveAttribute("aria-disabled", "true");
      }
    });
    fireEvent.click(badges[1]!);
    expect(bridgeMock.gitPull).toHaveBeenCalledOnce();

    releasePull();
    await waitFor(() => expect(bridgeMock.getGitStatus).toHaveBeenCalledOnce());
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Pull ↓1" })).not.toBeInTheDocument(),
    );
  });

  describe("remote fetch problem", () => {
    const problem = { remote: "origin", message: "unable to access", failedAt: "2026-06-01" };

    function setStatus(overrides: Partial<GitStatusResult>) {
      useGitStore.setState({ statuses: { [project.id]: makeStatus(overrides) } });
    }

    it("shows a warning icon, heading, hint and message when the last fetch failed", () => {
      setStatus({ ahead: 2, behind: 0, remoteFetchProblem: problem });
      const { container } = render(<SyncBadge projectId={project.id} />);

      const badge = screen.getByRole("button");
      expect(badge.getAttribute("aria-label")).toContain("Push ↑2");
      expect(badge.getAttribute("aria-label")).toContain("Couldn't fetch from origin");
      expect(badge.querySelector("svg.text-warning")).not.toBeNull();
      expect(container).toHaveTextContent("Couldn't fetch from origin");
      expect(container).toHaveTextContent("Ahead and behind counts may be out of date.");
      expect(container).toHaveTextContent("unable to access");
    });

    it("truncates a long message to 200 characters with an ellipsis", () => {
      setStatus({
        ahead: 2,
        behind: 0,
        remoteFetchProblem: { ...problem, message: "x".repeat(500) },
      });
      render(<SyncBadge projectId={project.id} />);

      expect(screen.getByText(`${"x".repeat(199)}…`)).toBeInTheDocument();
    });

    it("renders the unchanged badge when there is no problem", () => {
      setStatus({ ahead: 2, behind: 0 });
      const { container } = render(<SyncBadge projectId={project.id} />);

      expect(screen.getByRole("button", { name: "Push ↑2" })).toBeInTheDocument();
      expect(container.querySelector("svg")).toBeNull();
      expect(container).not.toHaveTextContent("Couldn't fetch");
    });

    it("renders nothing when ahead and behind are both zero", () => {
      setStatus({ ahead: 0, behind: 0, remoteFetchProblem: problem });
      const { container } = render(<SyncBadge projectId={project.id} />);

      expect(container).toBeEmptyDOMElement();
    });

    it("renders an icon-only warning at 0/0 when the prop is set and a fetch failed", () => {
      setStatus({ ahead: 0, behind: 0, remoteFetchProblem: problem });
      const { container } = render(<SyncBadge projectId={project.id} showFetchProblemWhenSynced />);

      // The mocked Tooltip.Trigger drops its props; roles and the accessible
      // name are asserted against the real Tooltip in SyncBadge.tooltip.test.tsx.
      expect(container.querySelector("svg.text-warning")).not.toBeNull();
      expect(screen.queryByRole("button")).toBeNull();
      expect(container).toHaveTextContent("Couldn't fetch from origin");
      expect(container).toHaveTextContent("Ahead and behind counts may be out of date.");
      expect(container).toHaveTextContent("unable to access");
    });

    it("renders nothing at 0/0 with the prop but no fetch problem", () => {
      setStatus({ ahead: 0, behind: 0 });
      const { container } = render(<SyncBadge projectId={project.id} showFetchProblemWhenSynced />);

      expect(container).toBeEmptyDOMElement();
    });

    it("renders nothing at 0/0 with the prop when the repository has no remote", () => {
      setStatus({ ahead: 0, behind: 0, hasRemote: false, remoteFetchProblem: problem });
      const { container } = render(<SyncBadge projectId={project.id} showFetchProblemWhenSynced />);

      expect(container).toBeEmptyDOMElement();
    });
  });
});
